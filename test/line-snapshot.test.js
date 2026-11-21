import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadLineSnapshot } from '../dist/line-snapshot.js'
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
  await writeFile(file, JSON.stringify(data))

  const source = await loadLineSnapshot(file)
  const result = projectLinearSpans(source.read(9))
  assert.equal(source.read(8), null)
  assert.deepEqual(result.order, [2])
  assert.equal(result.spans[0].mileage.mid, 6695)
  assert.deepEqual(result.spans[0].positioning, segment.positioning)
  assert.match(result.revision, /^[a-f0-9]{64}$/)

  await writeFile(file, JSON.stringify({ ...data, segments: [{ ...segment, length: 8 }] }))
  const changed = await loadLineSnapshot(file)
  assert.notEqual(changed.read(9).revision, result.revision)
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
    await assert.rejects(loadLineSnapshot(file), /线路快照格式无效/)
  }
})
