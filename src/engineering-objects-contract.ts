import type {} from '@deepseek-ai/cordis'

export const engineeringObjectsService = 'tunnelEngineeringObjects'
export const engineeringBusinessService = 'tunnelEngineeringBusiness'
export const engineeringBusinessPath = '/twin/api/business-objects'
export const assemblyGroupingsPath = '/twin/api/assembly-groupings'

/** 动态装配分组。最后一层是设备层，设备挂在倒数第二层的节点下。 */
export interface AssemblyGroupingNode {
  /** 跨编辑稳定的全局编号，节点改名、移动后仍沿用。 */
  id: number
  parentId: number | null
  name: string
  /** 只有倒数第二层的节点可持设备，元素为摆放 ID。 */
  devices: number[]
}

export interface AssemblyGrouping {
  id: number
  name: string
  /** 至少两层，最后一层是设备层。 */
  levels: string[]
  nodes: AssemblyGroupingNode[]
  revision: number
}

/** 新节点用负数或零临时编号，父节点可指向它；提交时由服务端换成全局编号。 */
export type AssemblyGroupingNodeInput = Omit<AssemblyGroupingNode, 'id'> & { id?: number }
export type AssemblyGroupingInput =
  Omit<AssemblyGrouping, 'id' | 'revision' | 'nodes'> & { nodes: AssemblyGroupingNodeInput[]; expectRevision?: number }
export interface AssemblyGroupingDevice {
  id: number
  name: string
  missing: boolean
}
/** GET /:id 的详情：deepest 为已展开的节点树，devices 为摆放解析结果。 */
export interface AssemblyGroupingDetail extends AssemblyGrouping {
  nodes: Array<AssemblyGroupingNode & { children?: AssemblyGroupingDetail['nodes'] }>
  devices: AssemblyGroupingDevice[]
}

export type EngineeringAssemblyChange = { kind: 'space' } | { kind: 'business'; placementId?: number } | { kind: 'grouping' }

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
  /** True when the associated meta-model is marked as decoration. */
  isDecorative?: boolean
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
  /** 编辑分组时一次读出全部层级与摆放，避免逐台请求。 */
  listGroupingObjects(): Promise<EngineeringObjectDetail[]>
  get(ref: EngineeringObjectRef): Promise<EngineeringObjectDetail>
  listMembers(ref: EngineeringObjectRef): Promise<EngineeringObject[]>
  expandPlacements(ref: EngineeringObjectRef): Promise<EngineeringPlacementObject[]>
  listPendingPlacements(): Promise<EngineeringPlacementObject[]>
}

type BusinessSpaceTypeRef = { kind: 'space'; spaceKind: EngineeringSpaceKind }
type BusinessMetaModelTypeRef = { kind: 'meta-model'; metaModelId: number }
type BusinessCatalogTypeRef = { kind: 'catalog'; id: number }

export type BusinessTypeRef = BusinessSpaceTypeRef | BusinessMetaModelTypeRef | BusinessCatalogTypeRef
/** source 标记类型目录里由数据字典同步来的条目，便于界面分组。 */
export type BusinessCatalogType = BusinessCatalogTypeRef & { name: string; source?: 'dictionary' }
export type BusinessTypeSummary =
  | (BusinessSpaceTypeRef & { name: string })
  | (BusinessMetaModelTypeRef & { name: string | null })
  | BusinessCatalogType

export function businessTypeKey(type: BusinessTypeRef): string {
  switch (type.kind) {
    case 'space': return 'space:' + type.spaceKind
    case 'meta-model': return 'meta-model:' + type.metaModelId
    case 'catalog': return 'catalog:' + type.id
  }
}

export interface PlacementBusinessTypeInput {
  typeId: number
  expectRevision: number
}

export interface BusinessBindingSummary {
  object: EngineeringObjectRef
  objectName: string
  business: { id: string; name: string }
  status: 'bound' | 'invalid'
}

export interface EngineeringBusinessSummary {
  object: EngineeringObjectRef
  businessType: BusinessTypeSummary | null
  binding: BusinessBindingSummary | null
  /** The ordinary placement's type selection revision. Starts at 0 until classified. */
  typeRevision?: number
}

export interface BusinessInstanceSummary {
  id: string
  name: string
  businessType: BusinessTypeSummary
  binding: BusinessBindingSummary | null
  revision: number
}

export interface BusinessDocument {
  title: string
  /** An HTTP(S) link or an opaque reference to an existing file. */
  reference: string
}

export interface BusinessInstance extends BusinessInstanceSummary {
  status: { text: string; updatedAt: string } | null
  documents: BusinessDocument[]
}

export interface BusinessCreateInput {
  object: EngineeringObjectRef
  name: string
}

export interface BusinessBindingInput {
  object: EngineeringObjectRef | null
  expectRevision: number
}

export interface BusinessInstanceUpdate {
  expectRevision: number
  status?: string | null
  documents?: BusinessDocument[]
}

export type BusinessWriteReceipt = Pick<BusinessInstance, 'id' | 'revision'>

/** DELETE /twin/api/business-objects/:id 的请求体；修订必须与当前值一致。 */
export interface BusinessDeleteInput {
  expectRevision: number
}

export type BusinessDeleteReceipt = Pick<BusinessInstance, 'id'>

export interface EngineeringBusiness {
  listSummaries(refs: EngineeringObjectRef[]): Promise<EngineeringBusinessSummary[]>
  listInstances(type?: EngineeringSpaceKind | BusinessTypeRef): Promise<BusinessInstanceSummary[]>
  getInstance(id: string): Promise<BusinessInstance>
  /** Notifications are emitted by this host after a successful commit. Read current data when subscribing. */
  subscribe(listener: (change: EngineeringAssemblyChange) => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelEngineeringObjects: EngineeringObjects
    tunnelEngineeringBusiness: EngineeringBusiness
  }
}
