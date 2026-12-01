import type { TunnelLineSnapshots } from '../line-snapshots-contract.js'
import type { SceneAssetInput, SceneAssetQuery, SceneAssets } from '../scene-assets-contract.js'
import { inspectGlbStream } from './assets.js'
import { locateAnchor, spaceAncestors } from './spaces.js'
import type { Catalog, Placement, Resource, State } from './store.js'

const resourceBase = '/twin/api/model-versions/assets/'

type Meshes = NonNullable<Resource['meshes']>

function publishedPrimitives(inspected: Meshes, rows: Meshes) {
  const byPath = new Map(rows.map(row => [row.nodePath, row]))
  return inspected.flatMap(mesh => (mesh.primitives ?? []).map(primitive => ({
    assetMeshId: byPath.get(mesh.nodePath)?.id,
    name: mesh.name,
    glbNodePath: mesh.glbNodePath,
    ...primitive,
  })))
}

async function resolveQuery(state: State, query: SceneAssetQuery, lines?: TunnelLineSnapshots) {
  const sources = new Set(query.spaceIds)
  const models = new Map(state.models.map(row => [row.id, row]))
  const metaModels = new Map(state.templates.map(row => [row.id, row]))
  const versions = new Map(state.resources.map(row => [row.id, row]))
  const result: Awaited<ReturnType<SceneAssets['resolve']>>[number] = { assets: [], issues: [] }
  if (query.reportMissingSpaces) {
    const existing = new Set(state.spaces.map(space => space.id))
    for (const id of sources) {
      if (!existing.has(id)) result.issues.push({ message: '已绑定的空间节点 #' + id + ' 不存在，请重新选择。' })
    }
  }
  function add(input: SceneAssetInput, place?: Placement) {
    const diagnostic = { modelId: input.modelId, placementId: place?.id }
    const model = models.get(input.modelId)
    if (!model) { result.issues.push({ ...diagnostic, message: '找不到模型。' }); return }
    if (!model.enabled) return
    const version = versions.get(place?.assetVersionId ?? model.currentVersionId ?? 0)
    if (!version?.sha256 || version.uploadToken || version.modelId !== model.id) {
      result.issues.push({ ...diagnostic, message: '生效模型版本缺少可读取的文件。' })
      return
    }
    const terrainPattern = query.meshPrefixes.find(ref => ref.modelId === input.modelId)?.meshPattern
    if (terrainPattern && !version.meshes?.some(mesh => mesh.name.startsWith(terrainPattern))) {
      result.issues.push({ ...diagnostic, message: '地形资源中缺少网格前缀 ' + terrainPattern + '。' })
    }
    const metaModelId = place?.metaModelId ?? undefined
    result.assets.push({
      ...input, ...diagnostic, metaModelId, spaceId: place?.spaceId ?? undefined,
      isDecorative: metaModelId === undefined ? undefined : metaModels.get(metaModelId)?.isDecorative,
      versionId: version.id, assetKey: version.sha256,
      url: resourceBase + version.id, bytes: version.fileSize, name: model.name, transform: version.transform, terrainPattern,
    })
  }
  for (const place of state.placements) {
    if (query.legacyComponentId !== undefined && place.legacyTagId !== query.legacyComponentId) continue
    if (place.spaceId === null) continue
    const path = spaceAncestors(state, place.spaceId)
    if (!path.some(row => sources.has(row.id))) continue
    if (query.requiredAncestorId !== undefined && !path.some(row => row.id === query.requiredAncestorId)) continue
    const positioning = await locateAnchor(lines, place, path)
    if (positioning.status !== 'resolved') {
      result.issues.push({ modelId: place.modelId, placementId: place.id, message: positioning.message })
      continue
    }
    add({ tagId: place.legacyTagId ?? place.id, modelId: place.modelId,
      position: positioning.position, rotation: positioning.rotation }, place)
  }
  for (const item of query.legacyAssets) add(item)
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
        inventory.push({
          modelId: model.id,
          modelName: model.name,
          versionId: resource.id,
          version: resource.version,
          sha256: resource.sha256!,
          filePath: resource.objectKey ?? 'glb/' + resource.id,
          fileSize: resource.fileSize,
          glbUrl: resourceBase + resource.id,
          meshes: publishedPrimitives(await readMeshes(resource), resource.meshes ?? []),
        })
      }
      return inventory
    },
  }
}
