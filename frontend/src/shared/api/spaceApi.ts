import { apiClient } from '@shared/api/client'
import type { TagWithCount } from '@shared/types'
import type { PlacementOwnership } from '../../../../src/engineering-objects-contract'

export type Kind = 'tunnel' | 'line' | 'segment'
export type Vector = [number, number, number]
export type Anchor =
  | { kind: 'world'; position: Vector; rotation: Vector }
  | { kind: 'space'; spaceId: number; offset: Vector; rotation: Vector }
  | { kind: 'chainage'; lineId: number; metres: number | string; lateral: number; vertical: number; heading: number }

export function parseVector(value: string | undefined): Vector {
  const pieces = (value ?? '').split(/[,，]/).map(text => text.trim())
  if (pieces.length !== 3 || pieces.some(text => !text || !Number.isFinite(Number(text)))) {
    throw new Error('请用逗号分隔三个有效数字。')
  }
  return pieces.map(Number) as Vector
}
export type Space = TagWithCount & { kind: Kind; revision: number; parentId: number | null; reference?: { position: Vector; rotation: Vector } }
export interface Placement {
  id: number; name: string; modelId: number; metaModelId?: number; spaceId: number | null; revision: number
  ownership: PlacementOwnership
  assetVersionId?: number; anchor: Anchor | null; path: Space[]
  positioning: { status: string; position?: Vector; message?: string; candidateSegmentIds?: number[] }
  resource: { id: number; version: string; meshCount: number } | null
  model: { name: string; id: number }
  mesh?: { status: 'resolved' | 'stale'; nodePath: string }
}
export interface SpaceDetail {
  space: Space; path: Space[]; children: Space[]; placements: Placement[]
  segment?: { mileage: { start: number; end: number; mid: number; source: string } | null; positioning: {
    offsetX: number; offsetY: number; offsetZ: number; source: string; anchorPath: number[]
  } }
  referencePoint?: { offsetX: number; offsetY: number; offsetZ: number; axis: string | null } | null
}

type Envelope<T> = { data: T }
const prefix = '/spaces'
export const spaceApi = {
  list: () => apiClient.get<Envelope<Space[]>>(prefix),
  detail: (id: number) => apiClient.get<Envelope<SpaceDetail>>(prefix + '/' + id),
  seed: () => apiClient.post<Envelope<{ spaces: number }>>(prefix + '/import'),
  save: (body: Record<string, unknown>, id?: number) =>
    id === undefined ? apiClient.post(prefix, body) : apiClient.put(prefix + '/' + id, body),
  remove: (row: Space) => apiClient.delete(prefix + '/' + row.id, { data: { expectRevision: row.revision } }),
  pending: () => apiClient.get<Envelope<Placement[]>>(prefix + '/placements?pending=true'),
  savePlacement: (body: Record<string, unknown>, id?: number) => id === undefined
    ? apiClient.post<Envelope<Placement>>(prefix + '/placements', body)
    : apiClient.put<Envelope<Placement>>(prefix + '/placements/' + id, body),
  removePlacement: (row: Placement) =>
    apiClient.delete(prefix + '/placements/' + row.id, { data: { expectRevision: row.revision } }),
  placement: (id: number) => apiClient.get<Envelope<Placement>>(prefix + '/placements/' + id),
  locate: (id: number, versionId: number, meshPath: string) => apiClient.get<Envelope<Placement>>(
    prefix + '/placements/' + id, { params: { versionId, meshPath } }),
}
