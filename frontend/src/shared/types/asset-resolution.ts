import type { VersionResourceRef } from './asset-resource'

export type AssetAssignmentMode = 'direct-v2' | 'legacy-unknown' | 'instance-managed' | 'unknown'

export type AssetBindingRelation =
  'explicit' | 'direct' | 'inherited' | 'legacy-unknown' | 'unknown'

export type AssetResolutionStage =
  'resolver' | 'subject' | 'mesh' | 'resource-proof' | 'resource-load'

export interface AssetResolutionFilter {
  stage: AssetResolutionStage
  outcome: 'included' | 'filtered' | 'blocked'
  code: string
  reason: string
}

export interface AssetResolutionMeshNode {
  meshNodeId: number
  nodePath: string
}

/** 当前运行图中的网格范围快照，resource 明确限定该范围对应的版本。 */
export interface AssetResolutionMeshRange {
  modelId: number
  resource: VersionResourceRef
  included: readonly AssetResolutionMeshNode[]
  excluded: readonly AssetResolutionMeshNode[]
}

export interface AssetProvenance {
  /** 来源、模型与资源的诊断键；不是持久引用 ID。 */
  key: string
  sourceKind: 'model-ref' | 'tag-ref' | 'instance-mesh-ref'
  sourceRefId?: string
  modelRefId?: string
  modelId: number
  role?: string
  assignmentMode: AssetAssignmentMode
  directTagIds: readonly number[] | null
  matchedTagIds: readonly number[]
  ruleTagIds: readonly number[]
  bindingRelation: AssetBindingRelation
  resource: VersionResourceRef
  versionPolicy: 'current' | 'pinned'
  filters: AssetResolutionFilter[]
  /** 实例meshRef来源在当前slot内的诊断目标键，不是持久引用身份。 */
  sourceTargetKey?: string
  /** 实例meshRef解析出的持久网格和权威路径。 */
  meshNodes?: readonly AssetResolutionMeshNode[]
}

export interface AssetResolutionTagTree {
  state: 'ready' | 'unavailable'
  key: string | null
  parents: readonly (readonly [number, number | null])[]
}

export interface AssetResolutionProblem {
  code: string
  severity: 'error' | 'incomplete' | 'info'
  stage: AssetResolutionStage
  reason: string
  field: string
  modelId?: number
  sourceRefId?: string
  sourceTargetKey?: string
}

export interface AssetResolutionReceipt {
  context: 'draft' | 'runtime-instance'
  containerId: string
  revision: number
  slotId?: string
  viewId?: string
  status: 'resolving' | 'ready' | 'error' | 'unavailable'
  provenance: AssetProvenance[]
  issues: AssetResolutionProblem[]
  tagTree: AssetResolutionTagTree
  meshRanges: AssetResolutionMeshRange[]
}
