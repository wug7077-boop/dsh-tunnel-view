import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { hasUsableMileage } from './chainage.js'
import { projectLinearSpans, type ProjectLinearSpanInput } from './linear-span.js'
import type { LineDirectoryEntry, TunnelLineSnapshots } from './linear-span-query.js'
import type { PositioningConflict, PositioningResolution, SegmentLengthSource } from './linear-span-input.js'
import { normalizeCalibration, type MileageConfig } from './mileage.js'
import type { ReferencePointRecord } from './reference-point.js'

interface Segment {
  tagId: number
  name: string
  length: number
  lengthSource: SegmentLengthSource
  positioning: PositioningResolution
  referencePoint?: ReferencePointRecord | null
}

interface StraightLineFile {
  schemaVersion: 1
  lineTagId: number
  name?: string
  segments: Segment[]
  mileage: MileageConfig
  layoutConflicts?: PositioningConflict[]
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

function straightLine(value: unknown): value is StraightLineFile {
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
    new Set(value.segments.map(entry => entry.tagId)).size === value.segments.length &&
    finite(threshold) && threshold >= 0 &&
    (value.mileage.calibration == null || normalizeCalibration(value.mileage.calibration) !== null)
  )
}

interface NamedLineSnapshot {
  name: string
  projectionInput: ProjectLinearSpanInput
  referencePoints: ReadonlyMap<number, ReferencePointRecord | null>
}

async function readLineSnapshot(file: string): Promise<NamedLineSnapshot> {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('线路快照必须配置为绝对路径')

  const content = await readFile(file, 'utf8')
  const data: unknown = JSON.parse(content)
  if (!straightLine(data)) throw new Error('线路快照格式无效，请核对版本、线段、参考点、布局冲突和里程标定')

  const { lineTagId, segments, mileage, layoutConflicts = [] } = data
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
    bendEnabled: false,
    mileage: { ...mileage, names: segmentNames },
    revision: createHash('sha256').update(content).digest('hex'),
  }
  const referencePoints = new Map<number, ReferencePointRecord | null>()
  for (const segment of segments) {
    if (segment.referencePoint !== undefined) referencePoints.set(segment.tagId, segment.referencePoint)
  }
  return { name: data.name?.trim() ?? `线路 #${lineTagId}`, projectionInput, referencePoints }
}

export async function loadLineSnapshots(files: readonly string[]): Promise<TunnelLineSnapshots> {
  const snapshots = new Map<number, NamedLineSnapshot>()
  for (const snapshot of await Promise.all(files.map(readLineSnapshot))) {
    const { lineTagId } = snapshot.projectionInput
    if (snapshots.has(lineTagId)) {
      throw new Error(`线路快照重复配置线路 #${lineTagId}`)
    }
    snapshots.set(lineTagId, snapshot)
  }
  return {
    read: id => snapshots.get(id)?.projectionInput ?? null,
    readReferencePoint: (lineTagId, tagId) => snapshots.get(lineTagId)?.referencePoints.get(tagId),
    list: () => Array.from(snapshots, ([lineTagId, { name, projectionInput }]): LineDirectoryEntry => {
      const line = projectLinearSpans(projectionInput)
      const status = !line.ok ? 'layout-conflict' : hasUsableMileage(line) ? 'ready' : 'mileage-unavailable'
      return { lineTagId, name, status }
    }).sort((left, right) => left.lineTagId - right.lineTagId),
  }
}
