import { fromSpace } from './model-bounds.js'
import { engineeringSpaces, validatePlacementAssignment } from './engineering-spaces.js'
import { asRecord } from '../domain-error.js'
import type { PlacementAnchor, PlacementOwnership } from '../engineering-objects-contract.js'
import { projectLinearSpans, type ProjectLinearSpanInput } from '../linear-span.js'
import { normalizeCalibration } from '../mileage.js'
import { parseChainageExpression } from '../chainage.js'
import type { TunnelLineSnapshots } from '../line-snapshots-contract.js'
import { currentOf, failure, finite, label, modelOf, newId, positiveId, requireRevision, resourceOf, unique, vector,
  type Catalog, type Placement, type Space, type SpaceKind, type State, type Vector } from './store.js'

export interface TunnelSpaceSeed { id: number; name: string; lineIds: number[] }

function candidates(snapshot: ProjectLinearSpanInput, metres: number) {
  return projectLinearSpans(snapshot).spans.filter(row => row.mileage && metres >= row.mileage.start && metres <= row.mileage.end)
}

export function spaceAncestors(state: State, id: number | null) {
  const path: Space[] = []
  while (id !== null) {
    const space: Space = unique(state.spaces, id, '空间')
    if (path.some(row => row.id === id)) return failure(409, '空间层级形成循环。')
    path.unshift(space)
    id = space.parentId
  }
  return path
}

function projectTags(state: State) {
  const children = new Map<number, number>()
  const models = new Map<number, Set<number>>()
  for (const row of state.spaces) {
    if (row.parentId !== null) children.set(row.parentId, (children.get(row.parentId) ?? 0) + 1)
  }
  for (const row of state.placements) {
    if (row.spaceId === null) continue
    const set = models.get(row.spaceId) ?? new Set()
    set.add(row.modelId)
    models.set(row.spaceId, set)
  }
  return state.spaces.map(row => ({ ...row, nodeKind: 'space', spaceRole: row.kind === 'tunnel' ? 'single' : null,
    modelCount: models.get(row.id)?.size ?? 0, _count: { children: children.get(row.id) ?? 0, models: models.get(row.id)?.size ?? 0 } }))
}

function segmentOf(snapshot: ProjectLinearSpanInput, spaceId: number) {
  return projectLinearSpans(snapshot).spans.find(row => row.tagId === spaceId)
}

export async function seedSpaces(catalog: Catalog, source: TunnelLineSnapshots | undefined, seed: TunnelSpaceSeed) {
  const directory = await source?.list?.() ?? []
  const rows: Space[] = [{ id: positiveId(seed.id), name: label(seed.name), kind: 'tunnel', parentId: null, revision: 1 }]
  const seen = new Set([seed.id])
  if (!Array.isArray(seed.lineIds) || !seed.lineIds.length) return failure(400, '请配置至少一条待导入线路。')
  for (const lineId of seed.lineIds) {
    const snapshot = await source?.read(positiveId(lineId))
    if (!snapshot) return failure(503, '空间导入缺少线路 #' + lineId + ' 的数据。')
    const projection = projectLinearSpans(snapshot)
    if (!projection.ok || !projection.order.length) return failure(409, '空间导入发现线路 #' + lineId + ' 的段布局不可用。')
    if (seen.has(lineId)) return failure(409, '同一空间重复出现在导入层级。')
    seen.add(lineId)
    rows.push({ id: lineId, name: directory.find(row => row.lineTagId === lineId)?.name ?? '线路 #' + lineId,
      kind: 'line', parentId: seed.id, revision: 1 })
    for (const id of projection.order) {
      if (seen.has(id)) return failure(409, '同一段同时归属多条线路。')
      seen.add(id)
      rows.push({ id, name: snapshot.segmentNames?.get(id) ?? '段 #' + id, kind: 'segment', parentId: lineId, revision: 1 })
    }
  }
  return catalog.write(state => {
    for (const row of rows) {
      const current = state.spaces.find(item => item.id === row.id)
      if (current && (current.parentId !== row.parentId || current.kind !== row.kind)) failure(409, '旧布局与空间目录的归属冲突。')
      if (!current) state.spaces.push(row)
    }
    return { spaces: rows.length }
  }, 'space')
}

