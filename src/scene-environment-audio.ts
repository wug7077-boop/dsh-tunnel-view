import type { Context } from '@deepseek-ai/cordis'
import { VerificationError } from './scene-baseline.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { registerProtectedResource } from './web-resource.js'

export function registerSceneEnvironmentAudio(ctx: Context, path: string) {
  ctx.effect(() => registerProtectedResource(ctx, path, async request => {
    try {
      const service = ctx.get(environmentService) as SceneEnvironmentService | undefined
      if (!service) throw new VerificationError(503, '环境插件未启用。')
      const bytes = await service.readAudio(new URL(request.url).searchParams.get('biome'))
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } })
    } catch (error) {
      const known = error instanceof VerificationError
      return Response.json({ error: known ? error.message : '无法读取环境声。' }, { status: known ? error.status : 500 })
    }
  }))
}
