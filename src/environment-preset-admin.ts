import type { Context } from '@deepseek-ai/cordis'
import { VerificationError } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import type { FormalEnvironmentBindings } from './scene-environment-bindings.js'
import { serializeSceneWrite } from './scene-config-write.js'
import { loadStageCatalog, stageCatalogService, type SceneStageCatalogReader, type SceneStageConfig } from './scene-stage-catalog.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export function registerEnvironmentPresetAdmin(ctx: Context, formal: FormalEnvironmentBindings, offlineStage?: SceneStageConfig) {
  const provider = () => ctx.get(environmentService) as SceneEnvironmentService | undefined
  const stage = () => ctx.get(stageCatalogService) as SceneStageCatalogReader | undefined
  const bindings = async (includeOffline = false) => {
    const validation = stage()
    const active = Boolean(validation?.configured)
    const [production, sample] = await Promise.all([
      formal.read(),
      active ? validation?.() : includeOffline && offlineStage
        ? loadStageCatalog(offlineStage.catalogFile, offlineStage.editableCatalogFile) : undefined,
    ])
    return [
      ...production.containers.map(row => ({ ...row, kind: 'formal', revision: production.revision, editable: production.editable })),
      ...(sample?.containers ?? []).map(({ id, name, enabled, presetId }) => ({
        id, name, enabled, presetId, kind: 'stage', revision: sample!.revision, editable: active && Boolean(validation?.editable),
      })),
    ]
  }
  const refs = async (id: string) => (await bindings(true)).filter(row => row.presetId === id)
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets/ambient-audio', async request => {
    try {
      const service = provider()
      if (!service) throw new VerificationError(503, '环境插件未启用。')
      const bytes = await service.readAudio(new URL(request.url).searchParams.get('biome'))
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } })
    } catch (error) {
      const known = error instanceof VerificationError
      return Response.json({ error: known ? error.message : '无法读取环境声。' }, { status: known ? error.status : 500 })
    }
  }))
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
        result = await serializeSceneWrite(async () => {
          if (presetId !== null) await service.readOriginal(presetId)
          if (kind === 'formal') await formal.save(containerId, presetId, expectRevision)
          else {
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
