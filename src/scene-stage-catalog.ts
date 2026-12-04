import { readFile } from 'node:fs/promises'
import { record, snapshotEnvironmentOverride, VerificationError, type SceneBaseline } from './scene-baseline.js'

export interface SceneStageConfig {
  catalogFile: string
  baselineFile?: string
  editableCatalogFile?: string
}

interface Container {
  id: string
  name: string
  enabled: boolean
  zone: 'overview' | 'detail'
  presetId: string | null
  camera: SceneBaseline['camera']
  environmentOverride?: Record<string, unknown>
}

interface Layout {
  id: string
  name: string
  slots: { id: string; containerId: string }[]
}

export interface StageCatalog {
  revision: number
  containers: Container[]
  layouts: Layout[]
}

export const stageCatalogService = 'tunnelSceneStageCatalog'
export type SceneStageCatalogReader = (() => Promise<StageCatalog>) & {
  baselineFile?: string
  configured: boolean
  editable: boolean
  saveEnvironment(id: string, presetId: string | null, expectRevision: unknown): Promise<void>
}

export function stageSelection(catalog: StageCatalog, layoutId: unknown, slotId: unknown, requested?: string | null) {
  const layout = catalog.layouts.find(entry => entry.id === layoutId)
  const slot = layout?.slots.find(entry => entry.id === slotId)
  const container = catalog.containers.find(entry => entry.id === (requested ?? slot?.containerId))
  if (!slot || !container) throw new VerificationError(404, '找不到指定布局槽位或场景容器。')
  if (!container.enabled) throw new VerificationError(409, '所选场景容器已停用。')
  return { slot: { id: slot.id, containerId: container.id }, container }
}

/** 布局槽位只能引用启用的容器；保存布局前调用，避免验证目标在运行时才发现已停用。 */
export function assertLayoutSlotsEnabled(catalog: StageCatalog) {
  const containers = new Map(catalog.containers.map(row => [row.id, row]))
  for (const layout of catalog.layouts) {
    const disabled = layout.slots
      .map(slot => containers.get(slot.containerId))
      .filter(container => container?.enabled === false)
    if (disabled.length) {
      throw new VerificationError(400,
        `验证布局不能引用已停用的容器：${disabled.map(container => container!.name).join('、')}。`)
    }
  }
}

/** 停用容器前核对的引用布局；返回空数组表示可以停用。 */
export function layoutsReferencing(catalog: StageCatalog, containerId: string) {
  return catalog.layouts.filter(layout => layout.slots.some(slot => slot.containerId === containerId))
}

export function checkedCatalog(value: unknown): StageCatalog {
  const { revision, containers, layouts } = record(value)
  const invalid = () => new VerificationError(400, '场景目录中的容器、镜头或布局无效。')
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
  const validName = (name: unknown): name is string => typeof name === 'string' && name.trim().length > 0 && name.length <= 120
  const validVector = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
      !Array.isArray(containers) || !containers.length || !Array.isArray(layouts) || !layouts.length) throw invalid()
  const containerIds = new Set<string>()
  const safeContainers = containers.map(value => {
    const { id, name, enabled, zone, presetId, camera, environmentOverride } = record(value)
    const { position, target } = record(camera)
    if (!validId(id) || containerIds.has(id) || !validName(name) || typeof enabled !== 'boolean' ||
        (zone !== 'overview' && zone !== 'detail') || (presetId !== null && !validId(presetId)) ||
        !validVector(position) || !validVector(target) || position.every((n, i) => n === target[i])) throw invalid()
    containerIds.add(id)
    return { id, name, enabled, zone, presetId, camera: { position, target },
      environmentOverride: snapshotEnvironmentOverride(environmentOverride) } satisfies Container
  })
  const layoutIds = new Set<string>()
  const safeLayouts = layouts.map(value => {
    const { id, name, slots } = record(value)
    if (!validId(id) || layoutIds.has(id) || !validName(name) || !Array.isArray(slots) || slots.length < 1 || slots.length > 3) throw invalid()
    layoutIds.add(id)
    const slotIds = new Set<string>()
    const safeSlots = slots.map(value => {
      const { id, containerId } = record(value)
      if (!validId(id) || slotIds.has(id) || !validId(containerId) || !containerIds.has(containerId)) throw invalid()
      slotIds.add(id)
      return { id, containerId }
    })
    return { id, name, slots: safeSlots }
  })
  return { revision, containers: safeContainers, layouts: safeLayouts }
}

export async function loadStageCatalog(file: string, editableFile?: string) {
  try {
    if (editableFile) {
      try { return checkedCatalog(JSON.parse(await readFile(editableFile, 'utf8'))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    return checkedCatalog(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    throw new VerificationError(503, '无法读取有效的场景目录。')
  }
}

// 验证插件提供；场景验证按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelSceneStageCatalog: SceneStageCatalogReader
  }
}
