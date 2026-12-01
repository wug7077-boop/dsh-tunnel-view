import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { imageAdjustmentsService } from './image-adjustments-contract.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { sceneSpaceBindings } from './scene-space-bindings.js'
import { formalEnvironmentBindings } from './scene-environment-bindings.js'
import { HttpDomainError } from './domain-error.js'
import { environmentContainers, type FormalCatalog, type Slot } from './formal-scene-directory.js'
import { sceneAssetsService, type SceneAsset, type SceneAssetQuery, type SceneAssets } from './scene-assets-contract.js'
import { vegetationModelKey, vegetationService, type VegetationAssetSource, type VegetationView } from './vegetation-contract.js'
import { vegetationRenderer } from './vegetation-renderer.js'
import { viewportInteractionService } from './viewport-interaction-contract.js'
import { terrainService, type ResolvedContainerTerrain } from './terrain-contract.js'

type Asset = Pick<SceneAsset, 'url' | 'bytes'>
type Geometry = Omit<SceneAsset, keyof Asset | 'tagId'> & {
  tagId?: number; assetSource?: VegetationAssetSource; meshPattern?: string
}
const defaultCamera = { position: [1.2, 0.85, 0.45], target: [0, 0, 0] } as const

function selectSlot(catalog: FormalCatalog, slot: Slot, spaceOverrides: Record<string, number[]>, legacyTerrain: Set<number>) {
  const container = catalog.containers.find(row => row.id === slot.initial.templateId)
  if (!container) throw new HttpDomainError(503, '布局引用的原场景容器不存在。')
  const selectedSpaces = spaceOverrides[container.id]
  const subject = selectedSpaces ? null : slot.initial.subject
  const originalSources = container.definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds)
  const query: SceneAssetQuery = {
    spaceIds: selectedSpaces ?? originalSources,
    reportMissingSpaces: Boolean(selectedSpaces),
    requiredAncestorId: subject?.kind === 'segment' ? Number(subject.id) : undefined,
    legacyComponentId: subject?.kind === 'component' ? Number(subject.id) : undefined,
    legacyAssets: selectedSpaces || slot.initial.subject ? [] : catalog.legacyAssets.filter(item =>
      originalSources.includes(item.tagId) && !legacyTerrain.has(item.modelId)),
  }
  return { slot, container, subject, query, legacyTerrain }
}

