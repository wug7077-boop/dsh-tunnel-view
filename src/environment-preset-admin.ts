import type { Context } from '@deepseek-ai/cordis'
import { VerificationError } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-plugin.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export function registerEnvironmentPresetAdmin(ctx: Context) {
  const provider = () => ctx.get(environmentService) as SceneEnvironmentService | undefined
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets', async request => {
    const headers = { 'cache-control': 'no-store' }
    try {
      const service = provider()
      if (!service) throw new VerificationError(503, '当前实例未启用环境预设插件。')
      const query = new URL(request.url).searchParams
      const id = query.get('id')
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
      const result = await service.saveOriginal(await readInput(req, 128 * 1024))
      res.end(JSON.stringify(result))
    } catch (error) {
      const known = error instanceof VerificationError
      res.statusCode = known ? error.status : 500
      res.end(JSON.stringify({ error: known ? error.message : '无法保存环境预设。' }))
    }
  }))
}
