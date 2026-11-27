import { readFile } from 'node:fs/promises'
import { record, VerificationError } from './scene-baseline.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'

function validSpaceIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 1000 &&
    value.every(id => Number.isSafeInteger(id) && id > 0) && new Set(value).size === value.length
}

export function sceneSpaceBindings(containerIds: readonly string[], file?: string) {
  const known = new Set(containerIds)
  const read = async () => {
    if (file) {
      try {
        const saved = record(JSON.parse(await readFile(file, 'utf8')))
        const byContainer = record(saved.byContainer)
        const revision = saved.revision
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
            !saved.byContainer || saved.byContainer !== byContainer ||
            Object.entries(byContainer).some(([id, spaces]) => !known.has(id) || !validSpaceIds(spaces))) {
          throw new Error('空间绑定格式无效。')
        }
        return { revision, byContainer: byContainer as Record<string, number[]> }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new VerificationError(503, '无法读取场景容器的空间绑定。')
        }
      }
    }
    return { revision: 1, byContainer: {} as Record<string, number[]> }
  }
  return {
    read,
    editable: Boolean(file),
    async save(id: unknown, spaceIds: unknown, expectRevision: unknown, availableSpaces: () => Promise<Set<number>>) {
      if (!file) throw new VerificationError(503, '当前实例的空间绑定为只读。')
      return serializeFileWrite(file, async () => {
        if (typeof id !== 'string' || !known.has(id)) throw new VerificationError(404, '找不到正式场景容器。')
        const current = await read()
        if (current.revision !== expectRevision) throw new VerificationError(409, '空间绑定已更新，请重新加载后保存。')
        if (spaceIds !== null) {
          if (!validSpaceIds(spaceIds)) throw new VerificationError(400, '请选择不重复的空间节点。')
          const available = await availableSpaces()
          if (spaceIds.some(spaceId => !available.has(spaceId))) throw new VerificationError(400, '所选空间节点已不存在。')
        }
        const next = { revision: current.revision + 1, byContainer: { ...current.byContainer } }
        if (spaceIds === null) delete next.byContainer[id]
        else next.byContainer[id] = spaceIds
        await replaceSceneJson(file, next)
        return next
      })
    },
  }
}