async function assemble(catalog: FormalCatalog, selection: ReturnType<typeof selectSlot>,
  resolved: Awaited<ReturnType<SceneAssets['resolve']>>[number],
  assets: Record<string, Asset>, provider: SceneEnvironmentService | undefined, environmentBindings: Map<string, string | null>,
  terrain: ResolvedContainerTerrain | null) {
  const { slot, container, subject, legacyTerrain } = selection
  const { definition } = container
  const issues = resolved.issues.filter(row => row.modelId === undefined || !legacyTerrain.has(row.modelId))
  const geometries: Geometry[] = resolved.assets.filter(row => !legacyTerrain.has(row.modelId)).map(({ url, bytes, ...geometry }) => {
    assets[geometry.assetKey] ??= { url, bytes }
    return geometry
  })
  if (terrain) {
    const { terrainModelId, terrainVersionId, url, bytes, ...asset } = terrain.asset
    assets[asset.assetKey] = { url, bytes }
    geometries.push({ ...asset, assetSource: 'terrain', modelId: terrainModelId, versionId: terrainVersionId })
  }
  if (!geometries.length) issues.push({ message: '当前容器未绑定工程主体且地形未启用。' })
  const zone = definition.templateKind === 'full-line' || definition.templateKind === 'single' ? 'overview' : 'detail'
  const boundPreset = environmentBindings.get(container.id)
  let selected
  if (provider && boundPreset) {
    try { selected = await provider.resolve(boundPreset, undefined, zone) }
    catch (error) {
      issues.push({ message: error instanceof HttpDomainError ? error.message : '无法应用绑定的环境预设。' })
    }
  } else if (boundPreset) issues.push({ message: '环境预设插件未启用。' })
  const cameras = catalog.cameraRules.find(rule => rule.enabled && rule.owner.templateId === container.id)?.params.presets ?? []
  const modelName = container.name.replace('|', '与')
  return {
    id: randomUUID(), name: slot.name, rect: slot.rect, geometries, issues, subject, cameras,
    terrain: terrain?.bend ?? null, terrainModuleUrl: terrain?.extensionModuleUrl,
    autoFrame: !terrain || !cameras.length,
    baseline: {
      container: { id: container.id, name: modelName, revision: container.revision }, slot: { id: slot.id, containerId: container.id },
      model: { id: container.id, name: modelName, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      camera: cameras.find(preset => preset.name === '总览') ?? cameras[0] ?? defaultCamera,
      ...selected, environmentPreset: selected?.identity, environmentView: selected?.view,
    },
  }
}

export function registerFormalScene(ctx: Context, catalog: FormalCatalog, bindingFile?: string, spaceFile?: string) {
  const sceneAssets = () => {
    const service = ctx.get(sceneAssetsService)
    if (!service) throw new HttpDomainError(503, '当前实例未启用资产与空间插件。')
    return service
  }
  // 外部旧目录可能同时从 legacyAssets 和空间摆放引用同一地形模型。
  const legacyTerrain = new Set(catalog.containers.flatMap(row => (row.definition.assetRefs.meshRefs ?? [])
    .filter(ref => !ref.role || ref.role === 'terrain').map(ref => ref.modelId)))
  const containers = environmentContainers(catalog)
  const bindings = formalEnvironmentBindings(containers, bindingFile)
  const spaces = sceneSpaceBindings(containers.map(row => row.id), spaceFile)
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/formal-scene/containers', async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      if (req.method === 'POST') {
        const input = await readInput(req, 16 * 1024)
        const saved = await spaces.save(input.id, input.spaceIds, input.expectRevision, async () =>
          new Set((await sceneAssets().listSpaces()).map(space => space.id)))
        res.end(JSON.stringify({ revision: saved.revision }))
        return
      }
      if (req.method !== 'GET') throw new HttpDomainError(405, '此接口只支持读取或保存空间绑定。')
      const [directory, environment, spaceSettings] = await Promise.all([sceneAssets().listSpaces(), bindings.read(), spaces.read()])
      const availableIds = new Set(directory.map(space => space.id))
      const containers = environment.containers.map(row => {
        const definition = catalog.containers.find(container => container.id === row.id)!.definition
        const subject = catalog.layouts.flatMap(layout => layout.config.slots)
          .find(slot => slot.initial.templateId === row.id)?.initial.subject
        const defaultIds = subject?.kind === 'segment' ? [Number(subject.id)] :
          definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds)
        const defaultSpaceIds = defaultIds.filter(id => availableIds.has(id))
        return { ...row, defaultSpaceIds, spaceIds: spaceSettings.byContainer[row.id] ?? defaultSpaceIds,
          usesOriginal: !Object.hasOwn(spaceSettings.byContainer, row.id) }
      })
      res.end(JSON.stringify({ revision: spaceSettings.revision, editable: spaces.editable, containers,
        spaces: directory }))
    } catch (error) {
      res.statusCode = error instanceof HttpDomainError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof HttpDomainError ? error.message : '读取或保存空间绑定失败。' }))
    }
  }))
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene', async request => {
    try {
      const id = new URL(request.url).searchParams.get('layout')
      const layout = catalog.layouts.find(entry => entry.id === id)
      if (!layout) throw new HttpDomainError(404, '找不到原场景布局。')
      const imageProvider = ctx.get(imageAdjustmentsService)
      const interactionProvider = ctx.get(viewportInteractionService)
      const [environment, spaceSettings, imageAdjustments, interaction] = await Promise.all([
        bindings.read(), spaces.read(), imageProvider?.read().catch(() => null),
        interactionProvider?.read().catch(() => undefined),
      ])
      const viewportInteraction = interaction && {
        revision: interaction.revision, config: interaction.config, moduleUrl: interaction.extensionModuleUrl,
      }
      const byId = new Map(environment.containers.map(row => [row.id, row.presetId]))
      const assets: Record<string, Asset> = {}
      const provider = ctx.get(environmentService)
      const selection = layout.config.slots.map(slot => selectSlot(catalog, slot, spaceSettings.byContainer, legacyTerrain))
      const terrainProvider = ctx.get(terrainService)
      const [resolved, terrainRows] = await Promise.all([
        sceneAssets().resolve(selection.map(row => row.query)),
        Promise.all(selection.map(row => terrainProvider?.resolveForContainer(row.container.id) ?? null)),
      ])
      const terrainState = { online: Boolean(terrainProvider), containers: Object.fromEntries(
        terrainRows.filter(row => row !== null).map(row => [row.containerId, { revision: row.revision,
          versionId: row.asset.terrainVersionId, assetKey: row.asset.assetKey, bend: row.bend }])) }
      const slots = await Promise.all(selection.map((row, index) =>
        assemble(catalog, row, resolved[index], assets, provider, byId, terrainRows[index])))
      if (imageAdjustments === null) {
        for (const slot of slots) slot.issues.push({ message: '暂时无法读取图像调整，大屏将重试。' })
      }
      const vegetation = ctx.get(vegetationService)
      const vegetationInputs: Record<string, VegetationView> = {}
      const surfacePresets = new Map<string, { id: string; name: string; type: string; config: unknown }>()
      if (vegetation) {
        const inputs = new Map<string, VegetationView | null>()
        const enabled = new Set<string>()
        for (const slot of slots) {
          const mismatches = new Set<string>()
          for (const geometry of slot.geometries) {
            const { modelId, versionId, assetSource = 'assets' } = geometry
            if (!vegetation.hasBindings(modelId, versionId, assetSource)) continue
            const key = vegetationModelKey(geometry)
            if (!inputs.has(key)) {
              const value = vegetation.resolve(modelId, versionId, assetSource)
              inputs.set(key, value)
              if (value?.presets.some(preset => preset.config.enabled && value.meshes.some(mesh => mesh.presetId === preset.id))) enabled.add(key)
            }
            const input = inputs.get(key)
            if (!input) continue
            if (input.sha256 === geometry.assetKey) {
              vegetationInputs[key] = input
              const surfaces = (input as VegetationView & {
                surfacePresets?: { id: string; name: string; type: string; config: unknown }[]
              }).surfacePresets
              for (const preset of surfaces ?? []) surfacePresets.set(preset.id, preset)
              geometry.vegetationBound = true
              geometry.vegetationEnabled = enabled.has(key)
            } else if (!mismatches.has(key)) {
              slot.issues.push({ modelId: geometry.modelId, message: '植被绑定引用的模型摘要与当前资产不一致。' })
              mismatches.add(key)
            }
          }
        }
      }
      return Response.json({ id, name: layout.name, revision: layout.revision, assets, slots, terrainState, vegetationInputs, imageAdjustments, viewportInteraction,
        surfacePresets: [...surfacePresets.values()],
        vegetationRenderer: vegetationRenderer(ctx) },
        { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof HttpDomainError ? error.message : '无法装配原场景，请检查模型库。' },
        { status: error instanceof HttpDomainError ? error.status : 500 })
    }
  }))
  return bindings
}
