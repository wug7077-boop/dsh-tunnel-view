import type { Context } from '@deepseek-ai/cordis'
import * as legacyFormal from './formal-scene-plugin.js'
import { openFormalSceneStore } from './formal-scene-store.js'
import { liveEnvironmentBindings } from './formal-scene.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { registerAdminPages } from './admin-pages.js'
import { registerEnvironmentPresetAdmin } from './environment-preset-admin.js'
import * as legacyVerification from './scene-verification-plugin.js'
import { environmentService, type PresetReferenceProvider } from './scene-environment-contract.js'
import { loadStageCatalog, type SceneStageConfig } from './scene-stage-catalog.js'
import * as legacyAssets from './management-plugin.js'
import { ensureWorkspaceShell } from './workspace-shell.js'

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
  await registerAdminPages(ctx, 'environment')
  registerEnvironmentPresetAdmin(ctx)
  if (config?.sceneVerification || config?.sceneStage) {
    await ctx.plugin(legacyVerification, {
      sceneVerification: config.sceneVerification, sceneStage: config.sceneStage,
    }).await()
  }
  // 正式与验证插件停用期间，按原绑定文件登记只读的容器目录，删除预设时仍能查出容器引用。
  // 同一目录的在线提供方在线时优先于这里，所以两者并存也不影响。
  const offline: PresetReferenceProvider[] = [{
    id: 'formal', offline: true,
    async listBindings() {
      const store = await openFormalSceneStore(formal, () => undefined)
      try {
        const { catalog } = await store.snapshot()
        const source = await liveEnvironmentBindings(catalog, formal.environmentBindingsFile)
        const { containers, revision } = await source.read()
        return containers.map(row => ({ ...row, revision, editable: false }))
      } finally { await store.close() }
    },
  }]
  const stage = config?.formalScene?.verificationPresetReferences ?? config?.sceneStage
  if (stage) offline.push({
    id: 'stage', offline: true,
    async listBindings() {
      const { containers, revision } = await loadStageCatalog(stage.catalogFile, stage.editableCatalogFile)
      return containers.map(({ id, name, enabled, presetId }) => ({ id, name, enabled, presetId, revision, editable: false }))
    },
  })
  await ctx.inject([environmentService], scope => {
    for (const provider of offline) scope.effect(() => scope.tunnelSceneEnvironment.registerReferenceProvider(provider))
  }).await()
}

// 须是 async 函数：Cordis 把返回 Promise 的普通函数当作构造函数，不会等待装配完成。
export async function apply(ctx: Context, config?: LegacyConfig): Promise<void> {
  // 主入口已含这份旧组合装配，两者在同一作用域只能装一个。
  const shell = ensureWorkspaceShell(ctx)
  if (shell.has('line') || shell.has('environment')) throw new Error('主插件已在当前作用域装配，请勿重复挂载。')
  await mountLegacyBundle(ctx, config)
}
