import type { IncomingMessage, ServerResponse } from 'node:http'
import { formalContainerDirectoryService, type FormalContainerDirectoryService } from './formal-scene-contract.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { PublishedSceneModel } from './scene-assets-contract.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { terrainService } from './terrain-contract.js'
import { HttpDomainError, asRecord } from './domain-error.js'
import { isVegetationAssetSource, vegetationModelKey, type VegetationAssetSource,
  type VegetationCatalog, type VegetationMesh, type VegetationPreset } from './vegetation-contract.js'
import { vegetationRenderer } from './vegetation-renderer.js'
import { openVegetationStore, referencedSurfaces, type CatalogModel } from './vegetation-store.js'
import { allowOrigin, readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

const adminPath = '/twin/api/vegetation/admin'
type Store = Awaited<ReturnType<typeof openVegetationStore>>
type Mesh = VegetationMesh & { assetMeshId?: number }
type Model = CatalogModel & { glbUrl: string | null; meshes: Mesh[] }
type PublishedModel = PublishedSceneModel & { assetSource: VegetationAssetSource }
const slotKey = (row: Pick<Mesh, 'gltfNodeIndex' | 'gltfMeshIndex' | 'primitiveIndex'>) =>
  [row.gltfNodeIndex, row.gltfMeshIndex, row.primitiveIndex].join('/')

function adminModels(catalog: VegetationCatalog, published: PublishedModel[]): Model[] {
  const all = new Map<string, Model>(catalog.models.map((row) =>
    [vegetationModelKey(row), { ...row, assetSource: row.assetSource ?? 'assets', glbUrl: null }]))
  for (const live of published) {
    const key = vegetationModelKey(live),
      stored = all.get(key)
    if (stored && stored.sha256 !== live.sha256) continue
    const meshes = new Map<string, Mesh>(stored?.meshes.map((m) => [slotKey(m), m]))
    let nextId = (stored?.meshes ?? []).reduce((max, m) => Math.max(max, m.meshNodeId), 0) + 1
    for (const p of live.meshes) {
      const old = meshes.get(slotKey(p))
      meshes.set(
        slotKey(p),
        old
          ? { ...old, assetMeshId: p.assetMeshId }
          : { ...p, meshNodeId: nextId++, presetId: null, materialPresetId: null, bindingSource: 'default' }
      )
    }
    all.set(key, { ...stored, ...live, meshes: [...meshes.values()] })
  }
  return [...all.values()]
}

function bad(message: string): never {
  throw new HttpDomainError(400, message)
}
function changed(message: string): never {
  throw new HttpDomainError(409, message)
}
function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function editValues(input: Record<string, unknown>) {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 180)
    bad('预设名称须为 1 至 180 个字符。')
  const config = asRecord(input.config),
    trees = asRecord(config.trees),
    placement = asRecord(trees.placement)
  if (
    typeof config.enabled !== 'boolean' ||
    typeof trees.enabled !== 'boolean' ||
    typeof trees.species !== 'string' ||
    !trees.species.trim() ||
    !Number.isSafeInteger(trees.seed) ||
    !number(placement.minDist) ||
    placement.minDist <= 0 ||
    !number(placement.maxDist) ||
    placement.maxDist < placement.minDist
  )
    bad('请核对树木、种子和最小/最大间距。')
  const rings = trees.rings === undefined ? undefined : asRecord(trees.rings)
  const card = trees.farCard === undefined ? undefined : asRecord(trees.farCard)
  if (
    rings &&
    (!number(rings.farRadius) ||
      rings.farRadius < 0 ||
      (card?.lodMetric !== 'screen' &&
        (!number(rings.nearRadius) ||
          !number(rings.middleRadius) ||
          rings.nearRadius <= 0 ||
          rings.middleRadius < rings.nearRadius)))
  )
    bad('请核对近、中、远景范围。')
  if (card?.farFade) {
    const fade = asRecord(card.farFade)
    if (fade.enabled === true && fade.autoDistance !== true) {
      const dist = asRecord(fade.distance)
      if (
        !number(dist.start) ||
        dist.start < 0 ||
        !number(dist.end) ||
        dist.end <= dist.start ||
        !number(fade.grain) ||
        !Number.isInteger(fade.grain) ||
        fade.grain < 8 ||
        fade.grain > 500
      )
        bad('请核对远环淡出区间与颗粒大小。')
    }
  }
  return { name: input.name.trim(), config: config as VegetationPreset['config'] }
}

