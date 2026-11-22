import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { readBaseline, readSceneModel, record, VerificationError, type SceneBaseline } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-plugin.js'
import { registerProtectedResource } from './web-resource.js'

export interface SceneStageConfig {
  catalogFile: string
}

interface Container {
  id: string
  name: string
  enabled: boolean
  zone: 'overview' | 'detail'
  presetId: string | null
  camera: SceneBaseline['camera']
}

interface Layout {
  id: string
  name: string
  slots: { id: string; containerId: string }[]
}

interface StageCatalog {
  revision: number
  containers: Container[]
  layouts: Layout[]
}

export const stageCatalogService = 'tunnelSceneStageCatalog'
export type SceneStageCatalogReader = () => Promise<StageCatalog>

export function stageSelection(catalog: StageCatalog, layoutId: unknown, slotId: unknown, requested?: string | null) {
  const layout = catalog.layouts.find(entry => entry.id === layoutId)
  const slot = layout?.slots.find(entry => entry.id === slotId)
  const container = catalog.containers.find(entry => entry.id === (requested ?? slot?.containerId))
  if (!slot || !container) throw new VerificationError(404, '找不到指定布局槽位或场景容器。')
  if (!container.enabled) throw new VerificationError(409, '所选场景容器已停用。')
  return { slot: { id: slot.id, containerId: container.id }, container }
}

function checkedCatalog(value: unknown): StageCatalog {
  const { revision, containers, layouts } = record(value)
  const invalid = () => new VerificationError(400, '场景目录中的容器、镜头或布局无效。')
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
  const validName = (name: unknown): name is string => typeof name === 'string' && name.trim().length > 0 && name.length <= 120
  const validVector = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
      !Array.isArray(containers) || !containers.length || !Array.isArray(layouts) || !layouts.length) throw invalid()
  const containerIds = new Set<string>()
  const safeContainers = containers.map(value => {
    const { id, name, enabled, zone, presetId, camera } = record(value)
    const { position, target } = record(camera)
    if (!validId(id) || containerIds.has(id) || !validName(name) || typeof enabled !== 'boolean' ||
        (zone !== 'overview' && zone !== 'detail') || (presetId !== null && !validId(presetId)) ||
        !validVector(position) || !validVector(target) || position.every((n, i) => n === target[i])) throw invalid()
    containerIds.add(id)
    return { id, name, enabled, zone, presetId, camera: { position, target } } satisfies Container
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

async function loadCatalog(file: string) {
  try {
    return checkedCatalog(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    throw new VerificationError(503, '无法读取有效的场景目录。')
  }
}

export function registerSceneStage(ctx: Context, config?: SceneStageConfig, baselineFile?: string) {
  const prefix = '/twin/api/scene-stage'
  const readStage = async () => {
    if (!config?.catalogFile) throw new VerificationError(503, '当前实例未配置场景目录。')
    return loadCatalog(config.catalogFile)
  }
  ctx.provide(stageCatalogService, readStage)
  const resource = (suffix: string, handler: (query: URLSearchParams, catalog: StageCatalog, file: string) => Promise<unknown>) => {
    ctx.effect(() => registerProtectedResource(ctx, prefix + suffix, async request => {
      try {
        if (!baselineFile) throw new VerificationError(503, '当前实例未配置场景模型基线。')
        const result = await handler(new URL(request.url).searchParams, await readStage(), baselineFile)
        return result instanceof Response ? result : Response.json(result, { headers: { 'cache-control': 'no-store' } })
      } catch (error) {
        return Response.json({ error: error instanceof VerificationError ? error.message : '场景载入失败。' },
          { status: error instanceof VerificationError ? error.status : 500, headers: { 'cache-control': 'no-store' } })
      }
    }))
  }
  resource('', async (_, catalog) => catalog)
  resource('/instance', async (query, catalog, file) => {
    const { slot, container } = stageSelection(catalog, query.get('layoutId'), query.get('slotId'), query.get('containerId'))
    const base = await readBaseline(file)
    const { file: _, ...model } = base.model
    const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
    const chosen = container.presetId && provider ? await provider.resolve(container.presetId, undefined, container.zone) : undefined
    return {
      id: randomUUID(),
      baseline: {
        version: base.version, container: { id: container.id, name: container.name },
        slot: { id: slot.id, containerId: container.id }, model, camera: container.camera,
        lighting: chosen?.lighting, background: chosen?.background, shadow: chosen?.shadow,
        fog: chosen?.fog, sky: chosen?.sky, ambience: chosen?.ambience, cloud: chosen?.cloud,
        vignette: chosen?.vignette, environmentPreset: chosen?.identity, environmentView: chosen?.view,
      },
      modelUrl: prefix + '/model',
    }
  })
  resource('/model', async (_, _catalog, file) => {
    const bytes = await readSceneModel(dirname(file), (await readBaseline(file)).model)
    return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'model/gltf-binary', 'cache-control': 'no-store' } })
  })
}
