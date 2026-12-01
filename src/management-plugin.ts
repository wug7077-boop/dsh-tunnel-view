import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerManagement, type ManagementConfig } from './management/index.js'
import { sceneAssets } from './management/scene-assets.js'
import { engineeringBusinessService, engineeringObjectsService } from './engineering-objects-contract.js'
import { sceneAssetsService } from './scene-assets-contract.js'

export const name = 'dsh-tunnel-assets'
export const inject = ['webServer']
export type Config = ManagementConfig

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(sceneAssetsService, false)) throw new Error('资产与空间插件已在当前作用域装配，请勿重复挂载。')
  const { catalog, objects, business } = await registerManagement(ctx, config)
  ctx.provide(sceneAssetsService, sceneAssets(catalog, () => ctx.get('tunnelLineSnapshots')))
  ctx.provide(engineeringObjectsService, objects)
  ctx.provide(engineeringBusinessService, business)
  await registerAdminPages(ctx, 'assets')
}
