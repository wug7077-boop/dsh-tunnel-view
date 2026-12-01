import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerSceneStage } from './scene-stage.js'
import { stageCatalogService, type SceneStageConfig } from './scene-stage-catalog.js'
import { registerSceneVerification, type SceneVerificationConfig } from './scene-verification.js'

export const name = 'dsh-tunnel-scene-verification'
export const inject = ['webServer']

export interface Config {
  sceneVerification?: SceneVerificationConfig
  sceneStage?: SceneStageConfig
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(stageCatalogService, false)) throw new Error('场景验证插件已在当前作用域装配，请勿重复挂载。')
  const references = registerSceneStage(ctx, config?.sceneStage, config?.sceneVerification?.baselineFile)
  registerSceneVerification(ctx, config?.sceneVerification)
  await registerAdminPages(ctx, 'verification')
  await references
}
