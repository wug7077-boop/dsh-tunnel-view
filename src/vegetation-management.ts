import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { PublishedSceneModel, SceneAssets } from './scene-assets-contract.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { VerificationError, record } from './scene-baseline.js'
import type { VegetationCatalog, VegetationMesh, VegetationPreset } from './vegetation-contract.js'
import { vegetationRenderer } from './vegetation-renderer.js'
import { openVegetationStore, referencedSurfaces, type CatalogModel } from './vegetation-store.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

const adminPath = '/twin/api/vegetation/admin'
type Store = ReturnType<typeof openVegetationStore>
type Mesh = VegetationMesh & { assetMeshId?: number }
type Model = CatalogModel & { glbUrl: string | null; meshes: Mesh[] }
const slotKey = (row: Pick<Mesh, 'gltfNodeIndex' | 'gltfMeshIndex' | 'primitiveIndex'>) =>
  [row.gltfNodeIndex, row.gltfMeshIndex, row.primitiveIndex].join('/')
const versionKey = (row: { modelId: number; versionId: number }) => row.modelId + '/' + row.versionId

function adminModels(catalog: VegetationCatalog, published: PublishedSceneModel[]): Model[] {
  const all = new Map<string, Model>(catalog.models.map((row) => [versionKey(row), { ...row, glbUrl: null }]))
  for (const live of published) {
    const key = versionKey(live),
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
  throw new VerificationError(400, message)
}
function changed(message: string): never {
  throw new VerificationError(409, message)
}
function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function editValues(input: Record<string, unknown>) {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 180)
    bad('预设名称须为 1 至 180 个字符。')
  const config = record(input.config),
    trees = record(config.trees),
    placement = record(trees.placement)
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
  const rings = trees.rings === undefined ? undefined : record(trees.rings)
  const card = trees.farCard === undefined ? undefined : record(trees.farCard)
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
    const fade = record(card.farFade)
    if (fade.enabled === true && fade.autoDistance !== true) {
      const dist = record(fade.distance)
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
  if (!preset) throw new VerificationError(404, '植被预设不存在。')
  return preset
}

function targetMesh(
  catalog: VegetationCatalog,
  inventory: PublishedSceneModel[] | undefined,
  input: Record<string, unknown>
) {
  const target = record(input.target)
  if (
    !Number.isSafeInteger(target.modelId) ||
    !Number.isSafeInteger(target.versionId) ||
    typeof target.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(target.sha256) ||
    ['gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex'].some(
      (k) => !Number.isSafeInteger(target[k]) || Number(target[k]) < 0
    )
  )
    bad('需要发布模型、版本、GLB SHA-256 和完整的 primitive 身份。')
  const matches = (m: { modelId: number; versionId: number }) =>
    m.modelId === target.modelId && m.versionId === target.versionId
  const matchesMesh = (m: Pick<Mesh, 'gltfNodeIndex' | 'gltfMeshIndex' | 'primitiveIndex'>) =>
    m.gltfNodeIndex === target.gltfNodeIndex &&
    m.gltfMeshIndex === target.gltfMeshIndex &&
    m.primitiveIndex === target.primitiveIndex
  let stored = catalog.models.find(matches)
  const published = inventory?.find(matches)
  if (
    (inventory && !published) ||
    (published && published.sha256 !== target.sha256) ||
    (stored && stored.sha256 !== target.sha256)
  )
    changed('发布版本或 GLB 已变化，请刷新模型目录。')
  if (published && !published.meshes.some(matchesMesh)) changed('该 primitive 已不在发布的 GLB 中。')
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
  inventory: PublishedSceneModel[] | undefined,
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
  if (input.operation !== 'bind' && input.operation !== 'fork-and-bind') bad('未知的植被管理操作。')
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
  const published = () => (ctx.get(sceneAssetsService) as SceneAssets | undefined)?.listPublishedModels?.()
  const snapshot = async () => {
    const available = await published()
    const { revision, catalog } = store.read()
    return {
      revision,
      presets: catalog.presets,
      models: adminModels(catalog, available ?? []),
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
          throw new VerificationError(405, '不支持的请求方法。')
        }
        const input = await readInput(req, 1024 * 1024)
        const inventory =
          input.operation === 'bind' || input.operation === 'fork-and-bind' ? await published() : undefined
        const result = store.edit(input.expectRevision, (catalog) => write(catalog, inventory, input))
        res.end(JSON.stringify(result))
      } catch (error) {
        res.statusCode = error instanceof VerificationError ? error.status : 500
        res.end(
          JSON.stringify({
            message: error instanceof VerificationError ? error.message : '植被目录读取或保存失败。',
          })
        )
      }
    })
  )
  ctx.effect(() =>
    registerProtectedResource(ctx, adminPath + '/export', async (req) => {
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
      const { revision, catalog } = store.read()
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
}
