import type { Context } from '@deepseek-ai/cordis'
import * as legacyFormal from './formal-scene-plugin.js'
import { environmentContainers } from './formal-scene-directory.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { formalEnvironmentBindings } from './scene-environment-bindings.js'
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
  modules?: { assets?: boolean; formal?: boolean }
  sceneStage?: legacyVerification.Config['sceneStage']
  sceneVerification?: legacyVerification.Config['sceneVerification']
  formalScene?: legacyFormal.Config & { verificationPresetReferences?: SceneStageConfig }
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
  const formal = {
    environmentBindingsFile: config?.formalScene?.environmentBindingsFile ?? (stageFile && stageFile + '.environment.json'),
    spaceBindingsFile: config?.formalScene?.spaceBindingsFile ?? (stageFile && stageFile + '.spaces.json'),
  }
  if (config?.modules?.formal !== false) {
    const fiber = ctx.plugin(legacyFormal, formal)
    if (ctx.get(sceneAssetsService)) await fiber.await()
  }
  registerAdminPages(ctx, 'main')
  registerEnvironmentPresetAdmin(ctx, formalEnvironmentBindings(environmentContainers, formal.environmentBindingsFile),
    config?.formalScene?.verificationPresetReferences ?? config?.sceneStage)
  if (config?.sceneVerification || config?.sceneStage) {
    await ctx.plugin(legacyVerification, {
      sceneVerification: config.sceneVerification, sceneStage: config.sceneStage,
    }).await()
  }
}
