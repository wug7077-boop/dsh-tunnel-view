import {
  buildMileageDiagnostics,
  type MileageConfig,
  type MileageDiagnosticCode,
  type MileageRange,
  type MileageSegmentFact,
} from './mileage.js'
import type {
  BendSegmentCurve,
  LayoutMembershipResult,
  PositioningConflict,
  PositioningResolution,
  SegmentLengthInfo,
} from './linear-span-input.js'

export type LinearSpanOrderSource = 'explicit' | 'derived' | 'none'

export type LinearSpanSource = 'chain-linear' | 'none'

export type LinearSpanDiagnosticCode =
  | 'layout-absent'
  | 'layout-disabled'
  | 'layout-params-legacy'
  | 'bend-partial-coverage'
  | 'bend-degenerate'
  | 'bend-params-unrecognized'
  | MileageDiagnosticCode

export interface LinearSpanDiagnostic {
  code: LinearSpanDiagnosticCode
  message: string
  tagId?: number
  coveredSegments?: number
  totalSegments?: number
  keys?: string[]
  expected?: number
  actual?: number
  threshold?: number
  previous?: number
  next?: number
  gap?: number
}

/** 线性距离以整条线首段为原点，工程桩号由里程标定推导，单位均为米。 */
export interface TagLinearSpanDto {
  tagId: number
  identity: string
  linearStart: number | null
  linearEnd: number | null
  spanSource: LinearSpanSource
  positioning: PositioningResolution
  mileage: MileageRange | null
}

export interface LinearOffsetBasis {
  tagId: number
  identity: string
  offsetX: number
  offsetY: number
  offsetZ: number
  axis: string
  rotation: [number, number, number]
  source: PositioningResolution['source']
  origin: 'line' | 'first-segment'
}

export interface LinearSpanCenterlineDto {
  source: 'bend-curve'
  points: Array<{ x: number; y: number; z: number }>
  sampleCount: number
  offsetBasis: LinearOffsetBasis | null
}

export interface LinearSpanPayloadDto {
  lineTagId: number
  identity: string
  ok: boolean
  order: number[]
  orderSource: LinearSpanOrderSource
  spans: TagLinearSpanDto[]
  lengths: Record<number, { length: number; source: SegmentLengthInfo['source'] }>
  centerline: LinearSpanCenterlineDto | null
  conflicts: PositioningConflict[]
  diagnostics: LinearSpanDiagnostic[]
  revision: string
}

/** 由调用方组装的单次输入快照。 */
export interface ProjectLinearSpanInput {
  lineTagId: number
  /** 布局状态由布局记录决定。 */
  layout: 'absent' | 'disabled' | 'active'
  /** 活动布局的有序成员及已检测的冲突。 */
  membership: LayoutMembershipResult | null
  knownSegmentIds: number[]
  segmentNames?: ReadonlyMap<number, string>
  lengths: Map<number, SegmentLengthInfo>
  curves: Map<number, BendSegmentCurve>
  positioning: Map<number, PositioningResolution>
  /** 持有自身定位声明或参考点记录的标签。 */
  ownBasis?: ReadonlySet<number>
  capturedBend?: { centerline: LinearSpanCenterlineDto | null; diagnostics: LinearSpanDiagnostic[] }
  bendConfig?: { mode: string; params: Record<string, unknown> } | null
  /** 显式关闭时跳过弯曲诊断，缺省时按有无弯曲配置判断。 */
  bendEnabled?: boolean
  /** 缺省时跳过里程诊断，显式传入 null 时报告标定缺失。 */
  mileage?: MileageProjectionInput | null
  revision: string
}

export interface MileageProjectionInput extends MileageConfig {
  names: ReadonlyMap<number, string>
}

export function tagIdentity(tagId: number): string {
  return `tag:${tagId}`
}

/** 旧弯曲配置里的布局字段，仍用于检测残留配置。 */
export const LEGACY_LAYOUT_PARAM_KEYS: readonly string[] = ['segOrder', 'segMembers', 'segLengths']