function savedPreset(catalog: VegetationCatalog, id: unknown) {
  const preset = catalog.presets.find((row) => row.id === id)
  if (!preset) throw new HttpDomainError(404, '植被预设不存在。')
  return preset
}

/** 导入只做安全增量：先逐条复用编辑校验（任一非法整批拒绝），重名追加「（导入）」后缀，仍重名跳过，绝不覆写已有预设。 */
function importPresets(catalog: VegetationCatalog, input: Record<string, unknown>) {
  if (input.kind !== 'dsh.vegetation-config-export' || input.version !== 1 || !Array.isArray(input.vegetationPresets) || !input.vegetationPresets.length)
    bad('需要「导出已保存配置」生成的、含预设清单的 JSON 文件。')
  const entries = input.vegetationPresets.map(asRecord), values = entries.map(editValues)
  const taken = (name: string) => catalog.presets.some((p) => p.name === name)
  const imported: { id: string; name: string; originalName: string }[] = []
  const skipped: { name: string; reason: string }[] = []
  values.forEach((value, index) => {
    const originalName = value.name
    let name = originalName
    if (taken(name)) {
      name = originalName.slice(0, 176) + '（导入）'
      if (taken(name)) return skipped.push({ name: originalName, reason: '同名预设已存在' })
    }
    const id = randomUUID()
    catalog.presets.push({ ...value, name, id, isBuiltin: false, createdAt: new Date().toISOString() })
    imported.push({ id, name, originalName })
  })
  return { imported, skipped }
}

type BindingInventory = { assetSource: VegetationAssetSource; models?: PublishedModel[] }

function bindingTarget(input: Record<string, unknown>) {
  const target = asRecord(input.target)
  if (
    !Number.isSafeInteger(target.modelId) || Number(target.modelId) < 1 ||
    !Number.isSafeInteger(target.versionId) || Number(target.versionId) < 1 ||
    typeof target.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(target.sha256) ||
    ['gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex'].some(
      (k) => !Number.isSafeInteger(target[k]) || Number(target[k]) < 0
    )
  )
    bad('需要发布模型、版本、GLB SHA-256 和完整的 primitive 身份。')
  return {
    modelId: Number(target.modelId), versionId: Number(target.versionId), sha256: target.sha256,
    gltfNodeIndex: Number(target.gltfNodeIndex), gltfMeshIndex: Number(target.gltfMeshIndex),
    primitiveIndex: Number(target.primitiveIndex),
  }
}

function targetMesh(
  catalog: VegetationCatalog,
  { assetSource, models }: BindingInventory,
  input: Record<string, unknown>,
  target = bindingTarget(input)
) {
  const matches = (m: Pick<CatalogModel, 'assetSource' | 'modelId' | 'versionId'>) =>
    (m.assetSource ?? 'assets') === assetSource && m.modelId === target.modelId && m.versionId === target.versionId
  const matchesMesh = (m: Pick<Mesh, 'gltfNodeIndex' | 'gltfMeshIndex' | 'primitiveIndex'>) =>
    m.gltfNodeIndex === target.gltfNodeIndex &&
    m.gltfMeshIndex === target.gltfMeshIndex &&
    m.primitiveIndex === target.primitiveIndex
  let stored = catalog.models.find(matches)
  const published = models?.find(matches)
  const storedMesh = stored?.meshes.find(matchesMesh)
  if (input.operation === 'bind' && input.presetId === null && storedMesh?.presetId &&
    stored?.sha256 === target.sha256 && (assetSource === 'terrain' || published)) return storedMesh
  if (!models) changed(assetSource === 'terrain' ? '地形插件未启用，暂不可预览或新建地形绑定。' : '工程资产目录离线。')
  if (
    (models && !published) ||
    (published && published.sha256 !== target.sha256)
  )
    changed('发布版本或 GLB 已变化，请刷新模型目录。')
  if (published && !published.meshes.some(matchesMesh)) changed('该 primitive 已不在发布的 GLB 中。')
  if (stored && published && stored.sha256 !== published.sha256) {
    catalog.models.splice(catalog.models.indexOf(stored), 1)
    stored = undefined
  }
  if (published && (!stored || !stored.meshes.some(matchesMesh))) {
    const { glbUrl, ...model } = adminModels(catalog, [published]).find(matches)!
    if (stored) stored.meshes = model.meshes
    else {
      stored = model
      catalog.models.push(stored)
    }
  }
  const mesh = stored?.meshes.find(matchesMesh)
  if (!mesh) changed('在指定模型版本中找不到这个面。')
  return mesh
}

