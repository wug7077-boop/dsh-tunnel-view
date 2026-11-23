import type { Context } from '@deepseek-ai/cordis'
import { registerFormalScene } from './formal-scene.js'
import { registerAdminPages } from './admin-pages.js'
import { registerEnvironmentPresetAdmin } from './environment-preset-admin.js'
import { loadLineSnapshots } from './line-snapshot.js'
import { registerLinearSpanQuery } from './linear-span-query.js'
import { registerSceneVerification, type SceneVerificationConfig } from './scene-verification.js'
import { registerSceneStage, type SceneStageConfig } from './scene-stage.js'

import { registerManagement, type ManagementConfig } from './management/index.js'

export const name = 'dsh-tunnel-view'
export const inject = ['webServer']

export interface Config {
  management?: ManagementConfig
  sceneStage?: SceneStageConfig
  sceneVerification?: SceneVerificationConfig
  lineSnapshotFile?: string
  lineSnapshotFiles?: string[]
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const files = config?.lineSnapshotFiles
  if (files !== undefined && !Array.isArray(files)) {
    throw new Error('lineSnapshotFiles 必须是线路快照路径列表')
  }
  const first = config?.lineSnapshotFile
  const paths = first === undefined ? files ?? [] : [first, ...(files ?? [])]
  if (paths.length > 0) {
    const source = await loadLineSnapshots(paths)
    ctx.provide('tunnelLineSnapshots', source)
  }
  ctx.effect(() => registerLinearSpanQuery(ctx, 'lines'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'spans'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'chainage'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'segment'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'calibration'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'reference'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'bendConfig'))
  registerSceneVerification(ctx, config?.sceneVerification)
  registerSceneStage(ctx, config?.sceneStage, config?.sceneVerification?.baselineFile)
  const management = await registerManagement(ctx, config?.management)
  const stageFile = config?.sceneStage?.editableCatalogFile
  const formal = registerFormalScene(ctx, management, stageFile ? stageFile + '.environment.json' : undefined,
    stageFile ? stageFile + '.spaces.json' : undefined)
  registerAdminPages(ctx)
  registerEnvironmentPresetAdmin(ctx, formal)
}