export const BEND_COMMON_PARAM_KEYS: readonly string[] = []

export const BEND_PARAM_KEYS_BY_MODE: Record<string, readonly string[]> = {
  bend: ['bendDegrees'],
  radius: ['radiusMeters'],
  points: ['points'],
  endpoints: [
    'headSegTagId',
    'tailSegTagId',
    'sagittaMeters',
    'tailOffsetMeters',
    'autoSagitta',
    'curveShape',
    'swayMeters',
    'swayAxis',
    'autoSway',
    'stretchCompensation',
  ],
  s: [
    'headSegTagId',
    'tailSegTagId',
    'swayMeters',
    'swayAxis',
    'autoSway',
    'arcSegments',
    'stretchCompensation',
  ],
}

export function unrecognizedBendParamKeys(
  mode: string,
  params: Record<string, unknown> | null | undefined,
): string[] {
  if (!params) return []
  const known = new Set<string>([
    ...BEND_COMMON_PARAM_KEYS,
    ...(BEND_PARAM_KEYS_BY_MODE[mode] ?? []),
  ])
  return (
    Object.keys(params)
      .filter(key => !known.has(key) && !LEGACY_LAYOUT_PARAM_KEYS.includes(key))
      .sort()
  )
}

export function legacyLayoutParamKeys(
  params: Record<string, unknown> | null | undefined,
): string[] {
  if (!params) return []
  return LEGACY_LAYOUT_PARAM_KEYS.filter(key =>
    Object.prototype.hasOwnProperty.call(params, key),
  ).sort()
}

export const BEND_DEGENERATE_EPS = 1e-6

/** 采样点与首末点连线近似共线时，视为未产生有效弯曲。 */
export function isBendDegenerate(
  points: ReadonlyArray<{ x: number; y: number; z: number }>,
): boolean {
  if (points.length < 3) return false
  const a = points[0]
  const b = points[points.length - 1]
  let ux = b.x - a.x
  let uy = b.y - a.y
  let uz = b.z - a.z
  const chord = Math.hypot(ux, uy, uz)
  if (chord < 1e-9) return false
  ux /= chord
  uy /= chord
  uz /= chord
  let maxDeviation = 0
  for (const p of points) {
    const wx = p.x - a.x
    const wy = p.y - a.y
    const wz = p.z - a.z
    const proj = wx * ux + wy * uy + wz * uz
    maxDeviation = Math.max(
      maxDeviation,
      Math.hypot(wx - proj * ux, wy - proj * uy, wz - proj * uz),
    )
  }
  return maxDeviation < BEND_DEGENERATE_EPS
}

/** 优先使用线标签自身定位，其次取首段自身定位。 */
function resolveOffsetBasis(
  input: ProjectLinearSpanInput,
  order: readonly number[],
): LinearOffsetBasis | null {
  const usable = (tagId: number): PositioningResolution | null => {
    const resolution = input.positioning.get(tagId)
    if (!resolution || !resolution.ok) return null
    if (!input.ownBasis?.has(tagId)) return null
    return resolution
  }
  const basisOf = (
    tagId: number,
    resolution: PositioningResolution,
    origin: LinearOffsetBasis['origin'],
  ): LinearOffsetBasis => ({
    tagId,
    identity: tagIdentity(tagId),
    offsetX: resolution.offsetX,
    offsetY: resolution.offsetY,
    offsetZ: resolution.offsetZ,
    axis: resolution.axis,
    rotation: [resolution.rotation[0], resolution.rotation[1], resolution.rotation[2]],
    source: resolution.source,
    origin,
  })

  const lineResolution = usable(input.lineTagId)
  if (lineResolution) return basisOf(input.lineTagId, lineResolution, 'line')
  const first = order.length ? usable(order[0]) : null
  if (first) return basisOf(order[0], first, 'first-segment')
  return null
}

