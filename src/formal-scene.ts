import type { FormalContainerModelRef } from './formal-scene-contract.js'
import { containerConfigRegistryService } from './container-config-contract.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { readHistoricalEnvironmentBindings } from './scene-environment-bindings.js'
import { sceneSlotContributorService, type SlotGeometry } from './slot-contributor-contract.js'
import { ensureSceneSlotContributorRegistry, resolveSceneSlotContributors } from './slot-contributor-registry.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { checkedSelection, noRules, type AssetDirectory } from './scene-space-bindings.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'
import type { FormalSceneStore } from './formal-scene-store.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import { environmentContainers, loadFormalCatalog, type FormalCatalog, type Slot } from './formal-scene-directory.js'
import { sceneAssetsService, type ContainerAssetSelection, type SceneAsset, type SceneAssetQuery, type SceneAssets } from './scene-assets-contract.js'
import { vegetationModelKey, vegetationService, type VegetationView } from './vegetation-contract.js'
import { vegetationRenderer } from './vegetation-renderer.js'

type Asset = Pick<SceneAsset, 'url' | 'bytes'>
type ResolvedContributors = Awaited<ReturnType<typeof resolveSceneSlotContributors>>
const containerBodyLimit = 64 * 1024
const defaultCamera = { position: [1.2, 0.85, 0.45], target: [0, 0, 0] } as const

/** 容器的资产查询：沿用原场景范围时取目录里的引用和槽位主题，否则只取改选的空间；微调规则叠加在其上。 */
function containerQuery(catalog: FormalCatalog, container: FormalCatalog['containers'][number], slotSubject: Slot['initial']['subject'],
  selection: ContainerAssetSelection | undefined, legacyTerrain: Set<number>) {
  const original = !selection || selection.usesOriginal
  const subject = original ? slotSubject : null
  const originalSources = container.definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds)
  const query: SceneAssetQuery = {
    spaceIds: original ? originalSources : selection.spaceIds,
    reportMissingSpaces: !original,
    ...(selection ? { rules: selection } : {}),
    requiredAncestorId: subject?.kind === 'segment' ? Number(subject.id) : undefined,
    legacyComponentId: subject?.kind === 'component' ? Number(subject.id) : undefined,
    legacyAssets: !original || subject ? [] : catalog.legacyAssets.filter(item =>
      // 历史资产按定位所用的最具体标签记录，模型另挂在容器引用的祖先标签下时由旧空间链带入。
      (originalSources.includes(item.tagId) || item.legacySpacePath?.some(id => originalSources.includes(id))) &&
      !legacyTerrain.has(item.modelId)),
  }
  return { subject, query }
}

function selectSlot(catalog: FormalCatalog, slot: Slot, selections: Record<string, ContainerAssetSelection>, legacyTerrain: Set<number>) {
  const container = catalog.containers.find(row => row.id === slot.initial.templateId)
  if (!container || container.enabled === false) return null
  const { subject, query } = containerQuery(catalog, container, slot.initial.subject, selections[container.id], legacyTerrain)
  return { slot, container, subject, query, legacyTerrain }
}

