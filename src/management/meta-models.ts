import { asRecord } from '../domain-error.js'
import { confirm, downloadUrl, publish, reserve, versionWire } from './assets.js'
import { createModel, currentOf, failure, label, metaOf, modelOf, newId, now, positiveId, resourceOf, unique, vector,
  type Catalog, type MetaModel, type Module, type ModuleSelectionRule, type Placement, type State } from './store.js'

export function placementWire(state: State, placement: Placement) {
  const ancestry: Array<{ id: number; name: string }> = []
  let space = state.spaces.find(row => row.id === placement.spaceId)
  while (space && !ancestry.some(row => row.id === space?.id)) {
    ancestry.unshift({ id: space.id, name: space.name })
    const parentId = space.parentId
    space = state.spaces.find(row => row.id === parentId)
  }
  const model = modelOf(state, placement.modelId)
  const { id, name, enabled } = model
  const tagId = placement.legacyTagId ?? placement.id
  return { ...placement, tagId, tag: { id: tagId, name: placement.name, tagAncestors: ancestry,
    referencePoint: null, models: [{ id, name, enabled }] } }
}

function metaWire(state: State, template: MetaModel, detail = false) {
  const model = modelOf(state, template.modelId)
  const current = currentOf(state, model)
  const instances = state.placements.filter(row => row.metaModelId === template.id)
  const currentVersion = current ? versionWire(current, model) : null
  const { modules: _, ...fields } = template
  return { ...fields, currentVersion, instanceCount: instances.length,
    ...(detail ? {
      versions: state.resources.filter(row => row.modelId === model.id).map(row => versionWire(row, model)).reverse(),
      instances: instances.map(row => placementWire(state, row)),
    } : {}),
  }
}

function createInstance(state: State, meta: MetaModel, name: string) {
  if (state.placements.some(row => row.metaModelId === meta.id && row.name === name)) failure(409, '元模型已有同名实例。')
  const row: Placement = { id: newId(state), name, modelId: meta.modelId, metaModelId: meta.id, spaceId: null, anchor: null, revision: 1 }
  state.placements.push(row)
  return { instanceId: row.id, tagId: row.id, tagName: name }
}

function checkRule(input: unknown): ModuleSelectionRule {
  const { schemaVersion, keyword } = asRecord(input)
  const raw = asRecord(keyword)
  const { operator } = raw
  if (schemaVersion !== 1 || (operator !== 'contains' && operator !== 'startsWith' && operator !== 'equals')) {
    return failure(400, '请选择有效的网格匹配规则。')
  }
  const terms = (group: string) => {
    const list = raw[group] ?? []
    if (!Array.isArray(list) || list.length > 32) return failure(400, '每组网格匹配关键词最多 32 个。')
    return list.map(term => label(term, '关键词'))
  }
  const includeAny = terms('includeAny')
  const includeAll = terms('includeAll')
  const excludeAny = terms('excludeAny')
  if (!includeAny.length && !includeAll.length && !excludeAny.length) failure(400, '请填写至少一个网格匹配关键词。')
  return { schemaVersion: 1, keyword: { operator, includeAny, includeAll, excludeAny, caseSensitive: raw.caseSensitive === true } }
}

function modulePreview(state: State, meta: MetaModel, input: Record<string, unknown>) {
  const saved = meta.modules.find(row => row.moduleKey === input.moduleKey)
  const { keyword } = checkRule(input.rule ?? saved?.selectionRule)
  const model = modelOf(state, meta.modelId)
  const version = currentOf(state, model)
  const normalize = (term: string) => keyword.caseSensitive ? term : term.toLowerCase()
  const meshRows = version?.meshes ?? []
  const candidates = meshRows.map(mesh => {
    const name = normalize(mesh.name)
    const matches = (term: string) => keyword.operator === 'startsWith' ? name.startsWith(normalize(term))
      : keyword.operator === 'equals' ? name === normalize(term) : name.includes(normalize(term))
    const any = keyword.includeAny ?? [], all = keyword.includeAll ?? [], exclude = keyword.excludeAny ?? []
    const matched = !exclude.some(matches) && all.every(matches) && (!any.length || any.some(matches))
    const overlap = meta.modules.find(row => row.moduleKey !== input.moduleKey && row.meshPaths.includes(mesh.nodePath))
    return { meshNodeId: mesh.id, name: mesh.name, matched,
      hits: matched ? [{ field: 'meshName', terms: [...any, ...all].filter(matches) }] : [],
      overlapWith: overlap ? { moduleKey: overlap.moduleKey, name: overlap.name } : undefined }
  })
  const matchedMeshNodeIds = candidates.filter(row => row.matched).map(row => row.meshNodeId)
  const currentFingerprint = version?.sha256 ?? 'no-published-resource'
  const savedIds = saved?.meshNodeIds ?? []
  const currentIds = new Set(meshRows.map(row => row.id))
  const matched = new Set(matchedMeshNodeIds)
  const reparse = saved && input.rule === undefined ? {
    stale: saved.selectionSourceFingerprint !== currentFingerprint,
    savedFingerprint: saved.selectionSourceFingerprint ?? null, currentFingerprint, savedMeshNodeIds: savedIds,
    kept: savedIds.filter(id => matched.has(id)), added: matchedMeshNodeIds.filter(id => !savedIds.includes(id)),
    removed: savedIds.filter(id => currentIds.has(id) && !matched.has(id)), missing: savedIds.filter(id => !currentIds.has(id)),
  } : null
  return { readOnly: true, metaModelId: meta.id, templateModelId: version ? model.id : null, keyword,
    ruleSource: input.rule === undefined ? 'saved' : 'request', candidates, matchedMeshNodeIds, matchedCount: matched.size,
    totalMeshCount: meshRows.length, currentFingerprint, reparse,
    diagnostics: version ? [] : [{ code: 'model-missing', detail: '请先发布元模型版本。' }] }
}