function spanOf(
  input: ProjectLinearSpanInput,
  tagId: number,
  linearStart: number | null,
  linearEnd: number | null,
  spanSource: LinearSpanSource,
  mileage: MileageRange | null,
): TagLinearSpanDto {
  return {
    tagId,
    identity: tagIdentity(tagId),
    linearStart,
    linearEnd,
    spanSource,
    positioning: input.positioning.get(tagId) ?? {
      tagId,
      ok: false,
      source: 'legacy-offset-v1',
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      axis: 'z',
      rotation: [0, 0, 0],
      anchorPath: [],
      conflicts: [
        {
          code: 'anchor-unknown',
          tagId,
          message: `标签 #${tagId} 无定位解析结果（定位权威不可用；不伪造零偏移）`,
        },
      ],
    },
    mileage,
  }
}

function assessMileage(
  input: ProjectLinearSpanInput,
  order: readonly number[],
): { ranges: Array<MileageRange | null>; diagnostics: LinearSpanDiagnostic[] } {
  const mileage = input.mileage
  if (mileage === undefined) {
    return { ranges: order.map(() => null), diagnostics: [] }
  }
  const segments: MileageSegmentFact[] = order.map(tagId => {
    const resolution = input.positioning.get(tagId)
    return {
      tagId,
      name: mileage?.names.get(tagId) ?? null,
      positioning:
        resolution && resolution.ok
          ? {
              offsetX: resolution.offsetX,
              offsetY: resolution.offsetY,
              offsetZ: resolution.offsetZ,
            }
          : null,
      length: input.lengths.get(tagId)?.length ?? null,
    }
  })
  const assessment = buildMileageDiagnostics({
    lineTagId: input.lineTagId,
    calibration: mileage?.calibration ?? null,
    thresholds: mileage?.thresholds ?? { mismatchMeters: 0 },
    segments,
  })
  return { ranges: assessment.ranges, diagnostics: assessment.diagnostics }
}

function legacyLayoutDiagnostic(input: ProjectLinearSpanInput): LinearSpanDiagnostic | null {
  const keys = legacyLayoutParamKeys(input.bendConfig?.params)
  if (!keys.length) return null
  return {
    code: 'layout-params-legacy',
    tagId: input.lineTagId,
    keys,
    message:
      `线 #${input.lineTagId} 弯曲 params 中仍存在旧布局键：${keys.join('、')}` +
      `（段序/段长已迁至布局域 SegmentLayout，这些键已不再被读取；物理值保留仅为可回滚。` +
      `请用 tw_segment_layout_* 或「段布局」页维护）`,
  }
}

function activeDiagnostics(
  input: ProjectLinearSpanInput,
  order: readonly number[],
  points: Array<{ x: number; y: number; z: number }>,
): LinearSpanDiagnostic[] {
  const diagnostics: LinearSpanDiagnostic[] = []
  const bendParticipates = input.bendEnabled ?? input.bendConfig != null

  if (bendParticipates && input.bendConfig) {
    const unused = unrecognizedBendParamKeys(input.bendConfig.mode, input.bendConfig.params)
    if (unused.length) {
      diagnostics.push({
        code: 'bend-params-unrecognized',
        tagId: input.lineTagId,
        keys: unused,
        message:
          `线 #${input.lineTagId} 弯曲参数键未被驱动模式 ${input.bendConfig.mode} 读取：` +
          `${unused.join('、')}（填错键今天静默无效；各驱动有效键见 tw_linear_bend_preview 参数说明）`,
      })
    }
  }

  const coveredSegments = order.filter(
    tagId => (input.curves.get(tagId)?.samples.length ?? 0) > 0,
  ).length
  if (bendParticipates && coveredSegments < order.length) {
    diagnostics.push({
      code: 'bend-partial-coverage',
      tagId: input.lineTagId,
      coveredSegments,
      totalSegments: order.length,
      message:
        `线 #${input.lineTagId} 弯曲层覆盖不全：${coveredSegments}/${order.length} 段有曲线采样` +
        `（其余 ${order.length - coveredSegments} 段无曲线，保持偏移层姿态、不进入中心线）`,
    })
  }

  if (bendParticipates && coveredSegments > 0 && isBendDegenerate(points)) {
    diagnostics.push({
      code: 'bend-degenerate',
      tagId: input.lineTagId,
      message:
        `线 #${input.lineTagId} 弯曲层已启用但实际未产生弯曲（中心线采样点共线，最大垂距 < ` +
        `${BEND_DEGENERATE_EPS}m）：段姿态与偏移层一致，配置未改变几何`,
    })
  }

  return diagnostics
}

