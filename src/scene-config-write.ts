import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

let writes: Promise<unknown> = Promise.resolve()

export function serializeSceneWrite<T>(write: () => Promise<T>): Promise<T> {
  const operation = writes.then(write)
  writes = operation.catch(() => undefined)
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
