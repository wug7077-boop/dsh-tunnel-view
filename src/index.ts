import type { Context } from '@deepseek-ai/cordis'
import { registerFormalScene } from './formal-scene.js'
import { registerAdminPages } from './admin-pages.js'
import { registerEnvironmentPresetAdmin } from './environment-preset-admin.js'
import { loadLineSnapshots } from './line-snapshot.js'
import { registerLinearSpanQuery } from './linear-span-query.js'
import * as legacyVerification from './scene-verification-plugin.js'
import type { SceneStageConfig } from './scene-stage-catalog.js'
import * as legacyAssets from './management-plugin.js'

export const name = 'dsh-tunnel-view'
export const inject = ['webServer']

export interface Config {
  management?: legacyAssets.Config
  modules?: { assets?: boolean }
  sceneStage?: legacyVerification.Config['sceneStage']
  sceneVerification?: legacyVerification.Config['sceneVerification']
  formalScene?: {
    environmentBindingsFile?: string
    spaceBindingsFile?: string
    verificationPresetReferences?: SceneStageConfig
  }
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
  if (config?.modules?.assets !== false) await ctx.plugin(legacyAssets, config?.management).await()
  const stageFile = config?.sceneStage?.editableCatalogFile
  const formal = registerFormalScene(ctx,
    config?.formalScene?.environmentBindingsFile ?? (stageFile && stageFile + '.environment.json'),
    config?.formalScene?.spaceBindingsFile ?? (stageFile && stageFile + '.spaces.json'))
  registerAdminPages(ctx, 'main')
  registerEnvironmentPresetAdmin(ctx, formal, config?.formalScene?.verificationPresetReferences ?? config?.sceneStage)
  if (config?.sceneVerification || config?.sceneStage) {
    await ctx.plugin(legacyVerification, {
      sceneVerification: config.sceneVerification, sceneStage: config.sceneStage,
    }).await()
  }
}
