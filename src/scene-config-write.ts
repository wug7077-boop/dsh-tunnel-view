import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

// 跨文件的写入组：建立容器对预设的引用与删除预设互斥，避免留下悬空引用。
let writes: Promise<unknown> = Promise.resolve()

export function serializeSceneWrite<T>(write: () => Promise<T>): Promise<T> {
  const operation = writes.then(write)
  writes = operation.catch(() => undefined)
  return operation
}

const queues = new Map<string, Promise<unknown>>()

/**
 * 同一文件的读改写串行执行，不同文件互不阻塞。
 * 与 serializeSceneWrite 并用时恒为先全局后文件，不得在文件锁内再取全局锁。
 */
export function serializeFileWrite<T>(file: string, write: () => Promise<T>): Promise<T> {
  const key = resolve(file)
  const operation = (queues.get(key) ?? Promise.resolve()).then(write)
  const settled = operation.catch(() => undefined)
  queues.set(key, settled)
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key) })
  return operation
}

export async function replaceSceneJson(file: string, content: unknown) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(content, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}
