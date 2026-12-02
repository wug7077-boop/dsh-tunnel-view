import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { hasUsableMileage } from './chainage.js'
import { projectLinearSpans, type LinearSpanCenterlineDto, type LinearSpanDiagnostic, type ProjectLinearSpanInput } from './linear-span.js'
import type { LineDirectoryEntry, TunnelLineSnapshots } from './linear-span-query.js'
import type { LinearBendConfig, PositioningConflict, PositioningResolution, SegmentLengthSource } from './linear-span-input.js'
import { normalizeCalibration, type MileageConfig } from './mileage.js'
import type { MileageConfigRow, MileageConfigStore } from './mileage-config-store.js'
import type { ReferencePointRecord } from './reference-point.js'

interface Segment {
  tagId: number
  name: string
  length: number
  lengthSource: SegmentLengthSource
  positioning: PositioningResolution
  referencePoint?: ReferencePointRecord | null
}

interface LineSnapshotFile {
  schemaVersion: 1
  lineTagId: number
  name?: string
  segments: Segment[]
  mileage: MileageConfig
  layoutConflicts?: PositioningConflict[]
  bend?: {
    config: LinearBendConfig | null
    centerline: LinearSpanCenterlineDto | null
    diagnostics: LinearSpanDiagnostic[]
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function referencePoint(value: unknown, tagId: unknown): value is ReferencePointRecord {
  return record(value) && Number.isSafeInteger(value.id) && value.tagId === tagId &&
    finite(value.offsetX) && finite(value.offsetY) && finite(value.offsetZ) &&
    (value.axis === null || typeof value.axis === 'string') &&
    typeof value.enabled === 'boolean' && Object.hasOwn(value, 'rotation') &&
    (value.anchorType == null || typeof value.anchorType === 'string') &&
    (value.anchorId == null || Number.isSafeInteger(value.anchorId)) &&
    (value.revision === undefined || Number.isSafeInteger(value.revision)) &&
    typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
}

function segment(value: unknown): value is Segment {
  if (!record(value) || !record(value.positioning)) return false
  const position = value.positioning
  return (
    Number.isSafeInteger(value.tagId) &&
    typeof value.name === 'string' &&
    finite(value.length) && value.length >= 0 &&
    ['override', 'spacing', 'name', 'default'].some(source => value.lengthSource === source) &&
    (value.referencePoint == null || referencePoint(value.referencePoint, value.tagId)) &&
    position.tagId === value.tagId && position.ok === true &&
    (position.source === 'explicit' || position.source === 'legacy-offset-v1') &&
    finite(position.offsetX) && finite(position.offsetY) && finite(position.offsetZ) &&
    typeof position.axis === 'string' &&
    Array.isArray(position.rotation) && position.rotation.length === 3 && position.rotation.every(finite) &&
    Array.isArray(position.anchorPath) && position.anchorPath.every(Number.isSafeInteger) &&
    Array.isArray(position.conflicts) && position.conflicts.length === 0
  )
}

const layoutConflictCodes = [
  'segment-unknown', 'segment-duplicate', 'segment-missing', 'segment-multi-owner',
] as const

function layoutConflict(value: unknown, lineTagId: unknown): value is PositioningConflict {
  return record(value) &&
    layoutConflictCodes.some(code => code === value.code) &&
    typeof value.message === 'string' && value.message.trim() !== '' &&
    (value.lineTagId === undefined || value.lineTagId === lineTagId) &&
    (value.tagId === undefined || Number.isSafeInteger(value.tagId))
}

function validBasis(value: unknown, lineTagId: unknown, firstTagId: unknown): boolean {
  if (value === null) return true
  if (!record(value)) return false
  const tagId = value.origin === 'line' ? lineTagId : value.origin === 'first-segment' ? firstTagId : undefined
  return tagId !== undefined && value.tagId === tagId && value.identity === `tag:${tagId}` &&
    finite(value.offsetX) && finite(value.offsetY) && finite(value.offsetZ) &&
    typeof value.axis === 'string' && (value.source === 'explicit' || value.source === 'legacy-offset-v1') &&
    Array.isArray(value.rotation) && value.rotation.length === 3 && value.rotation.every(finite)
}

function validBend(value: unknown, lineTagId: unknown, firstTagId: unknown): boolean {
  if (value === undefined) return true
  if (!record(value) || !Array.isArray(value.diagnostics)) return false
  const { config, centerline, diagnostics } = value
  if (config !== null &&
      (!record(config) || typeof config.enabled !== 'boolean' ||
        typeof config.mode !== 'string' || !config.mode.trim() || !record(config.params))) {
    return false
  }
  if (!config?.enabled) return centerline === null && diagnostics.length === 0

  if (centerline !== null &&
      (!record(centerline) || centerline.source !== 'bend-curve' ||
        !Array.isArray(centerline.points) || centerline.points.length === 0 ||
        centerline.sampleCount !== centerline.points.length ||
        !centerline.points.every(point => record(point) && finite(point.x) && finite(point.y) && finite(point.z)) ||
        !validBasis(centerline.offsetBasis, lineTagId, firstTagId))) {
    return false
  }
  return diagnostics.every(item => record(item) && typeof item.code === 'string' &&
    ['bend-params-unrecognized', 'bend-partial-coverage', 'bend-degenerate'].includes(item.code) &&
    typeof item.message === 'string' && item.message.trim() !== '' && item.tagId === lineTagId)
}

function isLineSnapshotFile(value: unknown): value is LineSnapshotFile {
  if (!record(value) || !record(value.mileage) || !record(value.mileage.thresholds)) return false
  const threshold = value.mileage.thresholds.mismatchMeters
  const conflicts = value.layoutConflicts
  if (conflicts !== undefined &&
      (!Array.isArray(conflicts) || !conflicts.every(conflict => layoutConflict(conflict, value.lineTagId)))) {
    return false
  }
  return (
    value.schemaVersion === 1 &&
    Number.isSafeInteger(value.lineTagId) &&
    (value.name === undefined || (typeof value.name === 'string' && value.name.trim() !== '')) &&
    Array.isArray(value.segments) && (value.segments.length > 0 || Boolean(conflicts?.length)) &&
    value.segments.every(segment) &&
    validBend(value.bend, value.lineTagId, value.segments[0]?.tagId) &&
    new Set(value.segments.map(entry => entry.tagId)).size === value.segments.length &&
    finite(threshold) && threshold >= 0 &&
    (value.mileage.calibration == null || normalizeCalibration(value.mileage.calibration) !== null)
  )
}

interface NamedLineSnapshot {
  name: string
  projectionInput: ProjectLinearSpanInput
  referencePoints: ReadonlyMap<number, ReferencePointRecord | null>
  bendConfig?: LinearBendConfig | null
}

async function readLineSnapshot(file: string): Promise<NamedLineSnapshot> {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('线路快照必须配置为绝对路径')

  const content = await readFile(file, 'utf8')
  const data: unknown = JSON.parse(content)
  if (!isLineSnapshotFile(data)) throw new Error('线路快照格式无效，请核对版本、线段、参考点、布局冲突、弯曲和里程标定')

  const { lineTagId, segments, mileage, layoutConflicts = [], bend } = data
  const order = segments.map(entry => entry.tagId)
  const segmentNames = new Map(segments.map(entry => [entry.tagId, entry.name]))
  const projectionInput: ProjectLinearSpanInput = {
    lineTagId,
    layout: 'active',
    membership: {
      lineTagId,
      ok: layoutConflicts.length === 0,
      source: 'explicit',
      segmentIds: layoutConflicts.length === 0 ? order : [],
      conflicts: layoutConflicts,
    },
    knownSegmentIds: order,
    segmentNames,
    lengths: new Map(segments.map(entry => [entry.tagId, { length: entry.length, source: entry.lengthSource }])),
    positioning: new Map(segments.map(entry => [entry.tagId, entry.positioning])),
    curves: new Map(),
    bendEnabled: bend?.config?.enabled ?? false,
    bendConfig: bend?.config,
    capturedBend: bend?.config?.enabled ? { centerline: bend.centerline, diagnostics: bend.diagnostics } : undefined,
    mileage: { ...mileage, names: segmentNames },
    revision: createHash('sha256').update(content).digest('hex'),
  }
  const referencePoints = new Map<number, ReferencePointRecord | null>()
  for (const segment of segments) {
    if (segment.referencePoint !== undefined) referencePoints.set(segment.tagId, segment.referencePoint)
  }
  return { name: data.name?.trim() ?? `线路 #${lineTagId}`, projectionInput, referencePoints, bendConfig: bend?.config }
}

export type LineBaseline = Pick<NamedLineSnapshot, 'name' | 'projectionInput'>

export function applyMileageOverride(input: ProjectLinearSpanInput, row: MileageConfigRow | null) {
  if (!row) return input
  return {
    ...input,
    mileage: {
      calibration: row.calibration,
      thresholds: { mismatchMeters: row.mismatchMeters },
      names: input.segmentNames ?? input.mileage?.names ?? new Map<number, string>(),
    },
    revision: createHash('sha256').update(`${input.revision}:mileage:${row.revision}:${row.updatedAt}`).digest('hex'),
  }
}

function directoryEntry(name: string, input: ProjectLinearSpanInput): LineDirectoryEntry {
  const line = projectLinearSpans(input)
  const status = !line.ok ? 'layout-conflict' : hasUsableMileage(line) ? 'ready' : 'mileage-unavailable'
  return { lineTagId: input.lineTagId, name, status }
}

export async function loadLineSnapshots(files: readonly string[], mileageStore?: Pick<MileageConfigStore, 'get'>) {
  const snapshots = new Map<number, NamedLineSnapshot>()
  for (const snapshot of await Promise.all(files.map(readLineSnapshot))) {
    const { lineTagId } = snapshot.projectionInput
    if (snapshots.has(lineTagId)) {
      throw new Error(`线路快照重复配置线路 #${lineTagId}`)
    }
    snapshots.set(lineTagId, snapshot)
  }
  const lines = Array.from(snapshots.values()).sort((left, right) =>
    left.projectionInput.lineTagId - right.projectionInput.lineTagId)
  const base = {
    readBaseline: (id: number): LineBaseline | null => snapshots.get(id) ?? null,
    readBendConfig: (id: number) => snapshots.get(id)?.bendConfig,
    readReferencePoint: (id: number, tagId: number) => snapshots.get(id)?.referencePoints.get(tagId),
  }
  if (!mileageStore) return {
    ...base,
    read: (id: number) => snapshots.get(id)?.projectionInput ?? null,
    list: () => lines.map(line => directoryEntry(line.name, line.projectionInput)),
  } satisfies TunnelLineSnapshots & typeof base

  const effective = async (line: NamedLineSnapshot) =>
    applyMileageOverride(line.projectionInput, await mileageStore.get(line.projectionInput.lineTagId))
  return {
    ...base,
    read: async (id: number) => {
      const line = snapshots.get(id)
      return line ? effective(line) : null
    },
    list: () => Promise.all(lines.map(async line => directoryEntry(line.name, await effective(line)))),
  } satisfies TunnelLineSnapshots & typeof base
}