function write(
  catalog: VegetationCatalog,
  inventory: BindingInventory | undefined,
  input: Record<string, unknown>
) {
  if (input.operation === 'create') {
    const preset = {
      ...editValues(input),
      id: randomUUID(),
      isBuiltin: false,
      createdAt: new Date().toISOString(),
    }
    catalog.presets.push(preset)
    return preset.id
  }
  if (input.operation === 'update') {
    const preset = savedPreset(catalog, input.presetId)
    Object.assign(preset, editValues(input))
    return preset.id
  }
  if (input.operation === 'delete') {
    const preset = savedPreset(catalog, input.presetId)
    if (catalog.models.some((model) => model.meshes.some((m) => m.presetId === preset.id)))
      changed('预设仍被引用，请先解绑或改绑。')
    catalog.presets = catalog.presets.filter((p) => p.id !== preset.id)
    return undefined
  }
  if (!inventory) bad('未知的植被管理操作。')
  const mesh = targetMesh(catalog, inventory, input)
  let id = input.presetId === null ? null : savedPreset(catalog, input.presetId).id
  if (input.operation === 'fork-and-bind') {
    if (!id || mesh.presetId !== id) changed('此面的原绑定已变化。')
    const preset = {
      ...editValues(input),
      id: randomUUID(),
      isBuiltin: false,
      createdAt: new Date().toISOString(),
    }
    catalog.presets.push(preset)
    id = preset.id
  }
  // Vegetation bindings are an overlay on the imported material. Preserve other material domains.
  if (id !== null || mesh.presetId !== null) {
    if (!mesh.materialPresetId || mesh.materialPresetId === mesh.presetId) {
      mesh.materialPresetId = id
      mesh.bindingSource = id ? 'direct' : 'default'
    }
    mesh.presetId = id
  }
  return id ?? undefined
}

