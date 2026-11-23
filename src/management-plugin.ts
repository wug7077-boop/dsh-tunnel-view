import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerManagement, type ManagementConfig } from './management/index.js'
import { sceneAssets } from './management/scene-assets.js'
import { sceneAssetsService } from './scene-assets-contract.js'

export const name = 'dsh-tunnel-assets'
export const inject = ['webServer']
export type Config = ManagementConfig

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const catalog = await registerManagement(ctx, config)
  ctx.provide(sceneAssetsService, sceneAssets(catalog, () => ctx.get('tunnelLineSnapshots')))
  registerAdminPages(ctx, 'assets')
}