function validateParent(state: State, kind: SpaceKind, parentId: number | null) {
  if (kind === 'tunnel' && parentId === null) return
  if (parentId !== null) {
    const parent = unique(state.spaces, parentId, '父空间')
    if ((kind === 'line' && parent.kind === 'tunnel') || (kind === 'segment' && parent.kind === 'line')) return
  }
  failure(400, '空间层级须为单体隧道、线路、线段。')
}

function anchorInput(input: unknown): PlacementAnchor | null {
  if (input === null) return null
  const row = asRecord(input)
  if (row.kind === 'world') return { kind: 'world', position: vector(row.position), rotation: vector(row.rotation) }
  if (row.kind === 'space') return { kind: 'space', spaceId: positiveId(row.spaceId),
    offset: vector(row.offset), rotation: vector(row.rotation) }
  if (row.kind === 'chainage') {
    const metres = typeof row.metres === 'string' ? parseChainageExpression(row.metres) : finite(row.metres)
    if (metres === null || metres < 0) return failure(400, '桩号无效，请输入 K8+005 或米数。')
    return { kind: 'chainage', lineId: positiveId(row.lineId), metres, lateral: finite(row.lateral), vertical: finite(row.vertical),
      heading: finite(row.heading) }
  }
  return failure(400, '请选择隧道坐标或线路桩号。')
}

export async function locateAnchor(source: TunnelLineSnapshots | undefined, place: Placement, path: Space[]) {
  const anchor = place.anchor
  if (!anchor) return { status: 'unplaced' as const, message: '尚未设置定位锚点。' }
  if (anchor.kind === 'world') return { status: 'resolved' as const, source: 'world', position: anchor.position, rotation: anchor.rotation }
  const line = path.find(row => row.kind === 'line')
  if (anchor.kind === 'space') {
    const frame = path.find(row => row.id === anchor.spaceId)
    if (!frame) return { status: 'unresolved' as const, message: '空间参考点须来自归属空间或上级空间。' }
    let reference = frame.reference
    if (!reference && frame.kind === 'segment' && frame.parentId !== null) {
      const snapshot = await source?.read(frame.parentId)
      const point = snapshot ? segmentOf(snapshot, frame.id)?.positioning : undefined
      if (point?.ok) reference = { position: [point.offsetX, point.offsetY, point.offsetZ], rotation: point.rotation }
    }
    if (!reference) return { status: 'unresolved' as const, message: '该空间尚未配置参考点。' }
    return { status: 'resolved' as const, source: 'space-reference', ...fromSpace(reference.position, reference.rotation, anchor.offset, anchor.rotation) }
  }
  const ownerSegment = path.find(row => row.kind === 'segment')
  if (line?.id !== anchor.lineId) return { status: 'unresolved' as const, message: '定位线路和所属线路不一致。' }
  const snapshot = await source?.read(anchor.lineId)
  if (!snapshot || snapshot.layout !== 'active' || !snapshot.membership?.ok) {
    return { status: 'unresolved' as const, message: '缺少线路的生效段序。' }
  }
  const calibration = normalizeCalibration(snapshot.mileage?.calibration)
  if (!calibration || calibration.axis === 'y') return { status: 'unresolved' as const, message: '缺少可用的水平里程标定。' }
  const hits = candidates(snapshot, anchor.metres)
  const span = ownerSegment ? hits.find(row => row.tagId === ownerSegment.id) : hits.length === 1 ? hits[0] : undefined
  if (!span?.positioning.ok) return { status: 'unresolved' as const, message: '桩号未命中所属段，或交界处需要指定段。',
    candidateSegmentIds: hits.map(row => row.tagId) }
  if (snapshot.curves.size || snapshot.capturedBend?.centerline) {
    return { status: 'unresolved' as const, message: '此线路启用了弯曲，尚无经核对的桩号与曲线映射。' }
  }
  const direction = calibration.increasesToward === 'positive' ? 1 : -1
  const value = calibration.originAxisValue + (anchor.metres - calibration.originChainage) * direction
  const point = span.positioning
  const position: Vector = calibration.axis === 'z'
    ? [point.offsetX + anchor.lateral * direction, point.offsetY + anchor.vertical, value]
    : [value, point.offsetY + anchor.vertical, point.offsetZ - anchor.lateral * direction]
  const yaw = calibration.axis === 'z' ? (direction === 1 ? 0 : Math.PI) : direction * Math.PI / 2
  return { status: 'resolved' as const, source: point.source, position, rotation: [0, yaw + anchor.heading * Math.PI / 180, 0] as Vector,
    segmentId: span.tagId, calibrationRevision: calibration.revision, candidateSegmentIds: hits.map(row => row.tagId) }
}

