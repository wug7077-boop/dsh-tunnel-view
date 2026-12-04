import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { readBaseline, readSceneModel, record, VerificationError, type SceneBaseline } from './scene-baseline.js'
import { openPluginStorage } from './plugin-storage.js'
import { environmentService } from './scene-environment-contract.js'
import { assertLayoutSlotsEnabled, checkedCatalog, layoutsReferencing, loadStageCatalog, stageCatalogService, stageSelection, type SceneStageCatalogReader, type SceneStageConfig, type StageCatalog } from './scene-stage-catalog.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { replaceSceneJson, serializeSceneWrite } from './scene-config-write.js'

export function registerSceneStage(ctx: Context, config?: SceneStageConfig, verificationBaseline?: string) {
  const prefix = '/twin/api/scene-stage'
  const baselineFile = config?.baselineFile ?? verificationBaseline
  if (config?.editableCatalogFile && resolve(config.editableCatalogFile) === resolve(config.catalogFile)) {
    throw new Error('场景可编辑目录须为独立文件。')
  }
  const readStage = async () => {
    if (!config?.catalogFile) throw new VerificationError(503, '当前实例未配置场景目录。')
    return loadStageCatalog(config.catalogFile, config.editableCatalogFile)
  }
  async function commit<T>(preset: unknown, operation: (current: StageCatalog) => Promise<T>) {
    if (!config?.editableCatalogFile) throw new VerificationError(503, '验证场景的容器绑定为只读。')
    const file = config.editableCatalogFile
    const provider = ctx.get(environmentService, false)
    if (!provider && preset !== null) throw new VerificationError(503, '环境插件未上线，无法保存预设引用。')
    // 无环境服务的宿主仍可改布局和解绑。所有宿主共用文件旁的锁，避免旧目录快照重新写回已移除的引用。
    const update = async () => {
      const lock = await openPluginStorage({ stateFile: resolve(file) + '.lock.sqlite' })
      try { return await lock.transaction(async () => operation(await readStage())) }
      finally { await lock.close() }
    }
    if (!provider) return update()
    return provider.withStageWrite(config, preset, update)
  }
  const stage: SceneStageCatalogReader = Object.assign(readStage, {
    baselineFile, configured: Boolean(config?.catalogFile), editable: Boolean(config?.editableCatalogFile),
    async saveEnvironment(id: string, presetId: string | null, expectRevision: unknown) {
      const target = config?.editableCatalogFile
      if (!target) throw new VerificationError(503, '验证场景的容器绑定为只读。')
      return commit(presetId, async current => {
        if (current.revision !== expectRevision) throw new VerificationError(409, '容器绑定已更新，请刷新后重试。')
        if (!current.containers.some(row => row.id === id)) throw new VerificationError(404, '找不到验证场景容器。')
        const value = { ...current, revision: current.revision + 1,
          containers: current.containers.map(row => row.id === id ? { ...row, presetId } : row) }
        await replaceSceneJson(target, checkedCatalog(value))
      })
    },
  })
  ctx.provide(stageCatalogService, stage)
  // 环境插件早于或晚于本插件装配都一样：等它上线再登记容器引用，验证插件停用时登记随之注销。
  const references = config?.catalogFile ? ctx.inject([environmentService], async scope => {
    await scope.tunnelSceneEnvironment.registerStageSource(config)
    scope.effect(() => scope.tunnelSceneEnvironment.registerReferenceProvider({
      id: 'stage', catalogSource: config,
      async listBindings() {
        const catalog = await stage()
        return catalog.containers.map(({ id, name, enabled, presetId }) =>
          ({ id, name, enabled, presetId, revision: catalog.revision, editable: stage.editable }))
      },
      saveBinding: stage.saveEnvironment,
    }))
  }).await() : undefined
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
    const provider = ctx.get(environmentService)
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
      // 保存的容器引用预设，须与预设删除互斥；读改写再按目录文件加锁，次序恒为先全局后文件。
      const next = record(input.value)
      const saved = await serializeSceneWrite(() => commit(input.kind === 'container' ? next.presetId : null, async current => {
        if (input.expectRevision !== current.revision) throw new VerificationError(409, '场景目录已更新，请重新加载后再保存。')
        const container = input.kind === 'container'
        if (!container && input.kind !== 'layout') throw new VerificationError(400, '场景配置类型无效。')
        const key = container ? 'containers' : 'layouts'
        if (!current[key].some(item => item.id === next.id)) throw new VerificationError(404, '找不到待保存的场景配置。')
        if (container && next.enabled === false) {
          const layouts = layoutsReferencing(current, String(next.id))
          if (layouts.length) {
            throw new VerificationError(409,
              `容器仍被验证布局引用：${layouts.map(row => row.name).join('、')}；请先更换这些布局中引用它的槽位。`)
          }
        }
        const value = checkedCatalog({ ...current, revision: current.revision + 1,
          [key]: current[key].map(item => item.id === next.id ? next : item) })
        if (!container) {
          assertLayoutSlotsEnabled({ ...value, layouts: value.layouts.filter(item => item.id === next.id) })
        }
        await replaceSceneJson(file, value)
        return { ...value, editable: true }
      }))
      res.end(JSON.stringify(saved))
    } catch (error) {
      res.statusCode = error instanceof VerificationError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof VerificationError ? error.message : '无法保存场景配置。' }))
    }
  }))
  return references
}
