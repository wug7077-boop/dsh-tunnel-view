export type MileageAxis = 'x' | 'y' | 'z'

export type MileageDirection = 'positive' | 'negative'

export type MileageSource = 'design' | 'as-built' | 'surveyed' | 'derived-arc'

/** 以给定轴上的原点桩号和增长方向描述线性标定。所有距离以米计。 */
export interface MileageCalibration {
  axis: MileageAxis
  originAxisValue: number
  originChainage: number
  increasesToward: MileageDirection
  source: MileageSource
  revision: string
}

export interface MileageThresholds {
  mismatchMeters: number
}

export interface MileageRange {
  start: number
  end: number
  mid: number
  source: MileageSource
  revision: string
}

export interface MileageSegmentFact {
  tagId: number
  name: string | null
  positioning: { offsetX: number; offsetY: number; offsetZ: number } | null
  length: number | null
}

export type MileageDiagnosticCode =
  | 'mileage-source-absent'
  | 'mileage-name-unparsed'
  | 'mileage-gap'
  | 'mileage-mismatch'

export interface MileageDiagnostic {
  code: MileageDiagnosticCode
  message: string
  tagId?: number
  expected?: number
  actual?: number
  threshold?: number
  previous?: number
  next?: number
  gap?: number
}

export interface MileageConfig {
  calibration?: MileageCalibration | null
  thresholds: MileageThresholds
}

export interface ChainageParseResult {
  form: 'range' | 'mid'
  start: number | null
  end: number | null
  mid: number
}

const CHAINAGE_RANGE_PATTERN = /^([ZY])K(\d+)_(\d+)-(\d+)$/

const CHAINAGE_MID_SUFFIX_PATTERN = /[-_]([ZY])K(\d+)$/

/** 区间段名给出起终桩号，子标签后缀只给出中点。 */
export function parseChainageFromSegmentName(
  name: string | null | undefined,
): ChainageParseResult | null {
  const text = typeof name === 'string' ? name.trim() : ''
  if (!text) return null

  const range = CHAINAGE_RANGE_PATTERN.exec(text)
  if (range) {
    const km = Number(range[2])
    const start = km * 1000 + Number(range[3])
    const end = km * 1000 + Number(range[4])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
    return { form: 'range', start, end, mid: (start + end) / 2 }
  }

  const suffix = CHAINAGE_MID_SUFFIX_PATTERN.exec(text)
  if (suffix) {
    const mid = Number(suffix[2])
    if (!Number.isFinite(mid)) return null
    return { form: 'mid', start: null, end: null, mid }
  }

  return null
}

export interface DeriveSegmentMileageInput {
  calibration: MileageCalibration
  axisValue: number
  length: number
}

export function deriveSegmentMileage(input: DeriveSegmentMileageInput): MileageRange | null {
  const { calibration, axisValue, length } = input
  if (!Number.isFinite(axisValue) || !Number.isFinite(length) || length < 0) return null
  const sign = calibration.increasesToward === 'negative' ? -1 : 1
  const mid = calibration.originChainage + sign * (axisValue - calibration.originAxisValue)
  if (!Number.isFinite(mid)) return null
  return {
    start: mid - length / 2,
    end: mid + length / 2,
    mid,
    source: calibration.source,
    revision: calibration.revision,
  }
}

export interface BuildMileageInput {
  lineTagId: number
  calibration?: MileageCalibration | null
  thresholds: MileageThresholds
  segments: readonly MileageSegmentFact[]
}

export interface MileageAssessment {
  ranges: Array<MileageRange | null>
  diagnostics: MileageDiagnostic[]
}

const AXES: readonly MileageAxis[] = ['x', 'y', 'z']
const DIRECTIONS: readonly MileageDirection[] = ['positive', 'negative']
const SOURCES: readonly MileageSource[] = ['design', 'as-built', 'surveyed', 'derived-arc']

export function normalizeCalibration(raw: unknown): MileageCalibration | null {
  if (!raw || typeof raw !== 'object') return null
  const { axis, originAxisValue, originChainage, increasesToward, source, revision } = raw as MileageCalibration
  if (!AXES.includes(axis)) return null
  if (!Number.isFinite(originAxisValue) || !Number.isFinite(originChainage)) return null
  if (!DIRECTIONS.includes(increasesToward)) return null
  if (!SOURCES.includes(source)) return null
  if (typeof revision !== 'string' || revision.trim() === '') return null
  return { axis, originAxisValue, originChainage, increasesToward, source, revision }
}

export class MileageValidationError extends Error {}

export interface MileageConfigDraft {
  calibration: MileageCalibration | null
  thresholds: MileageThresholds
}

export interface MileageConfigWrite extends MileageConfigDraft {
  expectRevision: number
}

function exactFields(raw: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).length !== keys.length || keys.some(key => !Object.hasOwn(raw, key))) {
    throw new MileageValidationError(field + ' 须且仅可包含 ' + keys.join('、') + '。')
  }
  return raw as Record<string, unknown>
}

export function parseMileageExpectRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new MileageValidationError('expectRevision 须为非负安全整数。')
  }
  return raw
}