async function locate(state: State, source: TunnelLineSnapshots | undefined, place: Placement,
  { ownership, path }: { ownership: PlacementOwnership; path: Space[] }, meshPath?: string, expectedVersion?: number) {
  const model = modelOf(state, place.modelId)
  const version = place.assetVersionId === undefined ? currentOf(state, model) : resourceOf(state, place.assetVersionId)
  const placement = await locateAnchor(source, place, path)
  const meshRow = meshPath === undefined ? undefined : version?.meshes?.find(row => row.nodePath === meshPath)
  const mesh = meshPath === undefined ? undefined : {
    status: version && expectedVersion === version.id && meshRow ? 'resolved' : 'stale',
    ...(version && expectedVersion === version.id && meshRow ? meshRow : { nodePath: meshPath }),
  }
  return { ...place, ownership, path, positioning: placement, model: { id: model.id, name: model.name, enabled: model.enabled },
    resource: version ? { id: version.id, version: version.version, sha256: version.sha256, meshCount: version.meshes?.length ?? 0 } : null, mesh }
}

export async function spatialRequest(catalog: Catalog, source: TunnelLineSnapshots | undefined,
  route: string, method: string, input: Record<string, unknown>, query: URLSearchParams, seed?: TunnelSpaceSeed) {
  const state = await catalog.read()
  const [, head, rawId, action] = route.split('/')
  if (head === 'import' && method === 'POST') {
    if (!seed) return failure(503, '当前实例尚未配置可导入的单体隧道。')
    return seedSpaces(catalog, source, seed)
  }
  if (!head && method === 'GET') return projectTags(state)
  if (!head && method === 'POST') return catalog.write(draft => {
    const kind = input.kind
    if (kind !== 'tunnel' && kind !== 'line' && kind !== 'segment') return failure(400, '请选择空间类型。')
    const parentId = input.parentId === null ? null : positiveId(input.parentId)
    validateParent(draft, kind, parentId)
    const space: Space = { id: newId(draft), name: label(input.name), kind, parentId, revision: 1 }
    draft.spaces.push(space)
    return space
  }, 'space')
  if (head === 'placements') {
    const hierarchy = engineeringSpaces(state.spaces, source)
    if (!rawId && method === 'GET') {
      const pending = query.get('pending') === 'true'
      const rows = state.placements.filter(row => query.has('spaceId') ? row.spaceId === positiveId(query.get('spaceId')) :
        query.get('unassigned') === 'true' ? row.spaceId === null : true)
      const placements = await Promise.all(rows.map(async row => {
        const relation = await hierarchy.ownershipOf(row.spaceId)
        return pending && relation.ownership.status === 'assigned' ? null : locate(state, source, row, relation)
      }))
      return placements.filter(row => row !== null)
    }
    if (rawId && method === 'GET') {
      const meshPath = query.get('meshPath') ?? undefined
      if (meshPath !== undefined && !query.has('versionId')) return failure(400, '网格定位须携带原资源版本。')
      const row = unique(state.placements, positiveId(rawId), '摆放实例')
      return locate(state, source, row, await hierarchy.ownershipOf(row.spaceId), meshPath,
        query.has('versionId') ? positiveId(query.get('versionId')) : undefined)
    }
    if ((!rawId && method === 'POST') || (rawId && method === 'PUT')) return catalog.write(async draft => {
      let placement: Placement
      if (rawId) {
        placement = unique(draft.placements, positiveId(rawId), '摆放实例')
        requireRevision(input.expectRevision, placement.revision)
      } else {
        const model = modelOf(draft, positiveId(input.modelId))
        if (model.ownerMetaId) return failure(409, '请先在元模型管理中创建该模板的实例。')
        placement = { id: newId(draft), modelId: model.id, name: model.name, spaceId: null, anchor: null, revision: 0 }
        draft.placements.push(placement)
      }
      if (input.name !== undefined) placement.name = label(input.name)
      placement.spaceId = input.spaceId === null ? null : positiveId(input.spaceId)
      const path = await validatePlacementAssignment(draft.spaces, source, placement.spaceId)
      placement.anchor = anchorInput(input.anchor)
      if (placement.anchor && !path.length) failure(400, '请先选择归属空间，再设置定位锚点。')
      const anchor = placement.anchor
      if (anchor?.kind === 'space' && !path.some(row => row.id === anchor.spaceId)) failure(400, '参考点须来自归属空间或上级空间。')
      if (anchor?.kind === 'chainage' && !path.some(row => row.kind === 'line' && row.id === anchor.lineId)) {
        failure(400, '定位线路须与归属空间中的线路一致。')
      }
      if (input.assetVersionId !== undefined) {
        const version = input.assetVersionId === null ? null : resourceOf(draft, positiveId(input.assetVersionId))
        if (version && (version.modelId !== placement.modelId || !version.sha256 || version.uploadToken)) {
          failure(409, '只能绑定该模型已确认的资源版本。')
        }
        placement.assetVersionId = version?.id
      }
      placement.revision++
      const ownership: PlacementOwnership = placement.spaceId === null
        ? { status: 'pending', storedSpaceId: null, reason: 'unassigned' } : { status: 'assigned', segmentId: placement.spaceId }
      return locate(draft, source, placement, { ownership, path })
    }, 'space')
    if (rawId && method === 'DELETE') return catalog.write(draft => {
      const placement = unique(draft.placements, positiveId(rawId), '摆放实例')
      requireRevision(input.expectRevision, placement.revision)
      if (placement.metaModelId) return failure(409, '请在元模型管理中删除该模板的实例。')
      draft.placements = draft.placements.filter(row => row.id !== placement.id)
      return { deleted: true }
    }, 'space')
    return failure(405, '摆放实例不支持该操作。')
  }
  const id = positiveId(head)
  if (method === 'GET') {
    const path = spaceAncestors(state, id)
    const space = path.at(-1)!
    const line = path.find(row => row.kind === 'line')
    const snapshot = line ? await source?.read(line.id) : null
    const segment = snapshot && space.kind === 'segment' ? segmentOf(snapshot, id) : undefined
    if (rawId || action) return failure(404, '空间接口不存在。')
    const hierarchy = engineeringSpaces(state.spaces, source)
    return { space, path, children: state.spaces.filter(row => row.parentId === id), segment,
      referencePoint: segment ? await source?.readReferencePoint?.(line!.id, id) : undefined,
      placements: await Promise.all(state.placements.filter(row => row.spaceId === id)
        .map(async row => locate(state, source, row, await hierarchy.ownershipOf(row.spaceId)))) }
  }
  return catalog.write(async draft => {
    const space = unique(draft.spaces, id, '空间')
    requireRevision(input.expectRevision, space.revision)
    if (method === 'PUT') {
      if (input.reference !== undefined) {
        if (input.reference === null) delete space.reference
        else {
          const reference = asRecord(input.reference)
          space.reference = { position: vector(reference.position), rotation: vector(reference.rotation) }
        }
      }
      if (input.name !== undefined) space.name = label(input.name)
      if (input.parentId !== undefined && input.parentId !== space.parentId) {
        const parent = input.parentId === null ? null : positiveId(input.parentId)
        const oldLine = space.kind === 'segment' && space.parentId !== null ? await source?.read(space.parentId) : null
        if (oldLine?.membership?.segmentIds.includes(id) || (space.kind === 'line' && await source?.read(id))) {
          failure(409, '空间归属受已导入的线路段布局约束。')
        }
        if (draft.placements.some(row => spaceAncestors(draft, row.spaceId).some(item => item.id === id))) {
          failure(409, '请先处理该空间及下级空间的摆放实例。')
        }
        validateParent(draft, space.kind, parent)
        space.parentId = parent
      }
      space.revision++
      return space
    }
    if (method === 'DELETE') {
      if (draft.spaces.some(row => row.parentId === id) || draft.placements.some(row => row.spaceId === id) ||
          draft.models.some(row => row.tagIds.includes(id))) return failure(409, '空间仍含下级空间、摆放实例或模型分类。')
      const line = space.kind === 'segment' && space.parentId !== null ? await source?.read(space.parentId) : null
      if (line?.membership?.segmentIds.includes(id) || (space.kind === 'line' && await source?.read(id))) {
        return failure(409, '该空间属于已导入的线路段布局。')
      }
      draft.spaces = draft.spaces.filter(row => row.id !== id)
      return { deleted: true }
    }
    return failure(405, '空间不支持该操作。')
  }, 'space')
}
