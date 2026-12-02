import { AsyncLocalStorage } from 'node:async_hooks'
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

type FileOperation = { key: string; held: boolean; waitsFor: Set<FileOperation> }
const owners = new AsyncLocalStorage<FileOperation[]>()
const queues = new Map<string, { tail: FileOperation; settled: Promise<void> }>()

// FIFO 等待前一项，持锁的外层操作等待嵌套调用。两类边都参与环检测。
function reachesOwner(tail: FileOperation, held: FileOperation[]) {
  const pending = [tail]
  const seen = new Set<FileOperation>()
  while (pending.length) {
    const node = pending.pop()!
    if (held.includes(node)) return true
    if (seen.has(node)) continue
    seen.add(node)
    pending.push(...node.waitsFor)
  }
  return false
}

/**
 * 同一文件的读改写串行执行，不同文件互不阻塞。
 * 与 serializeSceneWrite 并用时恒为先全局后文件，不得在文件锁内再取全局锁。
 */
export function serializeFileWrite<T>(file: string, write: () => Promise<T>): Promise<T> {
  const key = resolve(file)
  const held = (owners.getStore() ?? []).filter(owner => owner.held)
  if (held.some(owner => owner.key === key)) {
    return Promise.reject(new Error('不能重复进入同一文件的写入队列：' + key))
  }
  const prior = queues.get(key)
  if (prior && held.length && reachesOwner(prior.tail, held)) {
    return Promise.reject(new Error('文件写入队列检测到死锁：' + key))
  }
  const node: FileOperation = { key, held: false, waitsFor: new Set(prior ? [prior.tail] : []) }
  for (const owner of held) owner.waitsFor.add(node)
  const operation = (prior?.settled ?? Promise.resolve()).then(async () => {
    node.waitsFor.clear()
    node.held = true
    try { return await owners.run([...held, node], write) }
    finally {
      node.held = false
      node.waitsFor.clear()
      for (const owner of held) owner.waitsFor.delete(node)
      if (queues.get(key)?.tail === node) queues.delete(key)
    }
  })
  queues.set(key, { tail: node, settled: operation.then(() => {}, () => {}) })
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
