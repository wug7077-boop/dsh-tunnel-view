import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { readBaseline, readSceneModel, record, snapshotEnvironmentOverride, VerificationError, type SceneBaseline } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { replaceSceneJson, serializeSceneWrite } from './scene-config-write.js'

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

interface StageCatalog {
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

async function loadCatalog(file: string, editableFile?: string) {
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

export function registerSceneStage(ctx: Context, config?: SceneStageConfig, verificationBaseline?: string) {
  const prefix = '/twin/api/scene-stage'
  const baselineFile = config?.baselineFile ?? verificationBaseline
  if (config?.editableCatalogFile && resolve(config.editableCatalogFile) === resolve(config.catalogFile)) {
    throw new Error('场景可编辑目录须为独立文件。')
  }
  const readStage = async () => {
    if (!config?.catalogFile) throw new VerificationError(503, '当前实例未配置场景目录。')
    return loadCatalog(config.catalogFile, config.editableCatalogFile)
  }
  const stage: SceneStageCatalogReader = Object.assign(readStage, {
    baselineFile, configured: Boolean(config?.catalogFile), editable: Boolean(config?.editableCatalogFile),
    async saveEnvironment(id: string, presetId: string | null, expectRevision: unknown) {
      if (!config?.editableCatalogFile) throw new VerificationError(503, '验证场景的容器绑定为只读。')
      const current = await readStage()
      if (current.revision !== expectRevision) throw new VerificationError(409, '容器绑定已更新，请刷新后重试。')
      if (!current.containers.some(row => row.id === id)) throw new VerificationError(404, '找不到验证场景容器。')
      const value = { ...current, revision: current.revision + 1,
        containers: current.containers.map(row => row.id === id ? { ...row, presetId } : row) }
      await replaceSceneJson(config.editableCatalogFile, checkedCatalog(value))
    },
  })
  ctx.provide(stageCatalogService, stage)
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
  resource('', async (_, catalog) => ({ ...catalog, editable: Boolean(config?.editableCatalogFile) }))
  resource('/instance', async (query, catalog, file) => {
    const { slot, container } = stageSelection(catalog, query.get('layoutId'), query.get('slotId'), query.get('containerId'))
    const base = await readBaseline(file)
    const { file: _, ...model } = base.model
    const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
    const chosen = container.presetId && provider
      ? await provider.resolve(container.presetId, undefined, container.zone, undefined, container.environmentOverride) : undefined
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
  ctx.effect(() => registerProtectedHandler(ctx, prefix + '/save', async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      if (req.method !== 'POST') throw new VerificationError(405, '请用 POST 保存场景配置。')
      const file = config?.editableCatalogFile
      if (!file) throw new VerificationError(503, '当前实例的场景目录为只读。')
      const input = await readInput(req, 64 * 1024)
      const saved = await serializeSceneWrite(async () => {
        const current = await readStage()
        if (input.expectRevision !== current.revision) throw new VerificationError(409, '场景目录已更新，请重新加载后再保存。')
        const container = input.kind === 'container'
        if (!container && input.kind !== 'layout') throw new VerificationError(400, '场景配置类型无效。')
        const key = container ? 'containers' : 'layouts'
        const next = record(input.value)
        if (!current[key].some(item => item.id === next.id)) throw new VerificationError(404, '找不到待保存的场景配置。')
        if (container && next.presetId !== null) {
          const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
          if (!provider || !(await provider.listOriginals()).presets.some(item => item.id === next.presetId)) {
            throw new VerificationError(400, '所选环境预设不存在。')
          }
        }
        const value = checkedCatalog({ ...current, revision: current.revision + 1,
          [key]: current[key].map(item => item.id === next.id ? next : item) })
        await replaceSceneJson(file, value)
        return { ...value, editable: true }
      })
      res.end(JSON.stringify(saved))
    } catch (error) {
      res.statusCode = error instanceof VerificationError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof VerificationError ? error.message : '无法保存场景配置。' }))
    }
  }))
}