function parseDraftFields({ calibration, thresholds }: Record<string, unknown>): MileageConfigDraft {
  const { mismatchMeters } = exactFields(thresholds, 'thresholds', ['mismatchMeters'])
  if (typeof mismatchMeters !== 'number' || !Number.isFinite(mismatchMeters) || mismatchMeters < 0) {
    throw new MileageValidationError('mismatchMeters 须为非负有限数。')
  }
  if (calibration === null) return { calibration, thresholds: { mismatchMeters } }
  exactFields(calibration, 'calibration', ['axis', 'originAxisValue', 'originChainage', 'increasesToward', 'source', 'revision'])
  const parsed = normalizeCalibration(calibration)
  if (!parsed) throw new MileageValidationError('标定轴、方向、来源、原点数值或版本无效。')
  return { calibration: parsed, thresholds: { mismatchMeters } }
}

export function validateMileageConfigDraft(raw: unknown): MileageConfigDraft {
  return parseDraftFields(exactFields(raw, '试算请求', ['calibration', 'thresholds']))
}

export function validateMileageConfigWrite(raw: unknown): MileageConfigWrite {
  const value = exactFields(raw, '保存请求', ['calibration', 'thresholds', 'expectRevision'])
  return { ...parseDraftFields(value), expectRevision: parseMileageExpectRevision(value.expectRevision) }
}

function axisValueOf(axis: MileageAxis, fact: MileageSegmentFact): number | null {
  const positioning = fact.positioning
  if (!positioning) return null
  const value =
    axis === 'x' ? positioning.offsetX : axis === 'y' ? positioning.offsetY : positioning.offsetZ
  return Number.isFinite(value) ? value : null
}

/** 按输入段序返回区间。缺口只在相邻且可推导的两段之间计算。 */
export function buildMileageDiagnostics(input: BuildMileageInput): MileageAssessment {
  const { segments } = input
  const calibration = normalizeCalibration(input.calibration)

  if (!calibration) {
    return {
      ranges: segments.map(() => null),
      diagnostics: [
        {
          code: 'mileage-source-absent',
          tagId: input.lineTagId,
          message:
            `线 #${input.lineTagId} 无可用里程标定（Config.mileage.calibration 缺失/不完整）` +
            `，逐段里程显式缺省为 null（不补零、不以段长累加值冒充）`,
        },
      ],
    }
  }
  const configured = input.thresholds?.mismatchMeters
  const threshold =
    typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
      ? configured
      : 0

  const ranges: Array<MileageRange | null> = []
  const unparsed: MileageDiagnostic[] = []
  const mismatches: MileageDiagnostic[] = []

  for (const fact of segments) {
    const parsed = parseChainageFromSegmentName(fact.name)
    if (!parsed) {
      ranges.push(null)
      unparsed.push({
        code: 'mileage-name-unparsed',
        tagId: fact.tagId,
        message:
          `段 #${fact.tagId}${fact.name ? `（${fact.name}）` : ''} 段名不可解析为桩号` +
          `（形态 ZK6_690-700 / …-ZK6695），该段里程显式缺省为 null（不猜、不补零）`,
      })
      continue
    }

    const axisValue = axisValueOf(calibration.axis, fact)
    const range =
      axisValue == null || fact.length == null
        ? null
        : deriveSegmentMileage({ calibration, axisValue, length: fact.length })
    ranges.push(range)

    if (range) {
      const diff = Math.abs(range.mid - parsed.mid)
      if (diff > threshold) {
        mismatches.push({
          code: 'mileage-mismatch',
          tagId: fact.tagId,
          expected: parsed.mid,
          actual: range.mid,
          threshold,
          message:
            `段 #${fact.tagId}（${fact.name}）派生里程中点 ${range.mid} 与段名编码中点 ` +
            `${parsed.mid} 偏差 ${diff} m > 阈值 ${threshold} m（诊断不等于失败：该段仍返回派生值；` +
            `请核对标定或段参考点偏移）`,
        })
      }
    }
  }
  const gaps: MileageDiagnostic[] = []
  for (let i = 1; i < segments.length; i++) {
    const previous = ranges[i - 1]
    const current = ranges[i]
    if (!previous || !current) continue
    const lo = Math.max(previous.start, current.start)
    const hi = Math.min(previous.end, current.end)
    const gap = lo - hi
    if (gap > threshold) {
      gaps.push({
        code: 'mileage-gap',
        tagId: segments[i].tagId,
        previous: hi,
        next: lo,
        gap,
        message:
          `段 #${segments[i - 1].tagId} 区间 [${previous.start}, ${previous.end}] 与段 ` +
          `#${segments[i].tagId} 区间 [${current.start}, ${current.end}] 不连续` +
          `（缺口 ${hi} → ${lo}，缺口长 ${gap} m > 阈值 ${threshold} m）；` +
          `两段里程仍各自返回（不置 null、不补零）`,
      })
    }
  }

  return { ranges, diagnostics: [...unparsed, ...gaps, ...mismatches] }
}
