import type { TunnelLineSnapshots } from '../linear-span-query.js'
import type { SceneAssetInput, SceneAssetQuery, SceneAssets } from '../scene-assets-contract.js'
import { locateAnchor, spaceAncestors } from './spaces.js'
import type { Catalog, Placement, State } from './store.js'

const resourceBase = '/twin/api/model-versions/assets/'

async function resolveQuery(state: State, query: SceneAssetQuery, lines?: TunnelLineSnapshots) {
  const sources = new Set(query.spaceIds)
  const models = new Map(state.models.map(row => [row.id, row]))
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
    result.assets.push({
      ...input, ...diagnostic, versionId: version.id, assetKey: version.sha256,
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
  return {
    async listSpaces() {
      return (await catalog.read()).spaces.map(({ id, name, parentId }) => ({ id, name, parentId }))
    },
    async resolve(queries) {
      const state = await catalog.read()
      const lines = readLines()
      return Promise.all(queries.map(query => resolveQuery(state, query, lines)))
    },
  }
}
