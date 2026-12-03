import { HttpDomainError } from '../domain-error.js'
import type { TunnelLineSnapshots } from '../line-snapshots-contract.js'
import type { ResolvedModelSummary, SceneAssetInput, SceneAssetQuery, SceneAssets } from '../scene-assets-contract.js'
import { inspectGlbStream } from './assets.js'
import { locateAnchor, spaceAncestors } from './spaces.js'
import type { Catalog, Placement, Resource, State } from './store.js'

const resourceBase = '/twin/api/model-versions/assets/'

type Meshes = NonNullable<Resource['meshes']>

function publishedPrimitives(mesh: Meshes[number], byPath: Map<string, Meshes[number]>) {
  return (mesh.primitives ?? []).map(primitive => ({
    assetMeshId: byPath.get(mesh.nodePath)?.id,
    name: mesh.name,
    glbNodePath: mesh.glbNodePath,
    ...primitive,
  }))
}

function indexMeshes(resource?: Resource) {
  return new Map((resource?.meshes ?? []).map(row => [row.nodePath, row]))
}

async function resolveQuery(state: State, query: SceneAssetQuery, lines?: TunnelLineSnapshots) {
  const sources = new Set(query.spaceIds)
  const models = new Map(state.models.map(row => [row.id, row]))
  const metaModels = new Map(state.templates.map(row => [row.id, row]))
  const versions = new Map(state.resources.map(row => [row.id, row]))
  const result: Awaited<ReturnType<SceneAssets['resolve']>>[number] = { assets: [], issues: [], models: [] }
  // 微调规则：先从空间命中的摆放里扣除排除项，再并入追加项；同一摆放按编号只进入一次，追加优先于排除。
  const { excludeSpaceIds, excludeModelIds, excludePlacementIds, includeModelIds, includePlacementIds } = query.rules ?? {}
  const excludedSpaces = new Set(excludeSpaceIds)
  const excludedModels = new Set(excludeModelIds)
  const excludedPlacements = new Set(excludePlacementIds)
  const includedModels = new Set(includeModelIds)
  const includedPlacements = new Set(includePlacementIds)
  const summary = new Map<string, ResolvedModelSummary & { spaces: Set<number> }>()
  if (query.reportMissingSpaces) {
    const existing = new Set(state.spaces.map(space => space.id))
    for (const id of sources) {
      if (!existing.has(id)) result.issues.push({ message: '已绑定的空间节点 #' + id + ' 不存在，请重新选择。' })
    }
  }
  function add(input: SceneAssetInput, place?: Placement, source: 'space' | 'included' = 'space') {
    const diagnostic = { modelId: input.modelId, placementId: place?.id }
    const model = models.get(input.modelId)
    if (!model) { result.issues.push({ ...diagnostic, message: '找不到模型。' }); return }
    if (!model.enabled) return
    const version = versions.get(place?.assetVersionId ?? model.currentVersionId ?? 0)
    if (!version?.sha256 || version.uploadToken || version.modelId !== model.id) {
      result.issues.push({ ...diagnostic, message: '生效模型版本缺少可读取的文件。' })
      return
    }
    const metaModelId = place?.metaModelId ?? undefined
    const isDecorative = metaModelId === undefined ? undefined : metaModels.get(metaModelId)?.isDecorative
    result.assets.push({
      ...input, ...diagnostic, metaModelId, spaceId: place?.spaceId ?? undefined,
      isDecorative, versionId: version.id, assetKey: version.sha256,
      url: resourceBase + version.id, bytes: version.fileSize, name: model.name, transform: version.transform,
    })
    const key = model.id + '/' + version.id
    const row: ResolvedModelSummary & { spaces: Set<number> } = summary.get(key) ?? { modelId: model.id, modelName: model.name,
      versionId: version.id, placementCount: 0, placementIds: [], spaceIds: [], isDecorative: false, source, spaces: new Set<number>() }
    if (place) {
      row.placementCount++
      row.placementIds.push(place.id)
      if (place.spaceId !== null) row.spaces.add(place.spaceId)
    } else row.legacyCount = (row.legacyCount ?? 0) + 1
    if (isDecorative) row.isDecorative = true
    if (source !== row.source) row.source = 'mixed'
    summary.set(key, row)
  }
  const knownPlacements = new Set<number>()
  const placedModels = new Set(state.placements.map(row => row.modelId))
  for (const place of state.placements) {
    if (knownPlacements.has(place.id)) {
      result.issues.push({ modelId: place.modelId, placementId: place.id, message: '摆放编号重复，已忽略后续记录。' })
      continue
    }
    knownPlacements.add(place.id)
    const included = includedModels.has(place.modelId) || includedPlacements.has(place.id)
    const componentMatches = query.legacyComponentId === undefined || place.legacyTagId === query.legacyComponentId
    if (!included && !componentMatches) continue
    if (place.spaceId === null) {
      if (included) result.issues.push({ modelId: place.modelId, placementId: place.id, message: '尚未归属空间，无法定位。' })
      continue
    }
    let path
    try {
      path = spaceAncestors(state, place.spaceId)
    } catch (error) {
      if (!(error instanceof HttpDomainError)) throw error
      result.issues.push({ modelId: place.modelId, placementId: place.id, message: '空间 #' + place.spaceId + '：' + error.message })
      continue
    }
    const scoped = path.some(row => sources.has(row.id)) &&
      (query.requiredAncestorId === undefined || path.some(row => row.id === query.requiredAncestorId))
    const excluded = path.some(row => excludedSpaces.has(row.id)) || excludedModels.has(place.modelId) || excludedPlacements.has(place.id)
    const fromSpace = componentMatches && scoped && !excluded
    if (!fromSpace && !included) continue
    const positioning = await locateAnchor(lines, place, path)
    if (positioning.status !== 'resolved') {
      result.issues.push({ modelId: place.modelId, placementId: place.id, message: positioning.message })
      continue
    }
    add({ tagId: place.legacyTagId ?? place.id, modelId: place.modelId,
      position: positioning.position, rotation: positioning.rotation }, place, fromSpace ? 'space' : 'included')
  }
  // 追加的引用后来被删除或一直没有摆放时，不编造实例，只给出诊断。
  for (const id of includePlacementIds ?? []) {
    if (!knownPlacements.has(id)) result.issues.push({ placementId: id, message: '追加的摆放不存在。' })
  }
  for (const id of includeModelIds ?? []) {
    if (!models.has(id)) result.issues.push({ modelId: id, message: '追加的模型不存在。' })
    else if (!placedModels.has(id)) result.issues.push({ modelId: id, message: '追加的模型尚未摆放。' })
  }
  for (const item of query.legacyAssets) if (!excludedModels.has(item.modelId)) add(item)
  result.models = [...summary.values()].map(({ spaces, ...row }) => ({ ...row, spaceIds: [...spaces].sort((a, b) => a - b) }))
  return result
}

