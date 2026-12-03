import { registerBusinessDetails } from './business-detail-registry.js'
import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerManagement, type ManagementConfig } from './management/index.js'
import { sceneAssets } from './management/scene-assets.js'
import { dictionariesService } from './dictionaries-contract.js'
import { engineeringBusinessService, engineeringObjectsService } from './engineering-objects-contract.js'
import { sceneAssetsService } from './scene-assets-contract.js'

export const name = 'dsh-tunnel-assets'
export const inject = ['webServer']
export type Config = ManagementConfig

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(sceneAssetsService, false)) throw new Error('资产与空间插件已在当前作用域装配，请勿重复挂载。')
  const { catalog, objects, business, publish } = await registerManagement(ctx, config)
  registerBusinessDetails(ctx)
  ctx.provide(sceneAssetsService, sceneAssets(catalog, () => ctx.get('tunnelLineSnapshots')))
  ctx.provide(engineeringObjectsService, objects)
  ctx.provide(engineeringBusinessService, business)
  // 数据字典在线时，字典变更也视为业务类型目录变化；字典停用后订阅随作用域释放。
  await ctx.inject([dictionariesService], scope => {
    scope.effect(() => scope.tunnelDictionaries.subscribe(() => publish({ kind: 'business' })))
  }).await()
  await registerAdminPages(ctx, 'assets')
}