export function effectiveSegmentOrder(input: ProjectLinearSpanInput): readonly number[] {
  return input.layout === 'active' && input.membership?.ok ? input.membership.segmentIds : []
}

/** 按布局段序汇总距离、定位、里程和曲线采样。 */
export function projectLinearSpans(input: ProjectLinearSpanInput): LinearSpanPayloadDto {
  const identity = tagIdentity(input.lineTagId)
  const membership = input.membership

  if (input.layout === 'active' && membership && !membership.ok) {
    return {
      lineTagId: input.lineTagId,
      identity,
      ok: false,
      order: [],
      orderSource: membership.source,
      spans: [],
      lengths: {},
      centerline: null,
      conflicts: membership.conflicts,
      diagnostics: [],
      revision: input.revision,
    }
  }

  const order = effectiveSegmentOrder(input)
  if (order.length === 0) {
    const disabled = input.layout === 'disabled'
    const reason =
      input.layout === 'absent'
        ? '无布局行（SegmentLayout 无记录）'
        : disabled
          ? '布局行存在但未启用（启用状态 false）'
          : '活动布局未纳入任何段'
    const legacy = legacyLayoutDiagnostic(input)
    const mileage = assessMileage(input, [])
    return {
      lineTagId: input.lineTagId,
      identity,
      ok: true,
      order: [],
      orderSource: 'none',
      spans: input.knownSegmentIds.map(tagId => spanOf(input, tagId, null, null, 'none', null)),
      lengths: {},
      centerline: null,
      conflicts: [],
      diagnostics: [
        {
          code: disabled ? 'layout-disabled' : 'layout-absent',
          tagId: input.lineTagId,
          message:
            `线 #${input.lineTagId} ${reason}：逐段线性范围显式缺省为 null` +
            `（不回零、不回退旧表/旧 DTO；布局存在性由 SegmentLayout 决定，与弯曲开关无关）`,
        },
        ...(legacy ? [legacy] : []),
        ...mileage.diagnostics,
      ],
      revision: input.revision,
    }
  }

  const mileage = assessMileage(input, order)
  const spans: TagLinearSpanDto[] = []
  const lengths: LinearSpanPayloadDto['lengths'] = {}
  let cursor = 0
  for (let i = 0; i < order.length; i++) {
    const tagId = order[i]
    const info = input.lengths.get(tagId)
    if (!info) {
      spans.push(spanOf(input, tagId, null, null, 'none', mileage.ranges[i] ?? null))
      continue
    }
    const linearStart = cursor
    const linearEnd = cursor + info.length
    cursor = linearEnd
    lengths[tagId] = { length: info.length, source: info.source }
    spans.push(
      spanOf(input, tagId, linearStart, linearEnd, 'chain-linear', mileage.ranges[i] ?? null),
    )
  }

  const points = order
    .flatMap(tagId => input.curves.get(tagId)?.samples ?? [])
    .map(p => ({ x: p.x, y: p.y, z: p.z }))
  const legacy = legacyLayoutDiagnostic(input)

  return {
    lineTagId: input.lineTagId,
    identity,
    ok: true,
    order: [...order],
    orderSource: membership ? membership.source : 'none',
    spans,
    lengths,
    centerline: input.capturedBend ? input.capturedBend.centerline : points.length
      ? {
          source: 'bend-curve',
          points,
          sampleCount: points.length,
          offsetBasis: resolveOffsetBasis(input, order),
        }
      : null,
    conflicts: [],
    diagnostics: [
      ...(input.capturedBend?.diagnostics ?? activeDiagnostics(input, order, points)),
      ...(legacy ? [legacy] : []),
      ...mileage.diagnostics,
    ],
    revision: input.revision,
  }
}
