import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'
import { isVegetationAssetSource, vegetationPath, vegetationService } from './vegetation-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { ensureContainerConfigRegistry } from './container-config-registry.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import { registerInstanceAssets } from './plugin-instance-management.js'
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
  const service = await openVegetationStore({ storageConfigFile: config?.storageConfigFile, stateFile, root: ctx.root }, file, config?.acceptanceEnablePresetIds ?? [])
  ctx.effect(() => service.close)
  registerVegetationAdminPages(ctx)
  registerVegetationVocabulary(ctx)
  registerVegetationManagement(ctx,service)
  ctx.provide(vegetationService, service)
  await registerInstanceAssets(ctx, 'vegetation', ['container-panel.js', 'config-panel.js'])
  ctx.effect(() => ensurePluginDetailRegistry(ctx).register({
    pluginId: 'vegetation', runtimeConfig: () => ({ panelModuleUrl: '/twin/vegetation/assets/config-panel.js' }),
  }))
  ctx.effect(() => ensureContainerConfigRegistry(ctx).register({
    id: 'vegetation', title: '植被', order: 40, panelModuleUrl: '/twin/vegetation/assets/container-panel.js',
    cleanupContainerBinding: id => service.cleanupContainerBinding(id),
    async describeContainerBinding(id) {
      const { instances, containerBindings } = await service.summary()
      const binding = containerBindings.find(row => row.containerId === id)
      const instance = instances.find(row => row.id === binding?.instanceId)
      if (!binding || !instance) return null
      return (binding.enabled ? '已启用' : '已停用') + ' · ' + instance.name + '（' + instance.boundMeshCount + ' 个绑定面）'
    },
  }))
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'vegetation', reloadMode: 'rebuild-slot', broadcastChannel: 'tunnel-vegetation',
    async resolveForLayout(ids, context) {
      const containerBindings = await service.listContainerBindings()
      const bindings = ids.map(id => {
        const generation = context?.containers.get(id)?.generation
        return containerBindings.find(b => b.containerId === id && (!generation || b.containerGeneration === generation))
      })
      const content = new Map<string, { digest: string; boundMeshCount: number }>()
      for (const instanceId of new Set(bindings.flatMap(b => b?.enabled ? [b.instanceId] : []))) {
        const { catalog } = await service.read(instanceId)
        const meshes = catalog.models.flatMap(model => model.meshes.filter(m => m.presetId !== null)
          .map(mesh => ({ key: [model.assetSource ?? 'assets', model.modelId, model.versionId, mesh.gltfNodeIndex,
            mesh.gltfMeshIndex, mesh.primitiveIndex].join('/'), sha256: model.sha256, mesh })))
          .sort((a, b) => a.key.localeCompare(b.key))
        const referenced = new Set(meshes.map(row => row.mesh.presetId))
        const presets = catalog.presets.filter(p => referenced.has(p.id)).sort((a, b) => a.id.localeCompare(b.id))
          .map(p => [p.id, p.name, p.config])
        content.set(instanceId, { boundMeshCount: meshes.length,
          digest: createHash('sha256').update(JSON.stringify([meshes, presets])).digest('hex') })
      }
      return { byContainer: Object.fromEntries(ids.map((id, i) => {
        const b = bindings[i]
        return [id, { data: b ? { instanceId: b.instanceId, enabled: b.enabled, ...(b.enabled && content.get(b.instanceId)) } : null }]
      })) }
    },
  }))
  await ctx.inject([formalContainerDirectoryService], async scope => {
    const directory = scope.tunnelFormalContainerDirectory
    const migrate = async () => service.migrateInitialContainerBindings(await directory.listContainers())
    if (directory.withBindingWrite) await directory.withBindingWrite(migrate)
    else await migrate()
  }).await()
  await ctx.inject([terrainService], scope => {
    scope.effect(() => scope.tunnelTerrain.registerReferenceGuard({
      id: 'vegetation',
      async hasReferences(modelId) {
        return await service.hasTerrainBindings(modelId) ? '地形模型仍有植被绑定，请先解除绑定。' : null
      },
      async hasVersionReferences(modelId, versionId) {
        return await service.hasTerrainVersionBindings(modelId, versionId) ? '地形版本仍有植被绑定，请先解除绑定。' : null
      },
    }))
  }).await()
  ctx.effect(() => registerProtectedResource(ctx, vegetationPath, async request => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    const query = new URL(request.url).searchParams
    const containerId = query.get('containerId'), instanceId = query.get('instanceId')
    if (new Set(query.keys()).size !== query.size ||
        (containerId !== null && instanceId !== null) || containerId === '' || instanceId === '')
      return Response.json({ error: '请提供唯一的查询参数，容器与实例只能选其一。' }, { status: 400 })
    const ids = ['modelId', 'versionId'].map(key => {
      const value = query.get(key) ?? ''
      return /^[1-9]\d*$/.test(value) ? Number(value) : NaN
    })
    if (!ids.every(Number.isSafeInteger)) return Response.json({ error: '需要有效的 modelId 和 versionId。' }, { status: 400 })
    const assetSource = query.get('source') ?? 'assets'
    if (!isVegetationAssetSource(assetSource))
      return Response.json({ error: 'source 须为 assets 或 terrain。' }, { status: 400 })
    const directory = ctx.get(formalContainerDirectoryService, false)
    const container = containerId && directory ? (await directory.listContainers()).find(c => c.id === containerId) : null
    if (containerId && directory && !container) return Response.json({ error: '容器不存在。' }, { status: 404 })
    const result = containerId
      ? await service.resolveForContainer(containerId, ids[0], ids[1], assetSource, container?.generation)
      : await service.resolve(ids[0], ids[1], assetSource, instanceId ?? 'default')
    if (!result) return Response.json({ error: '该模型版本没有植被快照。' }, { status: 404 })
    return Response.json(result, { headers: { 'cache-control': 'no-store' } })
  }))
}
