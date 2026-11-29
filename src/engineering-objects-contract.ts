import type {} from '@deepseek-ai/cordis'

export const engineeringObjectsService = 'tunnelEngineeringObjects'

export type EngineeringSpaceKind = 'tunnel' | 'line' | 'segment'
export interface EngineeringSpaceRef { kind: EngineeringSpaceKind; id: number }
export interface EngineeringPlacementRef { kind: 'placement'; id: number }
/** A space ID and a placement ID may have the same numeric value. */
export type EngineeringObjectRef = EngineeringSpaceRef | EngineeringPlacementRef

export interface EngineeringSpaceObject {
  ref: EngineeringSpaceRef
  name: string
}

type Vector = [number, number, number]
export type PlacementAnchor =
  | { kind: 'world'; position: Vector; rotation: Vector }
  | { kind: 'space'; spaceId: number; offset: Vector; rotation: Vector }
  | { kind: 'chainage'; lineId: number; metres: number; lateral: number; vertical: number; heading: number }

export type PendingOwnershipReason =
  'unassigned' | 'missing-space' | 'not-segment' | 'invalid-hierarchy' | 'segment-outside-layout'

export type PlacementOwnership =
  | { status: 'assigned'; segmentId: number }
  | { status: 'pending'; storedSpaceId: number | null; reason: PendingOwnershipReason }

export interface EngineeringPlacementObject {
  ref: EngineeringPlacementRef
  name: string
  modelId: number
  businessType: { kind: 'ordinary-model' } | { kind: 'meta-model'; metaModelId: number; name: string | null }
  ownership: PlacementOwnership
  anchor: PlacementAnchor | null
  revision: number
}

export type EngineeringObject = EngineeringSpaceObject | EngineeringPlacementObject
export interface EngineeringObjectDetail {
  object: EngineeringObject
  /** From the tunnel to the object's parent. Pending placements have an empty path. */
  ancestors: EngineeringSpaceObject[]
}

/** Body of PUT /twin/api/spaces/placements/:id when editing ownership and positioning. */
export interface PlacementAssignmentInput {
  spaceId: number | null
  anchor: PlacementAnchor | null
  expectRevision: number
}

export interface EngineeringObjects {
  listRoots(): Promise<EngineeringSpaceObject[]>
  /** All current Assembly identities, including placements pending ownership. */
  listObjects(): Promise<EngineeringObjectDetail[]>
  get(ref: EngineeringObjectRef): Promise<EngineeringObjectDetail>
  listMembers(ref: EngineeringObjectRef): Promise<EngineeringObject[]>
  expandPlacements(ref: EngineeringObjectRef): Promise<EngineeringPlacementObject[]>
  listPendingPlacements(): Promise<EngineeringPlacementObject[]>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelEngineeringObjects: EngineeringObjects
  }
}
