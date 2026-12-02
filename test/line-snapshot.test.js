import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import * as main from 'dsh-tunnel-view'
import { locateAnchor } from '../dist/management/spaces.js'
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

async function mileageApi(t, stateFile, externalSource) {
  const folder = await mkdtemp(join(tmpdir(), 'tunnel-mileage-api-'))
  const file = join(folder, 'snapshot.json')
  t.after(() => rm(folder, { recursive: true, force: true }))
  await writeFile(file, JSON.stringify({ ...data, name: '测试右线' }))
  const routes = new Map()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const config = { modules: { assets: false, formal: false }, mileageStateFile: stateFile }
  if (externalSource) ctx.provide('tunnelLineSnapshots', externalSource(await loadLineSnapshots([file])))
  else config.lineSnapshotFiles = [file]
  await ctx.plugin(main, config).await()

  const path = '/twin/api/mileage-config'
  const route = routes.get(path)
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'prefix')
  const server = createServer(route.handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const endpoint = 'http://127.0.0.1:' + server.address().port + path
  async function exchange(method, input, { id = '9', headers, suffix = '' } = {}) {
    const res = await fetch(endpoint + suffix + '?lineTagId=' + id, { method,
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input) })
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()
    assert.equal(body.code, res.ok ? 0 : res.status)
    return { status: res.status, data: body.data }
  }
  const read = async (name, query = 'lineTagId=9') => {
    const route = routes.get('/twin/api/' + name)
    const res = await route.resource(new Request('http://localhost' + route.path + '?' + query))
    return { status: res.status, data: (await res.json()).data }
  }
  return { exchange, read, source: ctx.get('tunnelLineSnapshots') }
}