export function sceneAssets(catalog: Catalog, readLines: () => TunnelLineSnapshots | undefined): SceneAssets {
  const legacyMeshes = new Map<string, Promise<Meshes>>()
  async function readMeshes(resource: Resource) {
    const rows = resource.meshes ?? []
    if (rows.length && rows.every(row => Array.isArray(row.primitives))) return rows
    const key = resource.sha256!
    let pending = legacyMeshes.get(key)
    if (!pending) {
      pending = catalog.openAsset(resource).then(stream => inspectGlbStream(stream, resource.fileSize))
        .then(result => result.meshes)
        .catch(error => { legacyMeshes.delete(key); throw error })
      legacyMeshes.set(key, pending)
    }
    return pending
  }
  return {
    async listSpaces() {
      return (await catalog.read()).spaces.map(({ id, name, parentId }) => ({ id, name, parentId }))
    },
    async listModelDirectory() {
      const { models, templates } = await catalog.read()
      return {
        models: models.map(({ id, name }) => ({ id, name })),
        metaModels: templates.map(({ id, name, isDecorative }) => ({ id, name, isDecorative: isDecorative === true })),
      }
    },
    async readModuleSnapshots(ids) {
      const state = await catalog.read(), wanted = new Set(ids)
      return Promise.all(state.templates.filter(meta => wanted.has(meta.id)).map(async meta => {
        const model = state.models.find(row => row.id === meta.modelId)
        const resource = state.resources.find(row => row.id === model?.currentVersionId && row.modelId === model.id && row.sha256 && !row.uploadToken)
        const meshes = resource ? await readMeshes(resource) : []
        const byPath = indexMeshes(resource)
        return { metaModelId: meta.id, modules: meta.modules.map(({ moduleKey, meshPaths, pivot, axis, revision, resourceVersionId }) =>
          ({ moduleKey, meshPaths, pivot, axis, revision, resourceVersionId })),
          published: resource ? { modelId: resource.modelId, versionId: resource.id, sha256: resource.sha256!,
            primitives: meshes.flatMap(mesh => publishedPrimitives(mesh, byPath).map(p => ({ ...p, meshPath: mesh.nodePath }))) } : null }
      }))
    },
    async listPlacements() {
      const { placements } = await catalog.read()
      return placements.map(({ id, name, modelId, metaModelId, spaceId, anchor }) => ({ id, name, modelId, metaModelId, spaceId, placed: anchor !== null }))
    },
    async resolve(queries) {
      const state = await catalog.read()
      const lines = readLines()
      return Promise.all(queries.map(query => resolveQuery(state, query, lines)))
    },
    async listPublishedModels() {
      const state = await catalog.read()
      const models = new Map(state.models.map(model => [model.id, model]))
      const published = state.resources.filter(resource => {
        const model = models.get(resource.modelId)
        return model?.currentVersionId === resource.id && Boolean(resource.sha256) && !resource.uploadToken
      })
      const active = new Set(published.map(row => row.sha256))
      for (const key of legacyMeshes.keys()) if (!active.has(key)) legacyMeshes.delete(key)
      const inventory = []
      for (const resource of published) {
        const model = models.get(resource.modelId)!
        const byPath = indexMeshes(resource)
        inventory.push({
          modelId: model.id,
          modelName: model.name,
          versionId: resource.id,
          version: resource.version,
          sha256: resource.sha256!,
          filePath: resource.objectKey ?? 'glb/' + resource.id,
          fileSize: resource.fileSize,
          glbUrl: resourceBase + resource.id,
          meshes: (await readMeshes(resource)).flatMap(mesh => publishedPrimitives(mesh, byPath)),
        })
      }
      return inventory
    },
  }
}
