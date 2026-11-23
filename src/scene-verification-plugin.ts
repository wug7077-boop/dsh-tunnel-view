import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerSceneStage } from './scene-stage.js'
import type { SceneStageConfig } from './scene-stage-catalog.js'
import { registerSceneVerification, type SceneVerificationConfig } from './scene-verification.js'

export const name = 'dsh-tunnel-scene-verification'
export const inject = ['webServer']

export interface Config {
  sceneVerification?: SceneVerificationConfig
  sceneStage?: SceneStageConfig
}

export function apply(ctx: Context, config?: Config): void {
  registerSceneStage(ctx, config?.sceneStage, config?.sceneVerification?.baselineFile)
  registerSceneVerification(ctx, config?.sceneVerification)
  registerAdminPages(ctx, 'verification')
}
