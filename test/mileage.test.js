import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseChainageExpression } from '../dist/chainage.js'
import { station } from '../web/admin-query.js'
import {
  buildMileageDiagnostics,
  deriveSegmentMileage,
  parseChainageFromSegmentName,
  parseMileageExpectRevision,
  validateMileageConfigDraft,
  validateMileageConfigWrite,
  MileageValidationError,
} from '../dist/mileage.js'

const calibration = {
  axis: 'z', originAxisValue: 0, originChainage: 6700,
  increasesToward: 'negative', source: 'as-built', revision: 'r1',
}
const segment = (tagId, name, offsetZ) => ({
  tagId, name, length: 10, positioning: { offsetX: 0, offsetY: 0, offsetZ },
})

function assess(segments, options = {}) {
  return buildMileageDiagnostics({
    lineTagId: 9, calibration, thresholds: { mismatchMeters: 1 }, segments, ...options,
  })
}

test('解析区间、跨公里端点和子标签中点', () => {
  assert.deepEqual(parseChainageFromSegmentName('YK7_990-1000'), {
    form: 'range', start: 7990, end: 8000, mid: 7995,
  })
  assert.deepEqual(parseChainageFromSegmentName('拱圈(10m)-ZK6705'), {
    form: 'mid', start: null, end: null, mid: 6705,
  })
  for (const invalid of [null, '', '普通段', 'ZK6_700-690', 'ZK6_700-700']) {
    assert.equal(parseChainageFromSegmentName(invalid), null)
  }
})

test('按轴向与标定原点推导，保留来源与版本', () => {
  const input = { calibration, axisValue: 5, length: 10 }
  assert.deepEqual(deriveSegmentMileage(input), {
    start: 6690, end: 6700, mid: 6695, source: 'as-built', revision: 'r1',
  })
  assert.equal(deriveSegmentMileage({
    ...input, calibration: { ...calibration, originAxisValue: 2, increasesToward: 'positive' },
  }).mid, 6703)
  assert.equal(deriveSegmentMileage({ ...input, length: -1 }), null)
  assert.equal(deriveSegmentMileage({ ...input, axisValue: NaN }), null)
})

test('缺少标定时返回整线诊断，缺少定位时保留段的位置', () => {
  const fact = segment(1, 'ZK6_690-700', 5)
  for (const invalid of [null, { axis: 'z' }]) {
    const result = assess([fact], { calibration: invalid })
    assert.deepEqual(result.ranges, [null])
    assert.deepEqual(result.diagnostics.map(d => [d.code, d.tagId]), [['mileage-source-absent', 9]])
  }
  const result = assess([fact, { ...fact, tagId: 2, positioning: null }, segment(3, 'ZK6_660-670', 35)])
  assert.deepEqual(result.ranges.map(r => r?.mid ?? null), [6695, null, 6665])
  assert.deepEqual(result.diagnostics, [])
})

test('逆向相邻区间计算实际缺口，偏差严格超过阈值才告警', () => {
  const result = assess([
    segment(1, 'ZK6_691-701', 5),
    segment(2, 'ZK6_668-678', 25),
    segment(3, '普通段', 35),
  ])
  assert.deepEqual(result.ranges.map(r => r?.mid ?? null), [6695, 6675, null])
  const [unparsed, gap, mismatch] = result.diagnostics
  assert.deepEqual(result.diagnostics.map(d => d.code), ['mileage-name-unparsed', 'mileage-gap', 'mileage-mismatch'])
  assert.equal(unparsed.tagId, 3)
  assert.deepEqual([gap.tagId, gap.previous, gap.next, gap.gap], [2, 6680, 6690, 10])
  assert.deepEqual([mismatch.tagId, mismatch.expected, mismatch.actual, mismatch.threshold], [2, 6673, 6675, 1])
})

