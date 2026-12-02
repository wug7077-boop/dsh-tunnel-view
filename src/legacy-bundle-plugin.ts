import type { Context } from '@deepseek-ai/cordis'
import * as legacyFormal from './formal-scene-plugin.js'
import { openFormalSceneStore } from './formal-scene-store.js'
import { liveEnvironmentBindings } from './formal-scene.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import * as legacyVerification from './scene-verification-plugin.js'
import { environmentService, type PresetReferenceProvider } from './scene-environment-contract.js'
import { loadStageCatalog, type SceneStageConfig } from './scene-stage-catalog.js'
import * as legacyAssets from './management-plugin.js'

export const name = 'dsh-tunnel-view-legacy-bundle'
export const inject = ['webServer']

/** 旧组合 Profile 的配置结构；主入口沿用同一份。 */
export interface LegacyConfig {
  management?: legacyAssets.Config
  modules?: { assets?: boolean; formal?: boolean }
  sceneStage?: legacyVerification.Config['sceneStage']
  sceneVerification?: legacyVerification.Config['sceneVerification']
  formalScene?: legacyFormal.Config & { verificationPresetReferences?: SceneStageConfig }
}

/**
 * 按旧组合配置装配资产、正式场景、验证、管理页与预设管理。
 * 主入口与 dsh-tunnel-view/legacy-bundle 共用；单独挂载 legacy-bundle 时不含线路域的页面与接口。
 */
export async function mountLegacyBundle(ctx: Context, config?: LegacyConfig): Promise<void> {
  if (config?.modules?.assets !== false) await ctx.plugin(legacyAssets, config?.management).await()
  const stageFile = config?.sceneStage?.editableCatalogFile
  const formal = {
    stateFile: config?.formalScene?.stateFile,
    storageConfigFile: config?.formalScene?.storageConfigFile,
    catalogFile: config?.formalScene?.catalogFile,
    environmentBindingsFile: config?.formalScene?.environmentBindingsFile ?? (stageFile && stageFile + '.environment.json'),
    spaceBindingsFile: config?.formalScene?.spaceBindingsFile ?? (stageFile && stageFile + '.spaces.json'),
  }
  if (config?.modules?.formal !== false) {
    const fiber = ctx.plugin(legacyFormal, formal)
    if (ctx.get(sceneAssetsService)) await fiber.await()
  }
  if (config?.sceneVerification || config?.sceneStage) {
    await ctx.plugin(legacyVerification, {
      sceneVerification: config.sceneVerification, sceneStage: config.sceneStage,
    }).await()
  }
  const offline: PresetReferenceProvider[] = []
  const stage = config?.formalScene?.verificationPresetReferences ?? config?.sceneStage
  if (stage) offline.push({
    id: 'stage', offline: true,
    async listBindings() {
      const { containers, revision } = await loadStageCatalog(stage.catalogFile, stage.editableCatalogFile)
      return containers.map(({ id, name, enabled, presetId }) => ({ id, name, enabled, presetId, revision, editable: false }))
    },
  })
  await ctx.inject([environmentService], async scope => {
    if (config?.modules?.formal === false && (formal.environmentBindingsFile || formal.catalogFile || config.formalScene?.stateFile)) {
      const store = await openFormalSceneStore(formal, () => undefined)
      try {
        await store.claimEnvironment()
        await scope.tunnelSceneEnvironment.importFormalBindings(async (preferredFile, defaultCatalogFile) =>
          (await liveEnvironmentBindings((await store.snapshot()).catalog, preferredFile ?? formal.environmentBindingsFile, defaultCatalogFile)).read(true))
      } finally { await store.close() }
    }
    for (const provider of offline) scope.effect(() => scope.tunnelSceneEnvironment.registerReferenceProvider(provider))
  }).await()
}

const assemblyOwner = Symbol.for('dsh-tunnel-view.assembly-owner')

export function claimAssembly(ctx: Context, owner: 'core' | 'legacy-bundle') {
  const root = ctx.root as Context & { [assemblyOwner]?: string }
  const current = root[assemblyOwner]
  if (current) throw new Error(current === 'legacy-bundle' && owner === 'core'
    ? 'legacy-bundle 已在当前作用域装配，主插件与它只能装配一个。' : '主插件已在当前作用域装配，请勿重复挂载。')
  root[assemblyOwner] = owner
  ctx.effect(() => () => { delete root[assemblyOwner] })
}

export async function apply(ctx: Context, config?: LegacyConfig): Promise<void> {
  claimAssembly(ctx, 'legacy-bundle')
  await mountLegacyBundle(ctx, config)
}
