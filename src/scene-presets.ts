import { readFile } from 'node:fs/promises'
import { readBackground, readLighting, record, VerificationError, type SceneBackground, type SceneLighting, type ScenePreset } from './scene-baseline.js'

interface Preset {
  identity: ScenePreset
  lighting: SceneLighting
  background: SceneBackground
}

export async function readScenePresets(file?: string) {
  if (file === undefined) return { defaultId: null, presets: new Map<string, Preset>() }
  let input: unknown
  try {
    input = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new VerificationError(503, '无法读取环境预设清单，请检查文件路径和格式。')
  }
  const { defaultId, presets: rows } = record(input)
  const presets = new Map<string, Preset>()
  if (Array.isArray(rows) && typeof defaultId === 'string') {
    for (const value of rows) {
      const { id, name, revision, lighting, background } = record(value)
      const lights = readLighting(lighting)
      if (typeof id !== 'string' || !id.trim() || presets.has(id) ||
          typeof name !== 'string' || !name.trim() || typeof revision !== 'number' ||
          !Number.isSafeInteger(revision) || revision < 1 || !lights) {
        throw new VerificationError(503, '环境预设清单含重复编号或缺少名称、修订、灯光配置。')
      }
      presets.set(id, { identity: { id, name, revision }, lighting: lights, background: readBackground(background) })
    }
    if (presets.has(defaultId)) return { defaultId, presets }
  }
  throw new VerificationError(503, '环境预设清单缺少有效的默认预设。')
}
