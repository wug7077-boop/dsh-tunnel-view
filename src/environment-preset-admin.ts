import type { Context } from '@deepseek-ai/cordis'
import { VerificationError } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-plugin.js'
import { registerProtectedResource } from './web-resource.js'

export function registerEnvironmentPresetAdmin(ctx: Context) {
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets', async request => {
    const headers = { 'cache-control': 'no-store' }
    try {
      const service = ctx.get(environmentService) as SceneEnvironmentService | undefined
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
}
