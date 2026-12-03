import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'
import { isVegetationAssetSource, vegetationPath, vegetationService } from './vegetation-contract.js'
import { terrainService } from './terrain-contract.js'
import { openVegetationStore } from './vegetation-store.js'
import { registerVegetationManagement } from './vegetation-management.js'
import { registerVegetationAdminPages } from './vegetation-admin-pages.js'
import { registerVegetationVocabulary } from './vegetation-vocabulary.js'

export const name = 'dsh-tunnel-vegetation'
export const inject = ['webServer']

export interface Config {
  snapshotFile?: string
  acceptanceEnablePresetIds?: string[]
  storageConfigFile?: string
  stateFile?: string
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(vegetationService, false)) throw new Error('植被插件已在当前作用域装配，请勿重复挂载。')
  const file = config?.snapshotFile ?? new URL('../fixtures/vegetation/scene-s0.json', import.meta.url)
  const defaultRoot = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const defaultName = config?.snapshotFile ? 'vegetation-' + createHash('sha256').update(config.snapshotFile).digest('hex').slice(0,16) + '.sqlite' : 'vegetation.sqlite'
  const stateFile = config?.stateFile ?? join(defaultRoot, 'data', defaultName)
  if (stateFile !== ':memory:' && !isAbsolute(stateFile)) throw new Error('vegetation.stateFile 需要绝对路径。')
  const service = await openVegetationStore({ storageConfigFile: config?.storageConfigFile, stateFile }, file, config?.acceptanceEnablePresetIds ?? [])
  ctx.effect(() => service.close)
  registerVegetationAdminPages(ctx)
  registerVegetationVocabulary(ctx)
  registerVegetationManagement(ctx,service)
  ctx.provide(vegetationService, service)
  await ctx.inject([terrainService], scope => {
    scope.effect(() => scope.tunnelTerrain.registerReferenceGuard({
      id: 'vegetation',
      async hasReferences(modelId) {
        return await service.hasTerrainBindings(modelId) ? '地形模型仍有植被绑定，请先解除绑定。' : null
      },
    }))
  }).await()
  ctx.effect(() => registerProtectedResource(ctx, vegetationPath, async request => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    const query = new URL(request.url).searchParams
    const ids = ['modelId', 'versionId'].map(key => {
      const value = query.get(key) ?? ''
      return query.getAll(key).length === 1 && /^[1-9]\d*$/.test(value) ? Number(value) : NaN
    })
    if (!ids.every(Number.isSafeInteger)) return Response.json({ error: '需要有效的 modelId 和 versionId。' }, { status: 400 })
    const assetSource = query.get('source') ?? 'assets'
    if (query.getAll('source').length > 1 || !isVegetationAssetSource(assetSource))
      return Response.json({ error: 'source 须为 assets 或 terrain。' }, { status: 400 })
    const result = await service.resolve(ids[0], ids[1], assetSource)
    if (!result) return Response.json({ error: '该模型版本没有植被快照。' }, { status: 404 })
    return Response.json(result, { headers: { 'cache-control': 'no-store' } })
  }))
}
