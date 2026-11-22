import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadLineSnapshots } from '../dist/line-snapshot.js'
import { projectLinearSpans } from '../dist/linear-span.js'

const segment = {
  tagId: 2, name: 'ZK6_690-700', length: 10, lengthSource: 'override',
  positioning: {
    tagId: 2, ok: true, source: 'explicit', axis: 'z', offsetX: 0, offsetY: 0,
    offsetZ: 5, rotation: [0, 0, 0], anchorPath: [2], conflicts: [],
  },
}
const data = {
  schemaVersion: 1, lineTagId: 9, segments: [segment],
  mileage: {
    thresholds: { mismatchMeters: 1 },
    calibration: {
      axis: 'z', originAxisValue: 0, originChainage: 6700, increasesToward: 'negative',
      source: 'surveyed', revision: 'r1',
    },
  },
}

test('加载单条线路快照，保留输入段序、定位和标定', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tunnel-line-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'line.json')
  await writeFile(file, JSON.stringify({ ...data, segments: [{ ...segment, referencePoint: null }] }))

  const source = await loadLineSnapshots([file])
  const result = projectLinearSpans(source.read(9))
  assert.equal(source.read(8), null)
  assert.equal(source.readReferencePoint(9, segment.tagId), null)
  assert.deepEqual(result.order, [2])
  assert.equal(result.spans[0].mileage.mid, 6695)
  assert.deepEqual(result.spans[0].positioning, segment.positioning)
  assert.match(result.revision, /^[a-f0-9]{64}$/)

  await writeFile(file, JSON.stringify({ ...data, segments: [{ ...segment, length: 8 }] }))
  const changed = await loadLineSnapshots([file])
  assert.notEqual(changed.read(9).revision, result.revision)
  assert.equal(changed.readReferencePoint(9, segment.tagId), undefined)
  assert.equal(source.read(9).revision, result.revision)
})

test('拒绝重复段、定位身份不一致和无效标定的快照', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tunnel-line-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'line.json')
  for (const invalid of [
    { ...data, segments: [segment, segment] },
    { ...data, segments: [{ ...segment, positioning: { ...segment.positioning, tagId: 1 } }] },
    { ...data, mileage: { ...data.mileage, calibration: { axis: 'z' } } },
  ]) {
    await writeFile(file, JSON.stringify(invalid))
    await assert.rejects(loadLineSnapshots([file]), /线路快照格式无效/)
  }
})

test('加载多条线路，拒绝重复线路并保留旧布局冲突', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tunnel-lines-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const normal = join(folder, 'normal.json')
  const conflicted = join(folder, 'conflicted.json')
  const conflict = { code: 'segment-missing', tagId: 4, lineTagId: 8, message: '布局遗漏段' }
  await writeFile(normal, JSON.stringify(data))
  await writeFile(conflicted, JSON.stringify({
    ...data, lineTagId: 8, segments: [], layoutConflicts: [conflict],
  }))
  const source = await loadLineSnapshots([normal, conflicted])
  assert.equal(projectLinearSpans(source.read(9)).ok, true)
  const projection = projectLinearSpans(source.read(8))
  assert.equal(projection.ok, false)
  assert.deepEqual(projection.conflicts, [conflict])
  assert.deepEqual(projection.spans, [])
  assert.equal(source.read(7), null)
  const uncalibrated = join(folder, 'uncalibrated.json')
  await writeFile(uncalibrated, JSON.stringify({
    ...data, lineTagId: 7, name: ' 左线 ', mileage: { ...data.mileage, calibration: null },
  }))
  const catalog = await loadLineSnapshots([normal, conflicted, uncalibrated])
  assert.deepEqual(catalog.list(), [
    { lineTagId: 7, name: '左线', status: 'mileage-unavailable' },
    { lineTagId: 8, name: '线路 #8', status: 'layout-conflict' },
    { lineTagId: 9, name: '线路 #9', status: 'ready' },
  ])
  await assert.rejects(loadLineSnapshots([normal, normal]), /重复配置线路 #9/)
})

test('回读采集的弯曲中心线和诊断，并保留早期快照兼容', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tunnel-bend-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'bend.json')
  const bend = {
    config: { mode: 'radius', params: { radiusMeters: 20 }, enabled: true },
    centerline: {
      source: 'bend-curve', sampleCount: 2,
      points: [{ x: 0, y: 0, z: 0 }, { x: 0.5, y: 0, z: 2 }],
      offsetBasis: {
        origin: 'first-segment', tagId: 2, identity: 'tag:2', offsetX: 0, offsetY: 0, offsetZ: 5,
        axis: 'z', rotation: [0, 0, 0], source: 'explicit',
      },
    },
    diagnostics: [{ code: 'bend-partial-coverage', tagId: 9, message: '中心线采样覆盖不足' }],
  }

  await writeFile(file, JSON.stringify({ ...data, bend }))
  const source = await loadLineSnapshots([file])
  assert.deepEqual(source.readBendConfig(9), bend.config)
  const projection = projectLinearSpans(source.read(9))
  assert.deepEqual(projection.centerline, bend.centerline)
  assert.deepEqual(projection.diagnostics, bend.diagnostics)

  for (const invalid of [
    { ...bend, centerline: { ...bend.centerline, sampleCount: 3 } },
    { ...bend, centerline: { ...bend.centerline, offsetBasis: { ...bend.centerline.offsetBasis, tagId: 7 } } },
    { ...bend, config: { ...bend.config, enabled: false } },
  ]) {
    await writeFile(file, JSON.stringify({ ...data, bend: invalid }))
    await assert.rejects(loadLineSnapshots([file]), /线路快照格式无效/)
  }
  await writeFile(file, JSON.stringify(data))
  const legacy = await loadLineSnapshots([file])
  assert.equal(legacy.readBendConfig(9), undefined)
  assert.equal(projectLinearSpans(legacy.read(9)).centerline, null)
})
