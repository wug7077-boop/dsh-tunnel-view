import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectLinearSpans } from '../dist/linear-span.js'

function position(tagId, offsetZ) {
  return {
    tagId,
    ok: true,
    source: 'explicit',
    offsetX: 0,
    offsetY: 0,
    offsetZ,
    axis: 'z',
    rotation: [0, 0, 0],
    anchorPath: [tagId],
    conflicts: [],
  }
}

function snapshot(overrides = {}) {
  return {
    lineTagId: 9,
    layout: 'active',
    membership: { lineTagId: 9, ok: true, source: 'explicit', segmentIds: [2, 1], conflicts: [] },
    knownSegmentIds: [1, 2],
    lengths: new Map([[1, { length: 10, source: 'override' }], [2, { length: 10, source: 'name' }]]),
    positioning: new Map([[9, position(9, 0)], [2, position(2, 5)], [1, position(1, 15)]]),
    curves: new Map(),
    bendEnabled: false,
    mileage: {
      calibration: {
        axis: 'z',
        originAxisValue: 0,
        originChainage: 6700,
        increasesToward: 'negative',
        source: 'surveyed',
        revision: 'calibration-1',
      },
      names: new Map([[1, 'ZK6_680-690'], [2, 'ZK6_690-700']]),
      thresholds: { mismatchMeters: 1 },
    },
    revision: 'snapshot-1',
    ...overrides,
  }
}

function spanRanges(result) {
  return result.spans.map(({ tagId, linearStart, linearEnd }) => [tagId, linearStart, linearEnd])
}

test('按布局段序计算累计距离，并独立返回工程桩号', () => {
  const input = snapshot()
  const result = projectLinearSpans(input)

  assert.equal(result.ok, true)
  assert.equal(result.identity, 'tag:9')
  assert.equal(result.revision, 'snapshot-1')
  assert.equal(result.orderSource, 'explicit')
  assert.deepEqual(result.order, [2, 1])
  assert.deepEqual(spanRanges(result), [[2, 0, 10], [1, 10, 20]])
  assert.deepEqual(result.spans.map(span => span.mileage.mid), [6695, 6685])
  assert.deepEqual(result.spans[0].mileage, {
    start: 6690, mid: 6695, end: 6700, source: 'surveyed', revision: 'calibration-1',
  })
  assert.deepEqual(result.spans.map(span => span.positioning), [input.positioning.get(2), input.positioning.get(1)])
  assert.deepEqual(result.lengths, { 2: { length: 10, source: 'name' }, 1: { length: 10, source: 'override' } })
  assert.equal(result.centerline, null)
  assert.deepEqual(result.diagnostics, [])
})

for (const [layout, code] of [['absent', 'layout-absent'], ['disabled', 'layout-disabled']]) {
  test(`布局状态为 ${layout} 时保留已知段与对应诊断`, () => {
    const result = projectLinearSpans(snapshot({ layout, membership: null }))

    assert.equal(result.ok, true)
    assert.equal(result.orderSource, 'none')
    assert.deepEqual(result.order, [])
    assert.deepEqual(spanRanges(result), [[1, null, null], [2, null, null]])
    assert.ok(result.spans.every(span => span.mileage === null && span.spanSource === 'none'))
    assert.deepEqual(result.diagnostics.map(entry => entry.code), [code])
  })
}

test('活动布局有成员冲突时返回冲突和空段序', () => {
  const conflicts = [{ code: 'segment-duplicate', tagId: 2, lineTagId: 9, message: '段重复' }]
  const membership = { lineTagId: 9, ok: false, source: 'explicit', segmentIds: [], conflicts }
  const result = projectLinearSpans(snapshot({ membership }))

  assert.equal(result.ok, false)
  assert.deepEqual(result.conflicts, conflicts)
  assert.deepEqual(result.order, [])
  assert.deepEqual(result.spans, [])
  assert.equal(result.centerline, null)
})

test('段长缺失时该段保持空值，后续段从已有长度继续累计', () => {
  const lengths = new Map([[1, { length: 10, source: 'override' }]])
  const result = projectLinearSpans(snapshot({ lengths }))

  assert.deepEqual(spanRanges(result), [[2, null, null], [1, 0, 10]])
  assert.equal(result.spans[0].mileage, null)
  assert.equal(result.spans[1].mileage.mid, 6685)
})

test('定位缺失时保留线性范围，桩号留空', () => {
  const result = projectLinearSpans(snapshot({ positioning: new Map([[1, position(1, 15)]]) }))

  assert.deepEqual(spanRanges(result), [[2, 0, 10], [1, 10, 20]])
  assert.equal(result.spans[0].positioning.ok, false)
  assert.equal(result.spans[0].positioning.conflicts[0].code, 'anchor-unknown')
  assert.equal(result.spans[0].mileage, null)
})

test('按段序拼接中心线，并按线、首段的优先级选择定位基准', () => {
  const first = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 10 }]
  const second = [{ x: 0, y: 0, z: 10 }, { x: 3, y: 0, z: 20 }]
  const curve = (segTagId, s0, samples) => ({ segTagId, s0, length: 10, samples, tangents: [] })
  const curves = new Map([[1, curve(1, 10, second)], [2, curve(2, 0, first)]])
  const input = snapshot({ curves, bendEnabled: true, ownBasis: new Set([9, 2]) })
  const { centerline, diagnostics } = projectLinearSpans(input)

  assert.deepEqual(centerline.points, [...first, ...second])
  assert.equal(centerline.sampleCount, 4)
  assert.equal(centerline.offsetBasis.origin, 'line')
  assert.equal(centerline.offsetBasis.tagId, 9)
  assert.deepEqual(diagnostics, [])

  const fallback = projectLinearSpans({ ...input, ownBasis: new Set([2]) }).centerline.offsetBasis
  assert.equal(fallback.origin, 'first-segment')
  assert.equal(fallback.tagId, 2)
  assert.equal(projectLinearSpans({ ...input, ownBasis: new Set([1]) }).centerline.offsetBasis, null)
})

test('识别弯曲参数错误、覆盖不足和旧布局字段', () => {
  const input = snapshot({
    bendEnabled: true,
    bendConfig: { mode: 'radius', params: { radiusMeters: 250, segOrder: [2, 1], bendDegrees: 20 } },
  })
  const { diagnostics } = projectLinearSpans(input)

  assert.deepEqual(diagnostics.map(entry => entry.code), [
    'bend-params-unrecognized', 'bend-partial-coverage', 'layout-params-legacy',
  ])
  assert.deepEqual(diagnostics[0].keys, ['bendDegrees'])
  assert.deepEqual([diagnostics[1].coveredSegments, diagnostics[1].totalSegments], [0, 2])
  assert.deepEqual(diagnostics[2].keys, ['segOrder'])
})

test('区分未接入里程与已接入但无标定两种状态', () => {
  const absent = projectLinearSpans(snapshot({ mileage: undefined }))
  const uncalibrated = projectLinearSpans(snapshot({ mileage: null }))

  assert.ok(absent.spans.every(span => span.mileage === null))
  assert.ok(uncalibrated.spans.every(span => span.mileage === null))
  assert.deepEqual(absent.diagnostics, [])
  assert.deepEqual(uncalibrated.diagnostics.map(entry => entry.code), ['mileage-source-absent'])
})