function replaceModules(state: State, meta: MetaModel, input: Record<string, unknown>) {
  if (!Array.isArray(input.modules) || input.modules.length > 400) return failure(400, '模块列表无效。')
  const resource = currentOf(state, modelOf(state, meta.modelId))
  if (!Array.isArray(input.expectModules) || input.expectModules.length !== meta.modules.length ||
      meta.modules.some(module => !(input.expectModules as unknown[]).some(value => {
        const expected = asRecord(value)
        return expected.moduleKey === module.moduleKey && expected.revision === module.revision
      }))) failure(409, '模块列表已更新，请刷新后重试。')
  const selected = new Set<string>()
  const keys = new Set<string>()
  meta.modules = input.modules.map(value => {
    const row = asRecord(value)
    const moduleKey = label(row.moduleKey, '模块键')
    if (keys.has(moduleKey)) failure(409, '模块键重复。')
    keys.add(moduleKey)
    const old = meta.modules.find(item => item.moduleKey === moduleKey)
    const revision = positiveId(row.revision)
    if (old ? revision !== old.revision && revision !== old.revision + 1 : revision !== 1) {
      failure(409, '模块修订无效，请刷新后重试。')
    }
    if (row.meshNodeIds !== undefined && !Array.isArray(row.meshNodeIds)) failure(400, '网格引用类型无效。')
    const meshNodeIds = Array.from(new Set((Array.isArray(row.meshNodeIds) ? row.meshNodeIds : []).map(positiveId)))
    const unchanged = Boolean(old && JSON.stringify(meshNodeIds) === JSON.stringify(old.meshNodeIds))
    const resourceVersionId = unchanged ? old!.resourceVersionId : resource?.id ?? null
    const meshPaths = unchanged ? old!.meshPaths : meshNodeIds.map(id =>
      resource?.meshes?.find(mesh => mesh.id === id)?.nodePath ?? failure(409, '网格不属于已发布版本，请重新选择。'))
    for (const path of meshPaths) {
      if (selected.has(path)) failure(409, '同一网格不能同时归入两个模块。')
      selected.add(path)
    }
    const module: Module = { moduleKey, name: label(row.name), meshNodeIds, meshPaths, resourceVersionId,
      revision, capabilities: [],
      pivot: row.pivot === undefined ? null : vector(row.pivot), axis: row.axis === undefined ? null : vector(row.axis),
      selectionRule: row.selectionRule === undefined ? undefined : checkRule(row.selectionRule),
      selectionSourceFingerprint: typeof row.selectionSourceFingerprint === 'string' ? row.selectionSourceFingerprint : undefined }
    return module
  })
  return meta.modules
}