function assemble(catalog: FormalCatalog, selection: NonNullable<ReturnType<typeof selectSlot>>,
  resolved: Awaited<ReturnType<SceneAssets['resolve']>>[number],
  assets: Record<string, Asset>, contributors: ResolvedContributors, offlinePresets: Set<string>) {
  const { slot, container, subject, legacyTerrain } = selection
  const issues = resolved.issues.filter(row => row.modelId === undefined || !legacyTerrain.has(row.modelId))
  const geometries: SlotGeometry[] = resolved.assets.filter(row => !legacyTerrain.has(row.modelId)).map(({ url, bytes, ...geometry }) => {
    assets[geometry.assetKey] ??= { url, bytes }
    return geometry
  })
  const contributions = Object.fromEntries(contributors.flatMap(({ key, byContainer }) => {
    const value = Object.hasOwn(byContainer, container.id) && byContainer[container.id]
    if (!value) return []
    for (const [key, asset] of Object.entries(value.assets ?? {})) assets[key] = asset
    geometries.push(...value.geometries ?? [])
    issues.push(...value.issues ?? [])
    const json = JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)
    const fingerprint = createHash('sha256').update(json).digest('hex')
    return [[key, { fingerprint, data: value.data, ...(value.modelExtension ? { modelExtension: true } : {}), extensionModuleUrl: value.extensionModuleUrl }]]
  }))
  const extraBaseline = Object.assign({}, ...contributors.map(row => row.byContainer[container.id]?.baseline))
  if (!geometries.length) issues.push({ message: '当前容器未绑定工程主体且地形未启用。' })
  if (offlinePresets.has(container.id)) issues.push({ message: '环境预设插件未启用。' })
  // 旧版视口仍使用这三个顶层地形字段。
  const terrain = contributions.terrain
  const cameras = catalog.cameraRules.find(rule => rule.enabled && rule.owner.templateId === container.id)?.params.presets ?? []
  const modelName = container.name.replace('|', '与')
  return {
    id: randomUUID(), name: slot.name, rect: slot.rect, geometries, issues, subject, cameras,
    vegetationInputs: {} as Record<string, VegetationView>,
    contributions, terrain: asRecord(terrain?.data).bend ?? null, terrainModuleUrl: terrain?.extensionModuleUrl,
    autoFrame: !terrain?.data || !cameras.length,
    baseline: {
      ...extraBaseline,
      container: { id: container.id, generation: container.generation, name: modelName, revision: container.revision }, slot: { id: slot.id, containerId: container.id },
      model: { id: container.id, name: modelName, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      camera: cameras.find(preset => preset.name === '总览') ?? cameras[0] ?? defaultCamera,
    },
  }
}

// 旧文件中的无代号覆盖只适用于迁移时已经存在的容器。新写入显式绑定到一代容器。
export async function liveEnvironmentBindings(catalog: FormalCatalog, file?: string, defaultCatalogFile?: string) {
  const active = environmentContainers(catalog)
  if (defaultCatalogFile) {
    const defaults = new Map(environmentContainers(await loadFormalCatalog(defaultCatalogFile)).map(c => [c.id, c.presetId]))
    for (const [i, row] of active.entries())
      if (catalog.containers[i].legacyEnvironment && defaults.has(row.id)) row.presetId = defaults.get(row.id)!
  }

  return {
    async read(forMigration = false) {
      const saved = await readHistoricalEnvironmentBindings(file)
      const overrides = Object.fromEntries(catalog.containers.flatMap(c => {
        if (!Object.hasOwn(saved.overrides, c.id)) return []
        const matches = Object.hasOwn(saved.generations, c.id) ? saved.generations[c.id] === c.generation : c.legacyEnvironment
        return matches ? [[c.id, saved.overrides[c.id]]] : []
      })) as Record<string, string | null>
      const containers = active.map((c, i) => ({ ...c, presetId: Object.hasOwn(overrides, c.id) ? overrides[c.id] : c.presetId,
        ...(forMigration && { generation: catalog.containers[i].generation, legacyEnvironment: catalog.containers[i].legacyEnvironment }),
        ...(forMigration && saved.generations[c.id] && Object.hasOwn(saved.overrides, c.id) && {
          historicalOverride: { generation: saved.generations[c.id], presetId: saved.overrides[c.id] },
        }),
      }))
      return { revision: saved.revision, editable: Boolean(file), overrides, containers }
    },
    async save(id: string, preset: string | null, expected: unknown, generation: string) {
      if (!file) throw new HttpDomainError(503, '正式场景的环境绑定为只读。')
      await serializeFileWrite(file, async () => {
        const saved = await readHistoricalEnvironmentBindings(file)
        if (saved.revision !== expected) throw new HttpDomainError(409, '容器绑定已更新，请刷新后重试。')
        await replaceSceneJson(file, { revision: saved.revision + 1, overrides: { ...saved.overrides, [id]: preset },
          generations: { ...saved.generations, [id]: generation } })
      })
    },
  }
}

