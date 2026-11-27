import type { Context } from '@deepseek-ai/cordis'
import { HttpDomainError } from './domain-error.js'
import { environmentService } from './scene-environment-contract.js'
import { registerSceneEnvironmentAudio } from './scene-environment-audio.js'
import { serializeSceneWrite } from './scene-config-write.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

// 容器绑定与引用一律经环境服务登记的容器目录办理，这里不认识具体是哪几个场景插件。
export function registerEnvironmentPresetAdmin(ctx: Context) {
  registerSceneEnvironmentAudio(ctx, '/twin/api/environment-presets/ambient-audio')
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets', async request => {
    const headers = { 'cache-control': 'no-store' }
    try {
      const service = ctx.get(environmentService)
      if (!service) throw new HttpDomainError(503, '当前实例未启用环境预设插件。')
      const query = new URL(request.url).searchParams
      const id = query.get('id')
      if (query.get('bindings') === '1') return Response.json({ containers: await service.listBindings() }, { headers })
      if (id && query.get('references') === '1') {
        return Response.json({ references: await service.listReferences(id) }, { headers })
      }
      const result = id === null ? await service.listOriginals()
        : await service.readOriginal(id, query.get('zone') ?? undefined, query.get('theme') ?? undefined)
      return Response.json(result, { headers })
    } catch (error) {
      const known = error instanceof HttpDomainError
      return Response.json({ error: known ? error.message : '无法读取环境预设，请检查预设清单。' }, {
        status: known ? error.status : 500, headers,
      })
    }
  }))
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/environment-presets/save', async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      if (req.method !== 'POST') throw new HttpDomainError(405, '请用 POST 保存环境预设。')
      const service = ctx.get(environmentService)
      if (!service) throw new HttpDomainError(503, '当前实例未启用环境预设插件。')
      const input = await readInput(req, 128 * 1024)
      let result
      if (input.action === 'bind') {
        const { containerId, kind, presetId, expectRevision } = input
        if (typeof containerId !== 'string' || typeof kind !== 'string' ||
            (presetId !== null && typeof presetId !== 'string')) throw new HttpDomainError(400, '请选择容器与环境预设。')
        // 绑定让容器引用预设，须与预设删除同处全局锁；内部保存只取各自文件的锁，不会在同一路径上重入。
        result = await serializeSceneWrite(async () => {
          if (presetId !== null) await service.readOriginal(presetId)
          await service.saveBinding(kind, containerId, presetId, expectRevision)
          return { containerId, presetId }
        })
      } else if (input.action === 'delete') {
        if (typeof input.id !== 'string' || !input.id) throw new HttpDomainError(400, '请指定环境预设。')
        result = await service.deleteOriginal(input.id, input.expectRevision)
      } else result = await service.saveOriginal(input)
      res.end(JSON.stringify(result))
    } catch (error) {
      const known = error instanceof HttpDomainError
      res.statusCode = known ? error.status : 500
      res.end(JSON.stringify({ error: known ? error.message : '无法保存环境预设。' }))
    }
  }))
}