test('相接、重叠、缺口等于容差时均无断链告警', () => {
  const first = segment(1, '段-ZK6695', 5)
  for (const mid of [6705, 6700, 6706]) {
    const next = segment(2, `段-ZK${mid}`, 6700 - mid)
    assert.deepEqual(assess([first, next]).diagnostics, [])
    assert.deepEqual(assess([next, first]).diagnostics, [])
  }
})

test('段长缺失时保持空区间，也不跨过该段计算缺口', () => {
  const missing = { ...segment(2, '段-ZK6685', 15), length: null }
  const result = assess([segment(1, '段-ZK6695', 5), missing, segment(3, '段-ZK6655', 45)])
  assert.deepEqual(result.ranges.map(range => range?.mid ?? null), [6695, null, 6655])
  assert.deepEqual(result.diagnostics, [])
})

test('按配置选择 X、Y、Z 坐标分量', () => {
  const positioning = { offsetX: 1, offsetY: 5, offsetZ: 9 }
  for (const [axis, expected] of [['x', 6699], ['y', 6695], ['z', 6691]]) {
    const fact = { ...segment(1, `段-ZK${expected}`, 0), positioning }
    const result = assess([fact], { calibration: { ...calibration, axis } })
    assert.equal(result.ranges[0].mid, expected)
    assert.deepEqual(result.diagnostics, [])
  }
})

test('标定写入和试算共用字段闭集、有限数和非负容差约束', () => {
  const draft = { calibration, thresholds: { mismatchMeters: 0 } }
  assert.deepEqual(validateMileageConfigDraft(draft), draft)
  assert.deepEqual(validateMileageConfigWrite({ ...draft, expectRevision: 0 }), { ...draft, expectRevision: 0 })
  assert.deepEqual(validateMileageConfigDraft({ ...draft, calibration: null }), { ...draft, calibration: null })
  const invalidDrafts = [
    null, [], {}, { ...draft, extra: 0 }, { ...draft, calibration: {} },
    { ...draft, calibration: { ...calibration, extra: 0 } }, { ...draft, thresholds: { mismatchMeters: 0, extra: 0 } },
    ...Object.keys(calibration).map(key => ({
      ...draft, calibration: Object.fromEntries(Object.entries(calibration).filter(([name]) => name !== key)),
    })),
    ...Object.entries({ axis: 'w', source: 'auto', increasesToward: 1, revision: '  ', originAxisValue: Infinity, originChainage: '3' })
      .map(([key, value]) => ({ ...draft, calibration: { ...calibration, [key]: value } })),
    ...[-1, Infinity, NaN, '0', null, false].map(mismatchMeters => ({ ...draft, thresholds: { mismatchMeters } })),
  ]
  for (const invalid of invalidDrafts) {
    assert.throws(() => validateMileageConfigDraft(invalid), MileageValidationError)
    assert.throws(() => validateMileageConfigWrite({ ...invalid, expectRevision: 0 }), MileageValidationError)
  }
  assert.throws(() => validateMileageConfigDraft({ ...draft, expectRevision: 0 }), MileageValidationError)
  assert.throws(() => validateMileageConfigWrite(draft), MileageValidationError)
  for (const value of [-1, 1.5, '0', false, NaN, Infinity, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseMileageExpectRevision(value), MileageValidationError)
    assert.throws(() => validateMileageConfigWrite({ ...draft, expectRevision: value }), MileageValidationError)
  }
})

test('桩号解析兼容左右线前缀与小数米，负数桩号格式化保留负号', () => {
  assert.equal(parseChainageExpression('K6+69'), 6690)
  assert.equal(parseChainageExpression('ZK8+005'), 8005)
  assert.equal(parseChainageExpression('yk8+005.5'), 8005.5)
  assert.equal(parseChainageExpression('8005.25'), 8005.25)
  assert.equal(parseChainageExpression('K6+6900'), null)
  assert.equal(station(8005), 'K8+005')
  assert.equal(station(8005.5), 'K8+005.5')
  assert.equal(station(-50), '-K0+050')
  assert.equal(station(-1050.5), '-K1+050.5')
})
