import type { Context } from '@deepseek-ai/cordis'
import { VerificationError } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { formalEnvironmentBindingsService, type FormalEnvironmentBindings } from './scene-environment-bindings.js'
import { registerSceneEnvironmentAudio } from './scene-environment-audio.js'
import { serializeSceneWrite } from './scene-config-write.js'
import { loadStageCatalog, stageCatalogService, type SceneStageCatalogReader, type SceneStageConfig } from './scene-stage-catalog.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export function registerEnvironmentPresetAdmin(ctx: Context, offlineFormal: Pick<FormalEnvironmentBindings, 'read'>, offlineStage?: SceneStageConfig) {
  const provider = () => ctx.get(environmentService) as SceneEnvironmentService | undefined
  const formal = () => ctx.get(formalEnvironmentBindingsService) as FormalEnvironmentBindings | undefined
  const stage = () => ctx.get(stageCatalogService) as SceneStageCatalogReader | undefined
  const bindings = async (includeOffline = false) => {
    const validation = stage()
    const productionService = formal()
    const active = Boolean(validation?.configured)
    const [production, sample] = await Promise.all([
      (productionService ?? (includeOffline ? offlineFormal : undefined))?.read(),
      active ? validation?.() : includeOffline && offlineStage
        ? loadStageCatalog(offlineStage.catalogFile, offlineStage.editableCatalogFile) : undefined,
    ])
    return [
      ...(production?.containers.map(row => ({ ...row, kind: 'formal', revision: production.revision,
        editable: Boolean(productionService) && production.editable })) ?? []),
      ...(sample?.containers ?? []).map(({ id, name, enabled, presetId }) => ({
        id, name, enabled, presetId, kind: 'stage', revision: sample!.revision, editable: active && Boolean(validation?.editable),
      })),
    ]
  }
  const refs = async (id: string) => (await bindings(true)).filter(row => row.presetId === id)
  registerSceneEnvironmentAudio(ctx, '/twin/api/environment-presets/ambient-audio')
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets', async request => {
    const headers = { 'cache-control': 'no-store' }
    try {
      const service = provider()
      if (!service) throw new VerificationError(503, '当前实例未启用环境预设插件。')
      const query = new URL(request.url).searchParams
      const id = query.get('id')
      if (query.get('bindings') === '1') return Response.json({ containers: await bindings() }, { headers })
      if (id && query.get('references') === '1') {
        return Response.json({ references: await refs(id) }, { headers })
      }
      const result = id === null ? await service.listOriginals()
        : await service.readOriginal(id, query.get('zone') ?? undefined, query.get('theme') ?? undefined)
      return Response.json(result, { headers })
    } catch (error) {
      const known = error instanceof VerificationError
      return Response.json({ error: known ? error.message : '无法读取环境预设，请检查预设清单。' }, {
        status: known ? error.status : 500, headers,
      })
    }
  }))
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/environment-presets/save', async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      if (req.method !== 'POST') throw new VerificationError(405, '请用 POST 保存环境预设。')
      const service = provider()
      if (!service) throw new VerificationError(503, '当前实例未启用环境预设插件。')
      const input = await readInput(req, 128 * 1024)
      let result
      if (input.action === 'bind') {
        const { containerId, kind, presetId, expectRevision } = input
        if (typeof containerId !== 'string' || (kind !== 'formal' && kind !== 'stage') ||
            (presetId !== null && typeof presetId !== 'string')) throw new VerificationError(400, '请选择容器与环境预设。')
        // 绑定让容器引用预设，须与预设删除同处全局锁；内部保存只取各自文件的锁，不会在同一路径上重入。
        result = await serializeSceneWrite(async () => {
          if (presetId !== null) await service.readOriginal(presetId)
          if (kind === 'formal') {
            const production = formal()
            if (!production) throw new VerificationError(503, '正式场景插件未启用。')
            await production.save(containerId, presetId, expectRevision)
          } else {
            const validation = stage()
            if (!validation) throw new VerificationError(503, '验证场景目录未配置。')
            await validation.saveEnvironment(containerId, presetId, expectRevision)
          }
          return { containerId, presetId }
        })
      } else if (input.action === 'delete') {
        if (typeof input.id !== 'string' || !input.id) throw new VerificationError(400, '请指定环境预设。')
        const id = input.id
        result = await service.deleteOriginal(id, input.expectRevision, () => refs(id))
      } else result = await service.saveOriginal(input)
      res.end(JSON.stringify(result))
    } catch (error) {
      const known = error instanceof VerificationError
      res.statusCode = known ? error.status : 500
      res.end(JSON.stringify({ error: known ? error.message : '无法保存环境预设。' }))
    }
  }))
}
