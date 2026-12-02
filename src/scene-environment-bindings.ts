import { readFile } from 'node:fs/promises'
import { asRecord, HttpDomainError } from './domain-error.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'

export const formalEnvironmentBindingsService = 'tunnelFormalEnvironmentBindings'

export interface EnvironmentContainer {
  id: string
  name: string
  presetId: string | null
  enabled: boolean
  href?: string
}

export async function readHistoricalEnvironmentBindings(file?: string) {
  if (file) try {
    const saved = asRecord(JSON.parse(await readFile(file, 'utf8')))
    const overrides = asRecord(saved.overrides)
    const generations = asRecord(saved.generations)
    if (!Number.isSafeInteger(saved.revision) || Number(saved.revision) < 1 || saved.overrides !== overrides ||
      Object.values(overrides).some(v => v !== null && (typeof v !== 'string' || !v)) ||
      (saved.generations !== undefined && saved.generations !== generations) ||
      Object.values(generations).some(v => typeof v !== 'string' || !v)) throw Error()
    return { revision: Number(saved.revision), overrides: overrides as Record<string, string | null>,
      generations: generations as Record<string, string> }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpDomainError(503, '无法读取正式场景的环境绑定。')
  }
  return { revision: 1, overrides: {} as Record<string, string | null>, generations: {} as Record<string, string> }
}

export function formalEnvironmentBindings(defaults: readonly EnvironmentContainer[], file?: string) {
  const ids = new Set(defaults.map(row => row.id))
  async function read() {
    let revision = 1
    let overrides: Record<string, string | null> = {}
    if (file) try {
      const saved = asRecord(JSON.parse(await readFile(file, 'utf8')))
      const settings = asRecord(saved.overrides)
      if (typeof saved.revision !== 'number' || !Number.isSafeInteger(saved.revision) || saved.revision < 1 ||
          !saved.overrides || typeof saved.overrides !== 'object' || Array.isArray(saved.overrides) || Object.entries(settings).some(([id, preset]) => !ids.has(id) ||
            (preset !== null && (typeof preset !== 'string' || !preset)))) {
        throw new Error('绑定配置无效')
      }
      revision = saved.revision
      overrides = settings as Record<string, string | null>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new HttpDomainError(503, '无法读取正式场景的环境绑定。')
      }
    }
    const containers = defaults.map(row => ({ ...row,
      presetId: Object.hasOwn(overrides, row.id) ? overrides[row.id] : row.presetId }))
    return { revision, editable: Boolean(file), containers, overrides }
  }
  return {
    read,
    async save(id: string, presetId: string | null, expectRevision: unknown) {
      if (!file) throw new HttpDomainError(503, '正式场景的环境绑定为只读。')
      if (!ids.has(id)) throw new HttpDomainError(404, '找不到正式场景容器。')
      return serializeFileWrite(file, async () => {
        const current = await read()
        if (expectRevision !== current.revision) throw new HttpDomainError(409, '容器绑定已更新，请刷新后重试。')
        await replaceSceneJson(file, { revision: current.revision + 1, overrides: { ...current.overrides, [id]: presetId } })
      })
    },
  }
}
export type FormalEnvironmentBindings = ReturnType<typeof formalEnvironmentBindings>

// 正式场景插件提供，是它对外的装配凭据。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelFormalEnvironmentBindings: FormalEnvironmentBindings
  }
}