test('主插件的标定试算不写入，保存、显式清空与恢复默认实时驱动四条读链', async t => {
  const { exchange, read, source } = await mileageApi(t, ':memory:')
  const config = { calibration: { ...data.mileage.calibration, originChainage: 7700, revision: '竣工' },
    thresholds: { mismatchMeters: 2 } }
  const current = () => exchange('GET')
  const preview = input => exchange('POST', input, { suffix: '/preview' })
  const spans = () => read('linear-spans')
  const find = metres => read('chainage', 'lineTagId=9&chainage=' + metres)
  const locate = metres => locateAnchor(source, { anchor: {
    kind: 'chainage', lineId: 9, metres, lateral: 0, vertical: 0, heading: 0,
  } }, [{ id: 9, kind: 'line' }])
  const initial = (await spans()).data
  const base = (await current()).data
  assert.equal(base.editable, true)
  assert.equal(base.source, 'snapshot')
  assert.equal(base.updatedAt, null)
  assert.equal(base.revision, 0)
  assert.deepEqual(base.snapshotBaseline, data.mileage)
  assert.equal((await locate(6695)).status, 'resolved')
  const result = await preview(config)
  assert.equal(result.status, 200)
  assert.equal(result.data.currentSummary.mismatchCount, 0)
  assert.equal(result.data.draftSummary.mismatchCount, 1)
  assert.equal(result.data.sampleSpans[0].deltaMidMeters, 1000)
  assert.deepEqual((await current()).data, base)

  assert.equal((await exchange('PUT', { expectRevision: 0, ...config }, { id: '8' })).status, 404)
  assert.equal((await exchange('GET', undefined, { id: '9.5' })).status, 400)
  for (const invalid of [config, { ...config, expectRevision: false }, { ...config, expectRevision: '0' },
    { expectRevision: 0, ...config, unknown: true }, { ...config, expectRevision: 0, calibration: { ...config.calibration, extra: 1 } },
    { ...config, expectRevision: 0, thresholds: { mismatchMeters: -1 } }]) {
    assert.equal((await exchange('PUT', invalid)).status, 400)
  }
  assert.equal((await exchange('PUT', { ...config, expectRevision: 0 }, { headers: { origin: 'https://foreign.invalid' } })).status, 403)
  assert.equal((await exchange('PUT', { ...config, expectRevision: 0 }, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.deepEqual((await current()).data, base)
  const saved = (await exchange('PUT', { expectRevision: 0, ...config })).data
  assert.equal(saved.source, 'store')
  assert.equal(saved.revision, 1)
  assert.deepEqual(saved.snapshotBaseline, data.mileage)
  assert.deepEqual((await current()).data, saved)
  assert.deepEqual((await read('mileage-calibration')).data, { lineTagId: 9, ...config })
  const effective = (await spans()).data
  assert.notEqual(effective.revision, initial.revision)
  assert.equal(effective.spans[0].mileage.mid, 7695)
  assert.equal((await find(7695)).data.hits[0].tagId, 2)
  assert.equal((await find(6695)).status, 404)
  assert.equal((await read('lines')).data[0].status, 'ready')
  assert.equal((await locate(7695)).calibrationRevision, '竣工')
  assert.equal((await locate(6695)).status, 'unresolved')
  const stale = await exchange('PUT', { expectRevision: 0, ...config })
  assert.deepEqual(stale, { status: 409, data: { currentRevision: 1 } })
  assert.equal((await current()).data.revision, 1)

  const cleared = (await exchange('PUT', { ...config, calibration: null, expectRevision: 1 })).data
  assert.equal(cleared.revision, 2)
  assert.equal(cleared.available, false)
  assert.equal(cleared.diagnostics[0].code, 'mileage-source-absent')
  assert.equal((await read('mileage-calibration')).data.calibration, null)
  assert.equal((await read('lines')).data[0].status, 'mileage-unavailable')
  assert.equal((await find(7695)).status, 422)
  assert.equal((await locate(7695)).status, 'unresolved')
  for (const input of [{}, { expectRevision: true }, { expectRevision: 2, extra: true }]) {
    assert.equal((await exchange('DELETE', input)).status, 400)
  }
  assert.equal((await exchange('DELETE', { expectRevision: 1 })).status, 409)
  assert.deepEqual((await exchange('DELETE', { expectRevision: 2 })).data, base)
  assert.deepEqual((await spans()).data, initial)
  assert.equal((await find(6695)).status, 200)
  assert.equal((await locate(6695)).calibrationRevision, 'r1')
  assert.equal((await read('lines')).data[0].status, 'ready')
})

test('显式只读快照与外部只读服务均可读可试算，写入返回 503', async t => {
  for (const external of [undefined, source => source]) {
    const { exchange } = await mileageApi(t, null, external)
    const base = (await exchange('GET')).data
    assert.equal(base.editable, false)
    assert.equal(base.lineName, '测试右线')
    assert.equal(base.source, 'snapshot')
    const draft = { ...data.mileage, calibration: null }
    const preview = await exchange('POST', draft, { suffix: '/preview' })
    assert.equal(preview.status, 200)
    assert.equal(preview.data.draftSummary.absentCount, 1)
    assert.equal(preview.data.draftSummary.status, 'mileage-unavailable')
    assert.equal((await exchange('PUT', { ...draft, expectRevision: 0 })).status, 503)
    assert.equal((await exchange('DELETE', { expectRevision: 0 })).status, 503)
    assert.deepEqual((await exchange('GET')).data, base)
  }
})

test('布局冲突且外部快照缺少 mileage 时，配置保留缺省值并报告缺源', async t => {
  const { exchange } = await mileageApi(t, null, source => ({
    list: source.list,
    read(id) {
      const line = source.read(id)
      return line && { ...line, mileage: undefined, membership: {
        ...line.membership, ok: false, segmentIds: [], conflicts: [{ code: 'segment-missing', tagId: 2, message: '布局遗漏段' }],
      } }
    },
  }))
  const { data: config } = await exchange('GET')
  assert.deepEqual(config.snapshotBaseline, { thresholds: null, calibration: null })
  assert.equal(config.thresholds, null)
  assert.equal(config.available, false)
  assert.deepEqual(config.diagnostics.map(item => item.code), ['mileage-source-absent'])
  const { data: result } = await exchange('POST', data.mileage, { suffix: '/preview' })
  assert.equal(result.currentSummary.status, 'layout-conflict')
  assert.equal(result.currentSummary.absentCount, 1)
  assert.equal(result.draftSummary.status, 'layout-conflict')
  assert.equal(result.draftSummary.absentCount, 0)
  assert.deepEqual(result.sampleSpans, [])
})
