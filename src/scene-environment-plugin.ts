import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { readBackground, readLighting, record, VerificationError } from './scene-baseline.js'

export const name = 'dsh-tunnel-view-environment'
export const environmentService = 'tunnelSceneEnvironment'

function merge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const replacements = Object.entries(override).map(([key, value]) => [
    key,
    key !== 'direction' && value !== null && typeof value === 'object' && !Array.isArray(value)
      ? merge(record(Object.hasOwn(base, key) ? base[key] : undefined), record(value))
      : value,
  ])
  return { ...base, ...Object.fromEntries(replacements) }
}

function hex(value: unknown) {
  if (typeof value !== 'string') return value
  const rgb = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/.exec(value)?.slice(1).map(Number)
  return rgb?.every(n => n <= 255) ? '#' + rgb.map(n => n.toString(16).padStart(2, '0')).join('') : value
}

async function loadCatalog(file: string) {
  let raw: Record<string, unknown>
  try { raw = record(JSON.parse(await readFile(file, 'utf8'))) }
  catch { throw new VerificationError(503, '无法读取完整环境预设清单。') }
  const { defaultId, presets } = raw
  if (typeof defaultId !== 'string' || !Array.isArray(presets)) {
    throw new VerificationError(503, '完整环境预设清单格式无效。')
  }
  const entries = new Map<string, { identity: { id: string; name: string; revision: number }; config: Record<string, unknown> }>()
  for (const row of presets) {
    const { id, name, revision, config: original } = record(row)
    const config = record(original)
    if (typeof id !== 'string' || !id || entries.has(id) || typeof name !== 'string' || !name ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
        ![1, 2].includes(Number(config.schemaVersion))) {
      throw new VerificationError(503, '预设编号、修订或配置版本无效。')
    }
    entries.set(id, { identity: { id, name, revision }, config })
  }
  if (!entries.has(defaultId)) throw new VerificationError(503, '缺少默认环境预设。')
  return { defaultId, entries }
}

function resolvePreset(raw: Record<string, unknown>) {
  const appearance = record(raw.appearance)
  const variant = appearance.mode === 'dark' ? appearance.dark
    : ['light', 'follow-ui'].includes(String(appearance.mode)) ? appearance.light : undefined
  const config = merge(raw, record(variant))
  const bg = record(config.background)
  const zone = record(record(record(config.lighting).zones).overview)
  const ambient = record(zone.ambient)
  const hemisphere = record(zone.hemisphere)
  const directional = record(zone.directional)
  const direction = record(directional.direction)
  const azimuth = Number(direction.azimuth) * Math.PI / 180
  const elevation = Number(direction.elevation) * Math.PI / 180
  const offset = direction.offset
  const unit = direction.mode === 'angles'
    ? [Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth)]
    : direction.mode === 'offset' && Array.isArray(offset) && offset.length === 3
      ? offset.map(value => Number(value) / Math.hypot(...offset)) : undefined
  const lighting = readLighting({
    enabled: config.enabled,
    ambient: { ...ambient, color: hex(ambient.color) },
    hemisphere: { ...hemisphere, skyColor: hex(hemisphere.skyColor), groundColor: hex(hemisphere.groundColor) },
    directional: { ...directional, color: hex(directional.color), direction: unit },
  })!
  const background = readBackground(!config.enabled || !bg.enabled ? { mode: 'transparent' }
    : bg.mode === 'gradient' ? { ...record(record(bg.gradient).radial), mode: 'gradient' }
      : { mode: bg.mode, color: hex(bg.color) })
  return { lighting, background }
}

function service(file: string) {
  return {
    async list() {
      const { defaultId, entries } = await loadCatalog(file)
      return { defaultId, presets: [...entries.values()].map(entry => entry.identity) }
    },
    async resolve(id?: unknown, revision?: unknown) {
      const { defaultId, entries } = await loadCatalog(file)
      const selected = id ?? defaultId
      const entry = typeof selected === 'string' ? entries.get(selected) : undefined
      if (!entry) throw new VerificationError(400, '找不到所选环境预设，请刷新列表。')
      if (revision !== undefined && entry.identity.revision !== revision) {
        throw new VerificationError(409, '环境预设修订已变更，请刷新列表。')
      }
      return { ...resolvePreset(entry.config), identity: entry.identity }
    },
  }
}

export type SceneEnvironmentService = ReturnType<typeof service>

export function apply(ctx: Context, config?: { catalogFile: string }) {
  if (!config?.catalogFile) throw new Error('请配置完整环境预设清单路径。')
  ctx.provide(environmentService, service(config.catalogFile))
}