export async function metaRequest(catalog: Catalog, route: string, method: string, input: Record<string, unknown>) {
  const state = await catalog.read()
  const [, head, sub, tail, action] = route.split('/')
  if (!head) {
    if (method === 'GET') return state.templates.map(row => metaWire(state, row))
    if (method === 'POST') return catalog.write(draft => {
      const name = label(input.name)
      if (draft.templates.some(row => row.name === name)) failure(409, '元模型名称已存在。')
      const id = newId(draft)
      const model = createModel(draft, name, id)
      const meta: MetaModel = { id, modelId: model.id, name, codePrefix: input.codePrefix ? label(input.codePrefix) : null,
        isDecorative: false, createdAt: now(), modules: [] }
      draft.templates.push(meta)
      return metaWire(draft, meta)
    })
  }
  if (head === 'instance-owners' && method === 'POST') {
    const rows = new Set(Array.isArray(input.instanceIds) ? input.instanceIds.map(positiveId) : [])
    return state.placements.filter(row => row.metaModelId && rows.has(row.id))
      .map(({ id, metaModelId, modelId }) => ({ instanceId: id, metaModelId, modelId, status: 'resolved' }))
  }
  if (head === 'versions' && sub) {
    const id = positiveId(sub)
    const resource = resourceOf(state, id)
    if (!modelOf(state, resource.modelId).ownerMetaId) failure(404, '找不到元模型版本。')
    if (tail === 'confirm' && method === 'POST') return catalog.write(draft => confirm(resourceOf(draft, id)))
    if (tail === 'download-url' && method === 'GET') return { downloadUrl: downloadUrl(id) }
  }
  if (head === 'instances' && sub) return catalog.write(draft => {
    const row = unique(draft.placements, positiveId(sub), '元模型实例')
    if (!row.metaModelId) return failure(404, '找不到元模型实例。')
    if (method === 'PATCH' && tail === 'rename') {
      const code = label(input.code, '实例编号')
      const prefix = metaOf(draft, row.metaModelId).codePrefix
      const name = prefix ? prefix + '-' + code : code
      if (draft.placements.some(other => other.id !== row.id && other.metaModelId === row.metaModelId && other.name === name)) {
        failure(409, '元模型已有同名实例。')
      }
      row.name = name
      row.revision++
      return { message: '实例已重命名。', tagName: name }
    }
    if (method === 'DELETE' && !tail) {
      draft.placements = draft.placements.filter(other => other.id !== row.id)
      return { message: '实例已删除。', tagId: row.legacyTagId ?? row.id }
    }
    return failure(405, '元模型实例不支持该操作。')
  }, 'space')
  const id = positiveId(head)
  const meta = metaOf(state, id)
  if (!sub && method === 'GET') return metaWire(state, meta, true)
  if (sub === 'modules' && !tail && method === 'GET') return meta.modules
  if (sub === 'modules' && tail === 'selection-preview' && method === 'POST') return modulePreview(state, meta, input)
  return catalog.write(draft => {
    const item = metaOf(draft, id)
    const model = modelOf(draft, item.modelId)
    if (!sub && method === 'PATCH') {
      if (input.name !== undefined) {
        const name = label(input.name)
        if (draft.templates.some(other => other.id !== item.id && other.name === name)) failure(409, '元模型名称已存在。')
        item.name = model.name = name
      }
      if (input.codePrefix !== undefined) item.codePrefix = input.codePrefix ? label(input.codePrefix) : null
      if (typeof input.isDecorative === 'boolean') item.isDecorative = input.isDecorative
      return metaWire(draft, item)
    }
    if (!sub && method === 'DELETE') {
      if (draft.placements.some(row => row.modelId === model.id)) failure(409, '请先解除或删除该元模型的摆放实例。')
      const ownedIds = new Set(draft.models.filter(row => row.ownerMetaId === id).map(row => row.id))
      if (draft.placements.some(row => ownedIds.has(row.modelId))) failure(409, '请先处理该元模型的摆放实例。')
      draft.templates = draft.templates.filter(row => row.id !== id)
      draft.models = draft.models.filter(row => !ownedIds.has(row.id))
      draft.resources = draft.resources.filter(row => !ownedIds.has(row.modelId))
      return { message: '元模型已删除。' }
    }
    if (sub === 'versions' && tail === 'presign-upload' && method === 'POST') return reserve(draft, model, input)
    if (sub === 'versions' && action === 'publish' && method === 'POST') {
      const version = resourceOf(draft, positiveId(tail))
      publish(version, model)
      const instances = draft.placements.filter(row => row.metaModelId === id)
      const followerIds = new Set(instances.filter(row => !row.assetVersionId && row.modelId !== model.id).map(row => row.modelId))
      for (const modelId of followerIds) {
        const follower = modelOf(draft, modelId)
        if (follower.ownerMetaId !== id) failure(409, '摆放实例的模型归属与元模型不一致。')
        const known = draft.resources.find(asset => asset.modelId === modelId &&
          asset.version === version.version && asset.sha256 === version.sha256)
        if (known) { publish(known, follower); continue }
        const copy = { ...version, id: newId(draft), modelId, createdAt: now(),
          meshes: version.meshes?.map(mesh => ({ ...mesh, id: newId(draft) })) }
        draft.resources.push(copy)
        publish(copy, follower)
      }
      return { message: '元模型版本已发布。', instanceCount: instances.length }
    }
    if (sub === 'modules' && !tail && method === 'PUT') return replaceModules(draft, item, input)
    if (sub === 'instances' && !tail && method === 'POST') return createInstance(draft, item, label(input.tagName))
    if (sub === 'instances' && tail === 'batch' && method === 'POST') {
      const prefix = label(input.prefix, '编号前缀')
      const first = positiveId(input.startNum)
      const count = positiveId(input.count)
      if (count > 1000 || Number.MAX_SAFE_INTEGER - first < count) failure(400, '每批最多创建 1000 个实例。')
      const created = Array.from({ length: count }, (_, index) => {
        const code = String(first + index)
        return { ...createInstance(draft, item, prefix + '-' + code), code }
      })
      return { created, count: created.length }
    }
    if (sub === 'instances' && !tail && method === 'DELETE') {
      const before = draft.placements.length
      draft.placements = draft.placements.filter(row => row.metaModelId !== id)
      return { message: '实例已清空。', deletedCount: before - draft.placements.length }
    }
    return failure(405, '元模型接口不支持该操作。')
  }, !sub || sub === 'instances' ? 'space' : undefined)
}
