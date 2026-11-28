import type { PendingOwnershipReason, PlacementOwnership } from '../engineering-objects-contract.js'
import type { TunnelLineSnapshots } from '../line-snapshots-contract.js'
import { effectiveSegmentOrder } from '../linear-span.js'
import { failure, type Space } from './store.js'

export function engineeringSpaces(rows: Space[], source: TunnelLineSnapshots | undefined) {
  const byId = new Map(rows.map(row => [row.id, row]))
  const orders = new Map<number, Promise<ReadonlySet<number> | null>>()

  function orderOf(lineId: number) {
    let order = orders.get(lineId)
    if (!order) {
      order = Promise.resolve(source?.read(lineId))
        .then(snapshot => snapshot ? new Set(effectiveSegmentOrder(snapshot)) : null)
      orders.set(lineId, order)
    }
    return order
  }

  function pathOf(space: Space): Space[] | null {
    if (space.kind === 'tunnel') return space.parentId === null ? [space] : null
    const parent = space.parentId === null ? undefined : byId.get(space.parentId)
    const parentKind = space.kind === 'line' ? 'tunnel' : 'line'
    if (parent?.kind !== parentKind) return null
    const path = pathOf(parent)
    return path && [...path, space]
  }

  async function childrenOf(space: Space) {
    if (space.kind === 'segment') return []
    const childKind = space.kind === 'tunnel' ? 'line' : 'segment'
    const order = space.kind === 'line' ? await orderOf(space.id) : null
    // 无线路快照时沿用空间目录。快照里的空段序仍为空。
    const candidates = order ? Array.from(order, id => byId.get(id)) : [...byId.values()]
    return candidates.filter((child): child is Space => child?.parentId === space.id && child.kind === childKind)
  }

  async function ownershipOf(spaceId: number | null | undefined): Promise<{ ownership: PlacementOwnership; path: Space[] }> {
    function pending(reason: PendingOwnershipReason) {
      return { ownership: { status: 'pending' as const, storedSpaceId: spaceId ?? null, reason }, path: [] }
    }
    if (spaceId == null) return pending('unassigned')
    const segment = byId.get(spaceId)
    if (!segment) return pending('missing-space')
    if (segment.kind !== 'segment') return pending('not-segment')
    const path = pathOf(segment)
    if (!path) return pending('invalid-hierarchy')
    const order = await orderOf(path[1].id)
    if (order && !order.has(spaceId)) return pending('segment-outside-layout')
    return { ownership: { status: 'assigned', segmentId: spaceId }, path }
  }

  return {
    find: (id: number) => byId.get(id),
    roots: () => [...byId.values()].filter(space => space.kind === 'tunnel' && space.parentId === null),
    pathOf, childrenOf, ownershipOf,
  }
}

export async function validatePlacementAssignment(rows: Space[], source: TunnelLineSnapshots | undefined, spaceId: number | null) {
  if (spaceId === null) return []
  const { ownership, path } = await engineeringSpaces(rows, source).ownershipOf(spaceId)
  if (ownership.status === 'assigned') return path
  if (ownership.reason === 'missing-space') return failure(404, '找不到归属空间。')
  if (ownership.reason === 'not-segment') return failure(400, '归属空间须为工程段。')
  if (ownership.reason === 'invalid-hierarchy') return failure(409, '工程段缺少有效的单体和线路归属。')
  return failure(409, '工程段不在线路的生效段序中。')
}
