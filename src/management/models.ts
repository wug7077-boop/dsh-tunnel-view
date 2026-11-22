import { confirm, downloadUrl, publish, reserve, versionWire } from './assets.js'
import { createModel, currentOf, failure, finite, label, modelOf, positiveId, resourceOf, vector,
  type Catalog, type Model, type State } from './store.js'

export function modelWire(state: State, model: Model, detail = false) {
  const current = currentOf(state, model)
  const versions = state.resources.filter(row => row.modelId === model.id)
  const tags = state.spaces.filter(row => model.tagIds.includes(row.id) || model.legacyTagIds?.includes(row.id)).map(tag => ({ tag }))
  return { id: model.id, name: model.name, enabled: model.enabled, createdAt: model.createdAt,
    versionCount: versions.length, currentVersion: current && versionWire(current, model), tags,
    isInstance: Boolean(model.ownerMetaId),
    _metaModelInfo: model.ownerMetaId ? {
      metaModelId: model.ownerMetaId, metaModelName: model.name, instanceTagName: '共享资产', version: current?.version ?? '',
    } : null,
    tagAssignment: { mode: model.ownerMetaId ? 'instance-managed' : model.legacyTagIds ? 'legacy-unknown' : 'direct-v2',
      directTagIds: model.legacyTagIds && !model.ownerMetaId ? null : model.tagIds,
      revision: model.revision, treeRevision: spaceRevision(state) },
    ...(detail ? { versions: versions.map(row => versionWire(row, model)).reverse() } : {}) }
}

function spaceRevision(state: State) {
  return state.spaces.map(row => row.id + 'v' + row.revision).join(',') || 'empty'
}

function ordinary(model: Model) {
  if (model.ownerMetaId) return failure(409, '该资产的版本由元模型管理维护。')
  return model
}

