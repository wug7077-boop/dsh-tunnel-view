/** 沿线长度的取值来源。 */
export type SegmentLengthSource = 'override' | 'spacing' | 'name' | 'default'

export interface SegmentLengthInfo {
  length: number
  source: SegmentLengthSource
  /** 诊断：相邻段距原值（离群时 = 被否决的值，供核对与警告引用） */
  spacing?: number
  /** 诊断：段下长条构件几何跨度（不参与排布） */
  geometrySpan?: number
  /** 补偿系数 = 段长 / 几何跨度（仅长条构件；> 1 表示需沿轴拉伸填满缺口） */
  stretch?: number
}

export interface V3 {
  x: number
  y: number
  z: number
}

/** 按段提供曲线位置与切线采样。 */
export interface BendSegmentCurve {
  segTagId: number
  /** 段长（沿曲线弧长，米） */
  length: number
  /** 段头端沿曲线的累计弧长（米） */
  s0: number
  /** 采样位置（首点 = 段头端，末点 = 段尾端） */
  samples: V3[]
  /** 采样点处的单位切线（与 samples 等长） */
  tangents: V3[]
}

export type PositioningSource = 'explicit' | 'legacy-offset-v1'

export type PositioningConflictCode =
  | 'anchor-unknown'
  | 'anchor-cycle'
  | 'duplicate-anchor'
  | 'segment-unknown'
  | 'segment-duplicate'
  | 'segment-missing'
  | 'segment-multi-owner'

export interface PositioningConflict {
  code: PositioningConflictCode
  message: string
  /** 冲突目标标签（实例/段） */
  tagId?: number
  /** 冲突引用的锚点标签 */
  anchorTagId?: number
  /** 冲突涉及的活动布局（线标签） */
  lineTagId?: number
}

/** 由参考点或锚点链解算出的定位。 */
export interface PositioningResolution {
  tagId: number
  ok: boolean
  source: PositioningSource
  offsetX: number
  offsetY: number
  offsetZ: number
  axis: string
  rotation: [number, number, number]
  /** 解析路径（自身 → 根）：显式锚点链或旧父链，供诊断与失效刷新比对 */
  anchorPath: number[]
  conflicts: PositioningConflict[]
}

/** 布局权威给出的成员与顺序。 */
export interface LayoutMembershipResult {
  lineTagId: number
  ok: boolean
  source: 'explicit' | 'derived'
  /** 权威段序；冲突时为空数组（禁止退回推导顺序） */
  segmentIds: number[]
  conflicts: PositioningConflict[]
}

export interface LinearBendConfig {
  mode: string
  params: Record<string, unknown>
  enabled: boolean
}