export function transferEnvironmentBindings(store: FormalSceneStore, environment: SceneEnvironmentService, bindingsFile?: string) {
  return store.claimEnvironment(() => environment.importFormalBindings(async (preferredFile, defaultCatalogFile) =>
    (await liveEnvironmentBindings((await store.snapshot()).catalog, preferredFile ?? bindingsFile, defaultCatalogFile)).read(true)),
  () => environment.formalImportComplete())
}

export function registerFormalScene(ctx: Context, store: FormalSceneStore, bindingFile?: string) {
  ensureSceneSlotContributorRegistry(ctx)
  const sceneAssets = () => {
    const service = ctx.get(sceneAssetsService)
    if (!service) throw new HttpDomainError(503, '当前实例未启用资产与空间插件。')
    return service
  }
  // 外部旧目录可能同时从 legacyAssets 和空间摆放引用同一地形模型。
  const terrainIds = (catalog: FormalCatalog) => new Set(catalog.containers.flatMap(row => (row.definition.assetRefs.meshRefs ?? [])
    .filter(ref => !ref.role || ref.role === 'terrain').map(ref => ref.modelId)))
  async function environmentOf(catalog: FormalCatalog) {
    const provider = ctx.get(environmentService, false)
    if (!provider) {
      if (await store.legacyEnvironmentWritable()) return liveEnvironmentBindings(catalog, bindingFile)
      return { read: async () => ({ revision: 1, editable: false, overrides: {}, containers: environmentContainers(catalog).map(c => ({ ...c, presetId: null })) }) }
    }
    return {
      async read() {
        const snapshot = await provider.readFormalSnapshot()
        const byId = new Map(snapshot.bindings.map(row => [row.id, row]))
        const containers = environmentContainers(catalog).map((row, index) => {
          const binding = byId.get(row.id)
          return { ...row, presetId: binding?.enabled && binding.generation === catalog.containers[index].generation ? binding.presetId : null }
        })
        return { revision: snapshot.revision, editable: true, containers, overrides: Object.fromEntries(containers.map(c => [c.id, c.presetId])) }
      },
    }
  }
  const bindings = {
    read: async () => (await environmentOf((await store.snapshot()).catalog)).read(),
    save: async (id: string, preset: string | null, expected: unknown) => {
      const provider = ctx.get(environmentService, false)
      if (provider) return provider.saveFormalBinding(id, preset, expected)
      const source = await liveEnvironmentBindings((await store.snapshot()).catalog, bindingFile)
      return store.withLegacyEnvironment(id, generation => source.save(id, preset, expected, generation))
    },
  }
  const firstSlot = (catalog: FormalCatalog, containerId: string) =>
    catalog.layouts.flatMap(layout => layout.config.slots).find(slot => slot.initial.templateId === containerId)
  const assetDirectory = async (): Promise<AssetDirectory> => {
    const service = sceneAssets()
    const [directory, models, placements] = await Promise.all([service.listSpaces(),
      service.listModelDirectory?.() ?? { models: [] }, service.listPlacements?.() ?? []])
    return { spaces: new Set(directory.map(row => row.id)), models: new Set(models.models.map(row => row.id)),
      placements: new Set(placements.map(row => row.id)) }
  }
  const respond = (run: (req: IncomingMessage) => Promise<unknown>) => async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      res.end(JSON.stringify(await run(req)))
    } catch (error) {
      res.statusCode = error instanceof HttpDomainError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof HttpDomainError ? error.message : '读取或保存空间绑定失败。' }))
    }
  }
  function requireWriteMethod(method?: string) {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method ?? '')) throw new HttpDomainError(405, '不支持此操作。')
  }
  // 先建立订阅，再请求首份布局，避免模型清单读取期间漏掉广播。
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene/contributors', async () => {
    const contributors = ctx.get(sceneSlotContributorService, false)?.list()
      .map(({ key, reloadMode, broadcastChannel }) => ({ key, reloadMode, broadcastChannel })) ?? []
    return Response.json({ contributors }, { headers: { 'cache-control': 'no-store' } })
  }))
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene/container-slots', async request => {
    const headers = { 'cache-control': 'no-store' }
    if (request.method !== 'GET') return Response.json({ error: '仅支持读取插槽。' }, { status: 405, headers })
    const entries = ctx.get(containerConfigRegistryService, false)?.list() ?? []
    const slots = [...entries].sort((a, b) => a.order - b.order).map(entry => ({
      id: entry.id, pluginId: entry.id, title: entry.title, order: entry.order, panelModuleUrl: entry.panelModuleUrl,
      ...('emptyHint' in entry && typeof entry.emptyHint === 'string' ? { emptyHint: entry.emptyHint } : {}),
    }))
    return Response.json({ slots }, { headers })
  }))
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/formal-scene/containers', respond(async req => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const suffix = url.pathname.slice('/twin/api/formal-scene/containers'.length)
    if (suffix) {
      if (!/^\/[^/]+$/.test(suffix) || req.method !== 'DELETE') throw new HttpDomainError(404, '找不到容器操作。')
      let id: string
      try { id = decodeURIComponent(suffix.slice(1)) } catch { throw new HttpDomainError(400, '容器标识编码无效。') }
      return store.deleteContainer(id, await readInput(req, containerBodyLimit))
    }
    const id = url.searchParams.get('id')
    if (req.method !== 'GET') {
      requireWriteMethod(req.method)
      const input = await readInput(req, containerBodyLimit)
      if (req.method === 'POST' && 'spaceIds' in input) {
        const allowed = ['id', 'layout', 'expectRevision', 'spaceIds', ...Object.keys(noRules)]
        if (Object.keys(input).some(key => !allowed.includes(key))) throw new HttpDomainError(400, '请分别提交空间绑定与容器配置。')
        return store.saveSelection(String(input.id), input.expectRevision, checkedSelection(input, await assetDirectory()))
      }
      if (req.method === 'POST' && Object.keys(input).some(key =>
        !['id', 'name', 'templateKind', 'enabled', 'cameras', 'assetSelection'].includes(key))) {
        throw new HttpDomainError(400, '新建容器的空间选择须放入 assetSelection。')
      }
      const key = id ?? String(input.id ?? '')
      if (req.method === 'DELETE') return store.deleteContainer(key, input)
      const draft = asRecord(input.assetSelection)
      const selection = input.assetSelection === undefined ? undefined :
        checkedSelection({ ...draft, spaceIds: draft.usesOriginal === true ? null : draft.spaceIds }, await assetDirectory())
      return store.saveContainer(req.method === 'POST' ? null : key, input, selection)
    }
    if (id !== null) return store.getContainer(id)
    const spaceSettings = await store.snapshot()
    const { catalog } = spaceSettings
    const service = sceneAssets()
    const [directory, environment, modelDirectory, placements] = await Promise.all([service.listSpaces(),
      environmentOf(catalog).then(source => source.read()), service.listModelDirectory?.() ?? { models: [] }, service.listPlacements?.() ?? []])
    const availableIds = new Set(directory.map(space => space.id))
    const containers = environment.containers.map(row => {
      const definition = catalog.containers.find(container => container.id === row.id)!.definition
      const subject = firstSlot(catalog, row.id)?.initial.subject
      const sourceSpaceIds = definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds).filter(id => availableIds.has(id))
      const defaultSpaceIds = subject?.kind === 'segment' ? [Number(subject.id)].filter(id => availableIds.has(id)) : sourceSpaceIds
      const selection = spaceSettings.byContainer[row.id]
      const usesOriginal = !selection || selection.usesOriginal
      return { ...spaceSettings.containers.find(c => c.id === row.id), ...row, ...noRules, ...selection, sourceSpaceIds, defaultSpaceIds, usesOriginal,
        spaceIds: usesOriginal ? defaultSpaceIds : selection!.spaceIds }
    })
    return { revision: spaceSettings.revision, editable: true, containers, spaces: directory,
      models: modelDirectory.models, placements }
  }), 'prefix'))
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/formal-scene/layouts', respond(async req => {
    const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('id')
    if (req.method === 'GET') return id === null ? { layouts: await store.listLayouts() } : store.getLayout(id)
    requireWriteMethod(req.method)
    const input = await readInput(req, 64 * 1024)
    const key = id ?? String(input.id ?? '')
    if (req.method === 'DELETE') return store.deleteLayout(key, input.expectRevision)
    if (req.method === 'POST') return store.saveLayout(null, input)
    return store.saveLayout(key, input)
  })))
  // 预览与正式大屏共用同一段查询和解析，清单里的摆放与 slots[].geometries 逐项对应；地形由地形插件另行提供，不在清单内。
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/formal-scene/containers/preview', respond(async req => {
    if (req.method !== 'POST') throw new HttpDomainError(405, '此接口只支持预览空间绑定。')
    const input = await readInput(req, containerBodyLimit)
    const { catalog } = await store.snapshot()
    const legacyTerrain = terrainIds(catalog)
    const container = catalog.containers.find(row => row.id === input.id)
    if (!container) throw new HttpDomainError(404, '找不到正式场景容器。')
    const selection = checkedSelection(input, await assetDirectory())
    const addressed = input.layout !== undefined || input.slot !== undefined
    const slot = addressed ? catalog.layouts
      .filter(layout => input.layout === undefined || layout.id === input.layout)
      .flatMap(layout => layout.config.slots)
      .find(slot => slot.initial.templateId === container.id && (input.slot === undefined || slot.id === input.slot)) :
      firstSlot(catalog, container.id)
    if (addressed && !slot) throw new HttpDomainError(404, '指定布局或槽位中找不到该容器。')
    const { query } = containerQuery(catalog, container, slot?.initial.subject ?? null, selection, legacyTerrain)
    const [resolved] = await sceneAssets().resolve([query])
    const vegetation = ctx.get(vegetationService)
    const bound = new Set<string>()
    const mismatched = new Set<string>()
    for (const { modelId, versionId, assetKey } of resolved.assets) {
      const key = modelId + '/' + versionId
      if (legacyTerrain.has(modelId) || bound.has(key) || mismatched.has(key) ||
          !vegetation || !(await (vegetation.hasBindingsForContainer
            ? vegetation.hasBindingsForContainer(container.id, modelId, versionId, 'assets', container.generation)
            : vegetation.hasBindings(modelId, versionId, 'assets')))) continue
      // 与大屏一致：绑定引用的版本摘要对不上时只给诊断，不标成已绑定。
      if ((await (vegetation.resolveForContainer
        ? vegetation.resolveForContainer(container.id, modelId, versionId, 'assets', container.generation)
        : vegetation.resolve(modelId, versionId, 'assets')))?.sha256 === assetKey) bound.add(key)
      else {
        mismatched.add(key)
        resolved.issues.push({ modelId, message: '植被绑定引用的模型摘要与当前资产不一致。' })
      }
    }
    const models = (resolved.models ?? []).filter(row => !legacyTerrain.has(row.modelId))
    for (const row of models) if (bound.has(row.modelId + '/' + row.versionId)) row.vegetationBound = true
    return { models, issues: resolved.issues.filter(row => row.modelId === undefined || !legacyTerrain.has(row.modelId)) }
  })))
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene', async request => {
    try {
      const id = new URL(request.url).searchParams.get('layout')
      const spaceSettings = await store.snapshot()
      const { catalog } = spaceSettings
      const legacyTerrain = terrainIds(catalog)
      const layout = catalog.layouts.find(entry => entry.id === id)
      if (!layout) throw new HttpDomainError(404, '找不到原场景布局。')
      const assets: Record<string, Asset> = Object.create(null)
      const selected = layout.config.slots.map(slot => selectSlot(catalog, slot, spaceSettings.byContainer, legacyTerrain))
      const selection = selected.filter(row => row !== null)
      const containers = new Map(selection.map(({ container: { id, generation, definition } }) =>
        [id, { id, generation: generation ?? '', templateKind: definition.templateKind }]))
      const resolving = selection.length ? sceneAssets().resolve(selection.map(row => row.query)) : Promise.resolve([])
      // Model extensions and the slot assembler must see the same asset revision.
      const placementIds = async (id: string) => {
        const rows = await resolving
        return new Set(selection.flatMap(({ container }, index) => container.id === id
          ? rows[index].assets.flatMap(asset => asset.placementId && !legacyTerrain.has(asset.modelId) ? [asset.placementId] : []) : []))
      }
      const [resolved, contributions] = await Promise.all([resolving,
        resolveSceneSlotContributors(ctx.get(sceneSlotContributorService, false), [...containers.keys()], { containers, placementIds, layoutId: layout.id }),
      ])
      const contributors = contributions.map(({ byContainer, ...metadata }) => metadata)
      const states = new Map(contributors.map(row => [row.key, row.layoutState]))
      const offlinePresets = new Set<string>()
      if (!states.has('environment') && await store.legacyEnvironmentWritable()) {
        const historical = await (await liveEnvironmentBindings(catalog, bindingFile)).read()
        for (const row of historical.containers) if (row.presetId) offlinePresets.add(row.id)
      }
      const slots = selection.map((row, index) => assemble(catalog, row, resolved[index], assets, contributions, offlinePresets))
      const terrainState = states.get('terrain') ?? { online: false, containers: {} }
      const imageAdjustments = states.get('image-adjustments')
      const viewportInteraction = states.get('viewport-interaction')
      const vegetation = ctx.get(vegetationService)
      const vegetationInputs: Record<string, VegetationView> = {}
      const surfacePresets = new Map<string, { id: string; name: string; type: string; config: unknown }>()
      if (vegetation) {
        for (const slot of slots) {
          const inputs = new Map<string, VegetationView | null>()
          const enabled = new Set<string>()
          const container = slot.baseline.container
          const mismatches = new Set<string>()
          for (const geometry of slot.geometries) {
            const { modelId, versionId, assetSource = 'assets' } = geometry
            if (assetSource !== 'assets' && assetSource !== 'terrain') continue
            const key = vegetationModelKey({ modelId, versionId, assetSource })
            if (!inputs.has(key)) {
              let value: VegetationView | null = null
              if (vegetation.resolveForContainer) {
                const resolved = await vegetation.resolveForContainer(container.id, modelId, versionId, assetSource, container.generation)
                if (resolved?.meshes.some(mesh => mesh.presetId)) value = resolved
              } else if (await vegetation.hasBindings(modelId, versionId, assetSource)) {
                value = await vegetation.resolve(modelId, versionId, assetSource)
              }
              inputs.set(key, value)
              if (value?.presets.some(preset => preset.config.enabled && value.meshes.some(mesh => mesh.presetId === preset.id))) enabled.add(key)
            }
            const input = inputs.get(key)
            if (!input) continue
            if (input.sha256 === geometry.assetKey) {
              slot.vegetationInputs[key] = input
              vegetationInputs[key] ??= input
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
      let activeIndex = 0
      const boardSlots = layout.config.slots.map((slot, i) => selected[i] ? slots[activeIndex++] : {
        id: randomUUID(), name: slot.name, rect: slot.rect, placeholder: '槽位引用的容器已停用或不存在。',
        contributions: {}, cameras: [], geometries: [], issues: [], baseline: { slot: { id: slot.id }, container: { id: slot.initial.templateId } },
      })
      return Response.json({ id, name: layout.name, revision: layout.revision, gridTemplate: layout.gridTemplate, assets, slots: boardSlots, contributors, terrainState, vegetationInputs, imageAdjustments, viewportInteraction,
        surfacePresets: [...surfacePresets.values()],
        vegetationRenderer: vegetationRenderer(ctx) },
        { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof HttpDomainError ? error.message : '无法装配原场景，请检查模型库。' },
        { status: error instanceof HttpDomainError ? error.status : 500, headers: { 'cache-control': 'no-store' } })
    }
  }))
  async function containerAssets(containerId: string) {
    const { catalog, byContainer } = await store.snapshot()
    const container = catalog.containers.find(c => c.id === containerId)
    if (!container) return null
    const legacy = terrainIds(catalog)
    const subjects = catalog.layouts.flatMap(l => l.config.slots)
      .filter(slot => slot.initial.templateId === containerId).map(slot => slot.initial.subject)
    const queries = (subjects.length ? subjects : [null]).map(subject =>
      containerQuery(catalog, container, subject, byContainer[containerId], legacy).query)
    return { container, legacy, resolved: await sceneAssets().resolve(queries) }
  }
  async function resolvePlacementIds(id: string) {
    const result = await containerAssets(id)
    if (!result) return null
    return [...new Set(result.resolved.flatMap(row => row.assets.flatMap(asset =>
      !result.legacy.has(asset.modelId) && asset.placementId ? [asset.placementId] : [])))]
  }
  async function resolveContainerModels(containerId: string) {
    const result = await containerAssets(containerId)
    if (!result) return null
    const { container, legacy, resolved } = result
    const terrain = ctx.get(sceneSlotContributorService, false)?.list().find(row => row.key === 'terrain')
    const context = { containers: new Map([[containerId, { id: containerId, generation: container.generation ?? '',
      templateKind: container.definition.templateKind }]]) }
    const contribution = await terrain?.resolveForLayout([containerId], context)
    const models = new Map<string, FormalContainerModelRef>()
    function add(assetSource: FormalContainerModelRef['assetSource'], { modelId, versionId, assetKey }: SlotGeometry) {
      const ref = { assetSource, modelId, versionId, sha256: assetKey }
      models.set(vegetationModelKey(ref), ref)
    }
    for (const row of resolved) for (const asset of row.assets) if (!legacy.has(asset.modelId)) add('assets', asset)
    for (const geometry of contribution?.byContainer[containerId]?.geometries ?? []) add('terrain', geometry)
    return { containerId, generation: container.generation, models: [...models.values()] }
  }
  async function readMembers(scope: { layoutId?: string; containerId?: string }) {
    const { catalog, byContainer } = await store.snapshot(), legacy = terrainIds(catalog)
    const layout = catalog.layouts.find(l => l.id === scope.layoutId)
    const container = catalog.containers.find(c => c.id === scope.containerId)
    if (!(layout || container)) return null
    const slots = (layout ? [layout] : catalog.layouts).flatMap(l => l.config.slots).filter(slot =>
      !container || slot.initial.templateId === container.id)
    const selected = slots.flatMap(slot => {
      const row = selectSlot(catalog, slot, byContainer, legacy)
      return row ? [{ slot, row }] : []
    })
    const rows = await sceneAssets().resolve(selected.map(s => s.row.query))
    const members = selected.flatMap(({ slot, row }, i) => rows[i].assets.flatMap(asset =>
      asset.placementId && !legacy.has(asset.modelId) ? [{ slotId: slot.id, containerId: row.container.id,
        generation: row.container.generation ?? '', placementId: asset.placementId, modelId: asset.modelId,
        versionId: asset.versionId, sha256: asset.assetKey }] : []))
    return { generation: layout ? String(layout.revision) : container!.generation ?? '',
      memberRevision: createHash('sha256').update(JSON.stringify(members)).digest('hex'), members }
  }
  return { bindings, resolveContainerModels, resolvePlacementIds, readMembers }
}