export async function modelRequest(catalog: Catalog, group: string, route: string, method: string,
  input: Record<string, unknown>, query: URLSearchParams) {
  const state = await catalog.read()
  const [, head, sub, tail] = route.split('/')
  if (group === 'model-versions') {
    const id = positiveId(head)
    const row = resourceOf(state, id)
    const model = modelOf(state, row.modelId)
    if (sub === 'download' && method === 'GET') return redirect(id)
    if (sub === 'download-url' && method === 'GET') {
      if (query.has('resourcePath') && query.get('resourcePath') !== (row.objectKey ?? 'glb/' + row.id)) return failure(409, '资源路径与版本不匹配。')
      return { downloadUrl: downloadUrl(id), expiresIn: 0 }
    }
    if (sub === 'transform' && method === 'GET') {
      const canonical = (axis: string) => axis.replace('+', '').replace('-', 'n').toLowerCase()
      return { ...row.transform, upAxis: canonical(row.transform.upAxis), forwardAxis: canonical(row.transform.forwardAxis),
        offset: row.transform.offset ?? [0, 0, 0] }
    }
    if (sub === 'meshes' && method === 'GET') return (row.meshes ?? []).map(mesh => ({ ...mesh, modelId: model.id }))
    if (sub === 'metadata' && method === 'GET') {
      if (!row.metadata) return failure(404, '该版本没有可用的模型元数据。')
      return { ...row.metadata, modelAxis: row.transform.forwardAxis, fileSize: row.fileSize }
    }
    if (sub === 'transform' && method === 'PUT') return catalog.write(draft => {
      const version = resourceOf(draft, id)
      ordinary(modelOf(draft, version.modelId))
      const { upAxis, forwardAxis } = input
      const axes = ['x', 'nx', 'y', 'ny', 'z', 'nz']
      if (typeof upAxis !== 'string' || typeof forwardAxis !== 'string' || !axes.includes(upAxis) ||
          !axes.includes(forwardAxis) || upAxis.at(-1) === forwardAxis.at(-1)) return failure(400, '请选择不同方向的有效坐标轴。')
      const scale = finite(input.scale)
      if (scale <= 0) return failure(400, '缩放比例须大于零。')
      version.transform = { upAxis, forwardAxis, scale, offset: input.offset === undefined ? version.transform.offset : vector(input.offset) }
      return version.transform
    })
    if (!sub && method === 'DELETE') return catalog.write(draft => {
      const resource = resourceOf(draft, id)
      const model = ordinary(modelOf(draft, resource.modelId))
      if (model.currentVersionId === id || draft.placements.some(place => place.assetVersionId === id)) {
        return failure(409, '该版本正在发布或被摆放实例引用。')
      }
      draft.resources = draft.resources.filter(row => row.id !== id)
      return { deleted: true }
    })
    return failure(404, '模型版本接口不存在。')
  }
  if (!head && method === 'GET') return state.models.map(row => modelWire(state, row))
  if (!head && method === 'POST') return catalog.write(draft => modelWire(draft, createModel(draft, label(input.name))))
  if (head === 'presign-upload' && method === 'POST') return catalog.write(draft => {
    const model = input.modelId === undefined
      ? createModel(draft, label(input.name ?? String(input.fileName ?? '').replace(/\.glb$/i, '')))
      : ordinary(modelOf(draft, positiveId(input.modelId)))
    return reserve(draft, model, input)
  })
  if (head === 'current' && method === 'GET') return state.models.flatMap(model => {
    const current = currentOf(state, model)
    return current && model.enabled ? [{ ...versionWire(current, model), model: modelWire(state, model) }] : []
  })
  if (head === 'instances' && sub === 'current' && method === 'GET') return state.placements.flatMap(place => {
    const model = modelOf(state, place.modelId)
    const current = currentOf(state, model)
    return place.metaModelId && model.enabled && current ? [{ ...versionWire(current, model), instanceId: place.id,
      model: { id: model.id, name: model.name, enabled: model.enabled },
      tags: [{ tag: { id: place.id, name: place.name }, metaModelId: place.metaModelId }] }] : []
  })
  if (head === 'versions' && sub && tail === 'clips' && method === 'GET') {
    const version = resourceOf(state, positiveId(sub))
    return { modelVersionId: version.id, modelId: version.modelId, version: version.version, extracted: Boolean(version.clips),
      clips: (version.clips ?? []).map(({ index, name }) => ({ index, name: name || null, resolvedName: name || 'animation_' + index, duration: null })) }
  }
  if (head === 'versions' && !sub && method === 'GET') {
    const tagId = query.has('tagId') ? positiveId(query.get('tagId')) : undefined
    const models = state.models.filter(model => tagId === undefined || model.tagIds.includes(tagId) ||
      state.placements.some(row => row.modelId === model.id && (row.id === tagId || row.legacyTagId === tagId || row.spaceId === tagId)))
    return models.flatMap(model => state.resources.filter(row => row.modelId === model.id &&
      (query.get('isCurrent') !== 'true' || row.id === model.currentVersionId))
      .map(row => ({ ...versionWire(row, model), model: { id: model.id, name: model.name, enabled: model.enabled } })))
  }
  const id = positiveId(head)
  if (!sub && method === 'GET') return modelWire(state, modelOf(state, id), true)
  if ((sub === 'confirm' || sub === 'publish') && method === 'PUT') return catalog.write(draft => {
    const resource = resourceOf(draft, id)
    const model = ordinary(modelOf(draft, resource.modelId))
    if (sub === 'confirm') {
      confirm(resource)
      return { modelVersion: versionWire(resource, model) }
    }
    publish(resource, model)
    return versionWire(resource, model)
  })
  if (sub === 'download' && method === 'GET') return redirect(modelOf(state, id).currentVersionId)
  return catalog.write(draft => {
    const model = ordinary(modelOf(draft, id))
    if (!sub && method === 'DELETE') {
      if (draft.placements.some(place => place.modelId === id)) return failure(409, '模型仍被摆放实例引用。')
      draft.models = draft.models.filter(row => row.id !== id)
      draft.resources = draft.resources.filter(row => row.modelId !== id)
      return { deleted: true }
    }
    if (sub === 'toggle-enabled' && method === 'PATCH') {
      model.enabled = !model.enabled
      model.revision++
      return modelWire(draft, model)
    }
    if (sub === 'tags' && method === 'POST') {
      if (input.expectRevision !== model.revision || input.expectTreeRevision !== spaceRevision(draft)) {
        return failure(409, '模型分类或空间树已更新，请刷新后重试。')
      }
      if (!Array.isArray(input.tagIds)) return failure(400, '请选择有效的空间标签。')
      const ids = Array.from(new Set(input.tagIds.map(positiveId)))
      if (ids.some(id => !draft.spaces.some(row => row.id === id))) return failure(400, '空间标签不存在。')
      model.tagIds = ids
      model.revision++
      return modelWire(draft, model).tags
    }
    if (sub === 'tags' && tail && method === 'DELETE') {
      model.tagIds = model.tagIds.filter(tagId => tagId !== positiveId(tail))
      model.revision++
      return { deleted: true }
    }
    return failure(404, '模型管理接口不存在。')
  })
}
function redirect(id: number | null) {
  if (id === null) return failure(404, '模型没有已发布的版本。')
  return new Response(null, { status: 302, headers: { location: downloadUrl(id) } })
}