export function registerVegetationManagement(ctx: Context, store: Store) {
  async function published(assetSource: VegetationAssetSource) {
    const directory = assetSource === 'terrain' ? ctx.get(terrainService) : ctx.get(sceneAssetsService)
    const models = await directory?.listPublishedModels?.()
    return models?.map(model => ({ ...model, assetSource }))
  }
  const snapshot = async () => {
    const [assets, terrain] = await Promise.all([published('assets'), published('terrain')])
    const { revision, catalog } = await store.read()
    return {
      revision,
      presets: catalog.presets,
      models: adminModels(catalog, [...(assets ?? []), ...(terrain ?? [])]),
      terrainOnline: terrain !== undefined,
      ...referencedSurfaces(catalog.presets),
      renderer: vegetationRenderer(ctx),
    }
  }
  ctx.effect(() =>
    registerProtectedHandler(ctx, adminPath, async (req, res) => {
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      try {
        if (req.method === 'GET') {
          res.end(JSON.stringify(await snapshot()))
          return
        }
        if (req.method !== 'POST') {
          res.setHeader('allow', 'GET, POST')
          throw new HttpDomainError(405, '不支持的请求方法。')
        }
        const input = await readInput(req, 1024 * 1024)
        const commit = (inventory?: BindingInventory) =>
          store.edit(input.expectRevision, catalog => write(catalog, inventory, input))
        let result
        if (input.operation === 'bind' || input.operation === 'fork-and-bind') {
          const { assetSource = 'assets', modelId } = asRecord(input.target)
          if (!isVegetationAssetSource(assetSource)) bad('assetSource 须为 assets 或 terrain。')
          if (assetSource === 'terrain' && input.operation === 'bind' && input.presetId === null) {
            result = await commit({ assetSource })
          } else if (assetSource === 'terrain') {
            const terrain = ctx.get(terrainService)
            if (!terrain) changed('地形插件未启用，暂不可预览或新建地形绑定。')
            if (!Number.isSafeInteger(modelId)) bad('需要有效的地形模型标识。')
            const applyBinding = (inventory: PublishedSceneModel[]) => {
              const models = inventory.map(model => ({ ...model, assetSource }))
              if (ctx.get(terrainService) !== terrain) changed('地形服务已变更，请刷新后重试。')
              return commit({ assetSource, models })
            }
            result = await terrain.withModelReferenceFence(Number(modelId), async inventory => applyBinding(inventory))
          } else {
            result = await commit({ assetSource, models: await published(assetSource) })
          }
        } else {
          result = await commit()
        }
        res.end(JSON.stringify(result))
      } catch (error) {
        res.statusCode = error instanceof HttpDomainError ? error.status : 500
        res.end(
          JSON.stringify({
            message: error instanceof HttpDomainError ? error.message : '植被目录读取或保存失败。',
          })
        )
      }
    })
  )
  ctx.effect(() =>
    registerProtectedResource(ctx, adminPath + '/export', async (req) => {
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      const { revision, catalog } = await store.read()
      return Response.json(
        {
          kind: 'dsh.vegetation-config-export',
          version: 1,
          exportedAt: new Date().toISOString(),
          revision,
          vegetationPresets: catalog.presets,
          models: catalog.models,
        },
        { headers: { 'cache-control': 'no-store' } }
      )
    })
  )
  ctx.effect(() =>
    registerProtectedHandler(ctx, adminPath + '/import', async (req, res) => {
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      try {
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST')
          throw new HttpDomainError(405, '不支持的请求方法。')
        }
        const input = await readInput(req, 8 * 1024 * 1024)
        let summary!: { imported: unknown[]; skipped: unknown[] }
        const result = await store.edit(input.expectRevision, (catalog) => void (summary = importPresets(catalog, input)))
        res.end(JSON.stringify({ ...result, imported: summary.imported, skipped: summary.skipped }))
      } catch (error) {
        res.statusCode = error instanceof HttpDomainError ? error.status : 500
        res.end(JSON.stringify({ message: error instanceof HttpDomainError ? error.message : '植被配置导入失败。' }))
      }
    })
  )
  const formal = () => ctx.get(formalContainerDirectoryService, false)
  const requireDirectory = () => formal() ?? fail(503, '正式容器目录离线。')
  function fail(status: number, message: string): never { throw new HttpDomainError(status, message) }
  async function overview() {
    const [summary, containers] = await Promise.all([store.summary(), formal()?.listContainers() ?? []])
    const directory = new Map(containers.map(c => [c.id, c]))
    const containerBindings = summary.containerBindings.map(row => {
      const c = directory.get(row.containerId)
      return { ...row, containerName: c?.name ?? null, containerEnabled: c?.enabled ?? false,
        orphan: !c || row.containerGeneration !== (c.generation ?? null) }
    })
    return { ...summary, instances: summary.instances.map(instance => {
      const bindings = containerBindings.filter(row => row.instanceId === instance.id)
      return { ...instance, containerIds: bindings.map(row => row.containerId),
        containerNames: bindings.map(row => row.containerName ?? row.containerId) }
    }), containerBindings, containers, terrainOnline: Boolean(ctx.get(terrainService)), renderer: vegetationRenderer(ctx) }
  }
  function writableDirectory() {
    const directory = formal()
    if (typeof directory?.withBindingWrite !== 'function') fail(503, '正式场景目录暂不支持原子绑定写入。')
    return directory
  }
  async function withDirectory<T>(operation: (directory: FormalContainerDirectoryService) => Promise<T>, directory = writableDirectory()) {
    let value!: T
    const run = async () => {
      if (directory !== formal()) changed('容器目录已变更。')
      value = await operation(directory)
    }
    await directory.withBindingWrite!(run)
    return value
  }
  async function withTerrainFences<T>(modelIds: number[], work: (inventory: Map<number, PublishedModel[]>) => Promise<T>) {
    const terrain = ctx.get(terrainService)
    const ids = [...new Set(modelIds)].sort((a, b) => a - b)
    const inventory = new Map<number, PublishedModel[]>()
    async function claim(index: number): Promise<T> {
      if (index === ids.length) {
        if (ids.length && terrain !== ctx.get(terrainService)) changed('地形服务已变更。')
        return work(inventory)
      }
      if (!terrain) changed('地形插件未启用，暂不可预览或新建地形绑定。')
      const id = ids[index]
      return terrain.withModelReferenceFence(id, models => {
        inventory.set(id, models.map(m => ({ ...m, assetSource: 'terrain' })))
        return claim(index + 1)
      })
    }
    return claim(0)
  }
  async function copyInstance(name: string, source: string, expected: unknown) {
    const refs = await store.activeTerrainBindings(source)
    return withTerrainFences(refs.map(r => r.modelId), async inventory => {
      for (const ref of refs) {
        const model = inventory.get(ref.modelId)?.find(m => m.modelId === ref.modelId &&
          m.versionId === ref.versionId && m.sha256 === ref.sha256)
        if (!model?.meshes.some(mesh => slotKey(mesh) === slotKey(ref))) changed('来源地形版本或 primitive 已变化。')
      }
      return store.atRevision(expected).createInstance(name, source, refs)
    })
  }
  async function bindings(id: string, input: Record<string, unknown>, fork: boolean) {
    const writes = store.atRevision(input.expectRevision)
    const batch = input.bindings === undefined ? [input] : input.bindings
    if (!Array.isArray(batch) || !batch.length || (input.bindings !== undefined && (fork || 'target' in input)))
      bad('需要单个绑定目标或非空绑定清单。')
    const rows = batch.map(entry => {
      const item = asRecord(entry), target = asRecord(item.target)
      const source = target.assetSource ?? 'assets'
      if (!isVegetationAssetSource(source) || !(typeof item.presetId === 'string' || item.presetId === null)) bad('绑定目标或预设无效。')
      const identity = bindingTarget(item)
      const key = [source, identity.modelId, identity.versionId, slotKey(identity)].join('/')
      return { item, source, identity, modelId: identity.modelId, key }
    })
    if (new Set(rows.map(row => row.key)).size !== rows.length) bad('绑定清单中包含重复的 primitive。')
    const assets = rows.some(r => r.source === 'assets') ? await published('assets') : undefined
    const terrain = ctx.get(terrainService)
    const terrainRows = rows.filter(r => r.source === 'terrain')
    const ids = terrainRows.filter(r => fork || r.item.presetId !== null).map(r => r.modelId)
    return withTerrainFences(ids, async terrainModels => {
      if (ids.length && terrain !== ctx.get(terrainService)) changed('地形服务已变更。')
      const { catalog, revision } = await store.read(id)
      if (revision !== input.expectRevision) changed('植被目录已更新。')
      const changes = rows.map(({ item, source, modelId, identity }) => {
        const models = source === 'assets' ? assets : terrainModels.get(modelId)
        const mesh = targetMesh(catalog, { assetSource: source, models }, { ...item, operation: fork ? 'fork-and-bind' : 'bind' }, identity)
        const model = catalog.models.find(m => m.meshes.includes(mesh))!
        const presetId = item.presetId === null ? null : savedPreset(catalog, item.presetId).id
        const bound = { ...mesh }
        if (!fork && (!mesh.materialPresetId || mesh.materialPresetId === mesh.presetId)) {
          bound.materialPresetId = presetId
          bound.bindingSource = presetId ? 'direct' : 'default'
        }
        bound.presetId = presetId
        return { model, mesh: bound }
      })
      if (fork) return writes.forkPresetAndBind(id, changes[0].model, changes[0].mesh, editValues(input))
      return writes.setBindings(id, changes)
    })
  }
  async function manage(req: IncomingMessage, res: ServerResponse) {
    allowOrigin(req)
    const url = new URL(req.url ?? '/', 'http://localhost')
    const parts = url.pathname.slice('/twin/api/vegetation/'.length).split('/')
    let id: string
    try { id = decodeURIComponent(parts[1] ?? '') } catch { return bad('标识编码无效。') }
    const [area,, action, sub] = parts
    const pattern = parts.map((part, i) => i === 1 && id && area !== 'orphans' ? ':id' : part).join('/')
    const routes: Record<string, string> = {
      overview: 'GET', presets: 'GET, POST', 'presets/:id': 'PUT, DELETE',
      instances: 'GET, POST', 'instances/:id': 'PUT, DELETE', 'instances/:id/meshes': 'GET',
      'instances/:id/bindings': 'PUT', 'instances/:id/bindings/batch': 'POST', 'instances/:id/bindings/fork': 'POST',
      containers: 'GET', 'containers/:id': 'GET, PUT, DELETE', 'orphans/cleanup': 'POST',
    }
    if (!Object.hasOwn(routes, pattern)) fail(404, '植被管理路径不存在。')
    const method = req.method
    if (!routes[pattern].split(', ').includes(method ?? '')) {
      res.setHeader('Allow', routes[pattern])
      fail(405, '不支持的植被管理操作。')
    }
    if (method === 'GET') {
      if (area === 'instances' && id && action === 'meshes' && parts.length === 3) {
        const { revision, catalog, activeDigests, bindingHolders } = await store.readBindingDirectory(id)
        const ids = url.searchParams.getAll('containerId')
        if (ids.length > 1 || ids[0] === '') bad('需要唯一的容器标识。')
        let digests: Map<string, string> | undefined
        if (ids.length) {
          const directory = requireDirectory()
          if (!directory.resolveContainerModels) fail(503, '正式容器模型目录离线。')
          const result = await directory.resolveContainerModels(ids[0])
          if (!result) fail(404, '容器不存在。')
          digests = new Map(result.models.map(m => [vegetationModelKey(m), m.sha256]))
        }
        const [assets, terrain] = await Promise.all([published('assets'), published('terrain')])
        const live = [...assets ?? [], ...terrain ?? []]
        const currentDigests = digests ?? new Map(live.map(m => [vegetationModelKey(m), m.sha256]))
        const matches = (m: CatalogModel | PublishedModel) => currentDigests.get(vegetationModelKey(m)) === m.sha256
        const visible = (m: CatalogModel | PublishedModel) => matches(m) || (!digests && !currentDigests.has(vegetationModelKey(m)))
        const staleBindings = catalog.models.filter(m => currentDigests.has(vegetationModelKey(m)) && !matches(m))
          .map(m => ({ ...m, meshes: m.meshes.filter(mesh => mesh.presetId !== null) })).filter(m => m.meshes.length)
        const models = adminModels({ ...catalog, models: catalog.models.filter(visible) }, live.filter(visible)).map(model => {
          const boundDigest = activeDigests.get(vegetationModelKey(model))
          const bindingConflict = boundDigest !== undefined && boundDigest !== model.sha256
          // 冲突时列出（含其他实例在内的）旧摘要绑定持有者，便于前端一键切换清理。
          return { ...model, bindingConflict,
            ...(bindingConflict ? { conflictInstances: bindingHolders.get(vegetationModelKey(model)) ?? [] } : {}) }
        })
        return { revision, models, staleBindings }
      }
      const state = await overview()
      if (parts.length === 1) {
        if (area === 'overview') return state
        if (area === 'presets') return { revision: state.revision, presets: state.presets }
        if (area === 'instances') return { revision: state.revision, instances: state.instances }
        if (area === 'containers') return { revision: state.revision, containers: state.containers, containerBindings: state.containerBindings }
      }
      if (area === 'containers' && id && parts.length === 2) {
        const binding = state.containerBindings.find(c => c.containerId === id) ?? null
        if (!binding && !state.containers.some(c => c.id === id)) fail(404, '容器不存在。')
        return { revision: state.revision, binding }
      }
    } else {
      const input = await readInput(req, 1024 * 1024)
      const writes = store.atRevision(input.expectRevision)
      const next = { revision: Number(input.expectRevision) + 1 }
      if (area === 'presets') {
        if (parts.length === 1 && method === 'POST') return writes.createPreset(editValues(input))
        if (id && parts.length === 2 && method === 'PUT') return writes.updatePreset(id, editValues(input))
        if (id && parts.length === 2 && method === 'DELETE') { await writes.deletePreset(id); return next }
      }
      if (area === 'instances') {
        if ((method === 'POST' && parts.length === 1) || (method === 'PUT' && parts.length === 2 && id)) {
          if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 180) bad('实例名称须为 1 至 180 个字符。')
          if (id) return writes.updateInstance(id, input.name)
          if (input.copyFromInstanceId !== undefined && typeof input.copyFromInstanceId !== 'string') bad('复制来源无效。')
          return input.copyFromInstanceId === undefined ? writes.createInstance(input.name)
            : copyInstance(input.name, input.copyFromInstanceId, input.expectRevision)
        }
        if (id && parts.length === 2 && method === 'DELETE') { await writes.deleteInstance(id); return next }
        if (id && action === 'bindings') {
          if (parts.length === 3 && method === 'PUT') return bindings(id, input, false)
          if (parts.length === 4 && sub === 'batch' && method === 'POST') {
            if (!Array.isArray(input.bindings)) bad('需要非空绑定清单。')
            return bindings(id, input, false)
          }
          if (parts.length === 4 && sub === 'fork' && method === 'POST') return bindings(id, input, true)
        }
      }
      if (area === 'containers' && id && parts.length === 2) {
        if (method === 'DELETE') return writes.deleteBindings([id])
        if (method === 'PUT') {
          const { instanceId, enabled } = input
          if (typeof instanceId !== 'string' || typeof enabled !== 'boolean') bad('需要植被实例与启用状态。')
          const initialDirectory = writableDirectory()
          const original = (await initialDirectory.listContainers()).find(c => c.id === id)
          if (!original) fail(404, '容器不存在。')
          return withDirectory(async directory => {
            const c = (await directory.listContainers()).find(c => c.id === id)
            if (!c) fail(404, '容器不存在。')
            if (directory !== formal() || c.generation !== original.generation) changed('容器已重建，请刷新后重试。')
            return writes.saveContainerBinding(id, { instanceId, enabled, containerGeneration: c.generation })
          }, initialDirectory)
        }
      }
      if (area === 'orphans' && id === 'cleanup' && parts.length === 2 && method === 'POST')
        return withDirectory(async directory => {
          const live = new Map((await directory.listContainers()).map(c => [c.id, c.generation ?? null]))
          const stale = (await store.listContainerBindings()).filter(b => live.get(b.containerId) !== b.containerGeneration)
          if (directory !== formal()) changed('容器目录已变更。')
          return writes.deleteBindings(stale.map(b => b.containerId))
        })
    }
    fail(405, '不支持的植被管理操作。')
  }
  for (const area of ['overview', 'presets', 'instances', 'containers', 'orphans']) {
    ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/vegetation/' + area, async (req, res) => {
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      try { res.end(JSON.stringify(await manage(req, res))) }
      catch (error) {
        res.statusCode = error instanceof HttpDomainError ? error.status : 500
        res.end(JSON.stringify({ message: error instanceof HttpDomainError ? error.message : '植被管理操作失败。' }))
      }
    }, 'prefix'))
  }
}
