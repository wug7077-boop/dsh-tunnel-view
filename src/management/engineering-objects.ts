import type {
  EngineeringObjectDetail, EngineeringObjectRef, EngineeringObjects, EngineeringPlacementObject, EngineeringSpaceObject, EngineeringSpaceRef,
  PlacementOwnership,
} from '../engineering-objects-contract.js'
import type { TunnelLineSnapshots } from '../line-snapshots-contract.js'
import { engineeringSpaces } from './engineering-spaces.js'
import { failure, positiveId, type Catalog, type Placement, type Space, type State } from './store.js'

function spaceObject(space: Space): EngineeringSpaceObject {
  return { ref: { kind: space.kind, id: space.id }, name: space.name }
}

function objectView(state: State, source: TunnelLineSnapshots | undefined) {
  const spaces = engineeringSpaces(state.spaces, source)
  const templates = new Map(state.templates.map(row => [row.id, row]))
  const placements = new Map<number, Placement>()
  const bySpace = new Map<number, Placement[]>()
  for (const placement of state.placements) {
    if (placements.has(placement.id)) continue
    placements.set(placement.id, placement)
    if (placement.spaceId == null) continue
    const group = bySpace.get(placement.spaceId) ?? []
    group.push(placement)
    bySpace.set(placement.spaceId, group)
  }

  function findSpace(ref: EngineeringSpaceRef) {
    const space = spaces.find(ref.id)
    if (space?.kind !== ref.kind) return failure(404, '找不到该工程对象。')
    const path = spaces.pathOf(space)
    if (!path) return failure(409, '工程对象的空间层级不完整。')
    return { space, path }
  }

  function findPlacement(id: number) {
    return placements.get(id) ?? failure(404, '找不到该摆放对象。')
  }

  function placementObject(row: Placement, ownership: PlacementOwnership): EngineeringPlacementObject {
    const { id, name, modelId, metaModelId, anchor, revision } = row
    const template = metaModelId == null ? undefined : templates.get(metaModelId)
    const businessType: EngineeringPlacementObject['businessType'] = metaModelId == null
      ? { kind: 'ordinary-model' }
      : { kind: 'meta-model', metaModelId, name: template?.name ?? null }
    return {
      ref: { kind: 'placement', id }, name, modelId, businessType,
      ...(template?.isDecorative === true ? { isDecorative: true } : {}), ownership, anchor: anchor ?? null, revision,
    }
  }

  async function placementDetail(row: Placement) {
    const { ownership, path } = await spaces.ownershipOf(row.spaceId)
    return { object: placementObject(row, ownership), ancestors: path.map(spaceObject) }
  }

  async function segmentMembers(segment: Space) {
    const { ownership } = await spaces.ownershipOf(segment.id)
    if (ownership.status === 'pending') return []
    return (bySpace.get(segment.id) ?? []).map(row => placementObject(row, ownership))
  }

  async function expandSpace(space: Space): Promise<EngineeringPlacementObject[]> {
    if (space.kind === 'segment') return segmentMembers(space)
    const children = await spaces.childrenOf(space)
    return (await Promise.all(children.map(expandSpace))).flat()
  }

  async function spaceDetails(space: Space, ancestors: EngineeringSpaceObject[]): Promise<EngineeringObjectDetail[]> {
    const object = spaceObject(space)
    const children = await spaces.childrenOf(space)
    const descendants = await Promise.all(children.map(child => spaceDetails(child, [...ancestors, object])))
    return [{ object, ancestors }, ...descendants.flat()]
  }

  return {
    listRoots: () => spaces.roots().map(spaceObject),
    async listObjects() {
      const [hierarchy, instances] = await Promise.all([
        Promise.all(spaces.roots().map(root => spaceDetails(root, []))),
        Promise.all([...placements.values()].map(placementDetail)),
      ])
      return [...hierarchy.flat(), ...instances]
    },
    async get(ref: EngineeringObjectRef) {
      if (ref.kind === 'placement') return placementDetail(findPlacement(ref.id))
      const { space, path } = findSpace(ref)
      return { object: spaceObject(space), ancestors: path.slice(0, -1).map(spaceObject) }
    },
    async listMembers(ref: EngineeringObjectRef) {
      if (ref.kind === 'placement') {
        findPlacement(ref.id)
        return []
      }
      const { space } = findSpace(ref)
      if (space.kind === 'segment') return segmentMembers(space)
      return (await spaces.childrenOf(space)).map(spaceObject)
    },
    async expandPlacements(ref: EngineeringObjectRef) {
      if (ref.kind === 'placement') return [(await placementDetail(findPlacement(ref.id))).object]
      return expandSpace(findSpace(ref).space)
    },
    async listPendingPlacements() {
      const rows = await Promise.all([...placements.values()].map(async row => {
        const { ownership } = await spaces.ownershipOf(row.spaceId)
        return ownership.status === 'pending' ? placementObject(row, ownership) : null
      }))
      return rows.filter(row => row !== null)
    },
  }
}

export function engineeringObjects(catalog: Catalog, readLines: () => TunnelLineSnapshots | undefined): EngineeringObjects {
  const read = async () => objectView(await catalog.read(), readLines())
  return {
    async listRoots() { return (await read()).listRoots() },
    async listObjects() { return (await read()).listObjects() },
    listGroupingObjects() { return this.listObjects() },
    async get(ref) { return (await read()).get(ref) },
    async listMembers(ref) { return (await read()).listMembers(ref) },
    async expandPlacements(ref) { return (await read()).expandPlacements(ref) },
    async listPendingPlacements() { return (await read()).listPendingPlacements() },
  }
}

export async function engineeringObjectRequest(objects: EngineeringObjects, route: string, method: string) {
  if (method !== 'GET') return failure(405, '工程对象接口只支持读取。')
  if (!route) return objects.listRoots()
  if (route === '/pending') return objects.listPendingPlacements()
  if (route === '/grouping-objects') return objects.listGroupingObjects()
  const [, kind, rawId, action, extra] = route.split('/')
  if (!rawId || extra !== undefined || (kind !== 'tunnel' && kind !== 'line' && kind !== 'segment' && kind !== 'placement')) {
    return failure(404, '工程对象接口不存在。')
  }
  const ref: EngineeringObjectRef = { kind, id: positiveId(rawId) }
  if (action === 'members') return objects.listMembers(ref)
  if (action === 'placements') return objects.expandPlacements(ref)
  if (action === undefined) return objects.get(ref)
  return failure(404, '工程对象接口不存在。')
}
