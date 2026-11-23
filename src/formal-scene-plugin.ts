import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerFormalScene } from './formal-scene.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { formalEnvironmentBindingsService } from './scene-environment-bindings.js'
import { registerSceneEnvironmentAudio } from './scene-environment-audio.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { registerProtectedResource } from './web-resource.js'

export const name = 'dsh-tunnel-formal-scene'
export const inject = ['webServer', sceneAssetsService]

export interface Config {
  environmentBindingsFile?: string
  spaceBindingsFile?: string
}

export function apply(ctx: Context, config?: Config): void {
  const bindings = registerFormalScene(ctx, config?.environmentBindingsFile, config?.spaceBindingsFile)
  ctx.provide(formalEnvironmentBindingsService, bindings)
  registerAdminPages(ctx, 'formal')
  registerSceneEnvironmentAudio(ctx, '/twin/api/formal-scene/ambient-audio')
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene/environment-presets', async () => {
    const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
    if (!provider) return Response.json({ presets: [] }, { headers: { 'cache-control': 'no-store' } })
    try {
      return Response.json(await provider.listOriginals(), { headers: { 'cache-control': 'no-store' } })
    } catch {
      return Response.json({ error: '无法读取环境预设目录。' }, { status: 503 })
    }
  }))
}
