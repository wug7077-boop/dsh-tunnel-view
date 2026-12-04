import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import pg from 'pg'
import * as assets from 'dsh-tunnel-view/assets'
import { engineeringBusinessService, engineeringObjectsService } from 'dsh-tunnel-view/engineering-objects-contract'
import { refreshQueries } from '../frontend/src/admin/domains/assembly-management/refresh-queries.ts'

const ref = (kind, id) => ({ kind, id })
const refs = rows => rows.map(row => row.ref)
const objects = '/engineering-objects'
const placements = '/spaces/placements'
const objectPath = ({ kind, id }) => objects + '/' + kind + '/' + id
const world = { kind: 'world', position: [1, 2, 3], rotation: [0, 0, 0] }
const business = '/business-objects'

const segment = id => ref('segment', id)
const seedCatalog = () => ({
  schemaVersion: 1, nextId: 100, templates: [], models: [], resources: [], placements: [],
  spaces: [
    { id: 1, name: '旧目录单体', parentId: null, kind: 'tunnel', revision: 1 },
    { id: 2, name: '旧目录线路', parentId: 1, kind: 'line', revision: 1 },
    ...[3, 4, 5].map(id => ({ id, name: '旧目录段 ' + id, parentId: 2, kind: 'segment', revision: 1 })),
  ],
})

function oneBinding(results) {
  const winner = results.find(result => result.status === 200)
  const loser = results.find(result => result.status === 409)
  assert.ok(winner && loser, JSON.stringify(results))
  return { receipt: winner.envelope.data, conflict: loser.envelope.message }
}

async function fixture(t, storedCatalog, { directory, databaseUrl } = {}) {
  const dataDir = directory ?? await mkdtemp(join(tmpdir(), 'tunnel-assembly-'))
  if (!directory) t.after(() => rm(dataDir, { recursive: true, force: true }))
  if (storedCatalog) await writeFile(join(dataDir, 'catalog.json'), JSON.stringify(storedCatalog))
  const storageConfigFile = databaseUrl ? join(dataDir, 'storage-test.json') : undefined
  if (storageConfigFile) await writeFile(storageConfigFile, JSON.stringify({ databaseUrl, objectStore: {
    endPoint: '127.0.0.1', port: 9, useSSL: false, accessKey: 'test-fixture', secretKey: 'test-fixture', bucket: 'test-fixture',
  } }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const orders = new Map([[11, [101, 102]], [12, [201, 202]]])
  ctx.provide('tunnelLineSnapshots', {
    list: () => [{ lineTagId: 11, name: '左线', status: 'ready' }, { lineTagId: 12, name: '右线', status: 'ready' }],
    read(lineTagId) {
      const segmentIds = orders.get(lineTagId)
      if (!segmentIds) return null
      return {
        lineTagId, layout: 'active', knownSegmentIds: segmentIds,
        membership: { lineTagId, ok: true, source: 'explicit', segmentIds, conflicts: [] },
        lengths: new Map(), curves: new Map(), positioning: new Map(), revision: 'synthetic',
      }
    },
  })
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    if (route.kind === 'prefix' && route.handler) routes.set(route.path, route.handler)
    return () => routes.delete(route.path)
  } })
  const plugin = await ctx.plugin(assets, { dataDir, storageConfigFile, spaceSeed: { id: 10, name: '验收隧道', lineIds: [11, 12] } }).await()
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    for (const [prefix, handler] of routes) {
      if (path === prefix || path.startsWith(prefix + '/')) return handler(req, res)
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))

  async function exchange(path, method = 'GET', body, headers = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/twin/api' + path, {
      method, headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, envelope: await response.json() }
  }
  async function request(path, method = 'GET', body, status = 200) {
    const response = await exchange(path, method, body)
    const { envelope } = response
    assert.equal(response.status, status, method + ' ' + path + ' ' + (envelope.message ?? ''))
    assert.equal(envelope.code, status === 200 ? 0 : status)
    return envelope.data
  }
  return { ctx, plugin, orders, dataDir, exchange, request }
}

test('公开 Assembly 查询按双线生效段序展开，移段后按原摆放引用反查', async t => {
  const { ctx, plugin, orders, request } = await fixture(t)
  await request('/spaces/import', 'POST')
  orders.set(11, [102, 101])
  orders.set(12, [202, 201])

  const root = ref('tunnel', 10)
  const left = ref('line', 11)
  const right = ref('line', 12)
  const oldSegment = ref('segment', 101)
  const newSegment = ref('segment', 201)
  const detail = object => request(objectPath(object))
  const members = async object => refs(await request(objectPath(object) + '/members'))
  const expand = async object => refs(await request(objectPath(object) + '/placements'))
  assert.deepEqual(refs(await request(objects)), [root])
  assert.deepEqual(await members(root), [left, right])
  assert.deepEqual(await members(left), [ref('segment', 102), oldSegment])
  assert.deepEqual(await members(right), [ref('segment', 202), newSegment])
  assert.deepEqual(refs((await detail(oldSegment)).ancestors), [root, left])

  const { modelId } = await request('/models/presign-upload', 'POST', { name: '标志牌', fileName: 'sign.glb', fileSize: 20 })
  const first = await request(placements, 'POST', { modelId, spaceId: 101, anchor: world })
  const second = await request(placements, 'POST', { modelId, spaceId: 102, anchor: world })
  const firstRef = ref('placement', first.id)
  const secondRef = ref('placement', second.id)
  const ordinary = (await detail(firstRef)).object
  assert.equal(ordinary.modelId, (await detail(secondRef)).object.modelId)
  assert.equal(ordinary.name, (await detail(secondRef)).object.name)
  assert.deepEqual(ordinary.businessType, { kind: 'ordinary-model' })

  const meta = await request('/meta-models', 'POST', { name: '车道指示器' })
  const instance = await request('/meta-models/' + meta.id + '/instances', 'POST', { tagName: '车道指示器-01' })
  const metaRef = ref('placement', instance.instanceId)
  const pending = await detail(metaRef)
  assert.deepEqual(pending.object.businessType, { kind: 'meta-model', metaModelId: meta.id, name: meta.name })
  assert.deepEqual(pending.object.ownership, { status: 'pending', storedSpaceId: null, reason: 'unassigned' })
  assert.deepEqual(pending.ancestors, [])
  assert.deepEqual(refs(await request(objects + '/pending')), [metaRef])
  assert.deepEqual(await expand(metaRef), [metaRef])

  await request(placements + '/' + metaRef.id, 'PUT', { spaceId: 201, expectRevision: pending.object.revision, anchor: null })
  assert.deepEqual(await request(objects + '/pending'), [])
  const catalogue = await ctx.get(engineeringObjectsService).listObjects()
  assert.deepEqual(catalogue.find(row => row.object.ref.id === metaRef.id && row.object.ref.kind === 'placement'),
    await detail(metaRef))
  assert.deepEqual(catalogue.filter(row => row.object.ref.kind === 'segment').map(row => row.object.ref.id), [102, 101, 202, 201])
  assert.deepEqual(await members(oldSegment), [firstRef])
  assert.deepEqual(await members(firstRef), [])
  assert.deepEqual(await expand(firstRef), [firstRef])
  assert.deepEqual(await expand(oldSegment), [firstRef])
  assert.deepEqual(await expand(left), [secondRef, firstRef])
  assert.deepEqual(await expand(root), [secondRef, firstRef, metaRef])

  const move = { spaceId: 201, expectRevision: first.revision, anchor: world }
  const write = (body, status) => request(placements + '/' + first.id, 'PUT', body, status)
  await write({ ...move, spaceId: left.id }, 400)
  await write({ ...move, anchor: { kind: 'space', spaceId: 101, offset: [0, 0, 0], rotation: [0, 0, 0] } }, 400)
  await write({ ...move, anchor: { kind: 'chainage', lineId: 11, metres: 50, lateral: 0, vertical: 0, heading: 0 } }, 400)
  assert.deepEqual(refs((await detail(firstRef)).ancestors), [root, left, oldSegment])
  const moved = await write(move)
  assert.equal(moved.id, first.id)
  assert.equal(moved.positioning.status, 'resolved')
  await write(move, 409)
  const reloaded = await detail(firstRef)
  assert.deepEqual(reloaded.object.ref, firstRef)
  assert.deepEqual(reloaded.object.ownership, { status: 'assigned', segmentId: 201 })
  assert.deepEqual(refs(reloaded.ancestors), [root, right, newSegment])
  assert.deepEqual(await members(oldSegment), [])
  assert.deepEqual(await members(newSegment), [firstRef, metaRef])
  assert.deepEqual(await expand(left), [secondRef])
  assert.deepEqual(await expand(right), [firstRef, metaRef])
  assert.deepEqual(await expand(root), [secondRef, firstRef, metaRef])

  const service = ctx.get(engineeringObjectsService)
  assert.deepEqual(await service.get(firstRef), reloaded)
  assert.deepEqual(refs(await service.expandPlacements(root)), [secondRef, firstRef, metaRef])
  await plugin.dispose()
  assert.equal(ctx.get(engineeringObjectsService), undefined)
})

test('待归属查询保留存量摆放标识和原因，修复后只属于一个段', async t => {
  const space = (id, kind, parentId) => ({ id, kind, parentId, name: kind + '-' + id, revision: 1 })
  const placement = (id, spaceId, extra) => ({
    id, name: '标志牌-' + id, modelId: 1, revision: 1, spaceId, anchor: null, ...extra,
  })
  const { orders, request } = await fixture(t, {
    schemaVersion: 1, nextId: 1000, templates: [], resources: [],
    models: [{ id: 1, name: '标志牌', enabled: true, createdAt: '2026-01-01T00:00:00Z', currentVersionId: null, tagIds: [102], revision: 1 }],
    spaces: [
      space(10, 'tunnel', null), space(11, 'line', 10), space(12, 'line', 10),
      space(101, 'segment', 11), space(102, 'segment', 11), space(103, 'segment', 11),
      space(104, 'segment', 10), space(201, 'segment', 12), space(202, 'segment', 12),
    ],
    placements: [
      placement(10, 11, { legacySpacePath: [10, 11, 102], anchor: world }),
      placement(21, 999), placement(22, 103), placement(23, 104), placement(24, undefined),
      placement(25, 101), placement(25, 201),
    ],
  })
  const root = ref('tunnel', 10)
  const legacy = ref('placement', 10)
  const pending = await request(objects + '/pending')
  assert.deepEqual(pending.map(row => [row.ref.id, row.ownership]), [
    [10, { status: 'pending', storedSpaceId: 11, reason: 'not-segment' }],
    [21, { status: 'pending', storedSpaceId: 999, reason: 'missing-space' }],
    [22, { status: 'pending', storedSpaceId: 103, reason: 'segment-outside-layout' }],
    [23, { status: 'pending', storedSpaceId: 104, reason: 'invalid-hierarchy' }],
    [24, { status: 'pending', storedSpaceId: null, reason: 'unassigned' }],
  ])
  assert.deepEqual((await request(objectPath(root))).object.ref, root)
  assert.deepEqual((await request(objectPath(legacy))).object, pending[0])
  const spacePending = await request(placements + '?pending=true')
  assert.deepEqual(spacePending.map(row => [row.id, row.ownership]), pending.map(row => [row.ref.id, row.ownership]))
  assert.deepEqual((await request(placements + '/21')).path, [])
  assert.deepEqual(refs(await request(objectPath(root) + '/placements')), [ref('placement', 25)])
  assert.deepEqual(await request(objectPath(ref('segment', 103)) + '/members'), [])
  await request(objectPath(ref('line', 101)), 'GET', undefined, 404)
  await request(objectPath(ref('segment', '0')), 'GET', undefined, 400)
  await request(objects, 'POST', undefined, 405)
  await request(placements, 'POST', { modelId: 1, spaceId: 11, anchor: null }, 400)

  const assignment = { expectRevision: pending[0].revision, anchor: pending[0].anchor }
  const update = (spaceId, status) => request(placements + '/10', 'PUT', { ...assignment, spaceId }, status)
  await update(103, 409)
  await update(104, 409)
  await update(999, 404)
  await update(202)
  assert.deepEqual((await request(placements + '/10')).ownership, { status: 'assigned', segmentId: 202 })
  assert.deepEqual((await request(placements + '?pending=true')).map(row => row.id), [21, 22, 23, 24])
  assert.deepEqual(refs((await request(objectPath(legacy))).ancestors), [root, ref('line', 12), ref('segment', 202)])
  assert.deepEqual(refs(await request(objectPath(root) + '/placements')), [ref('placement', 25), legacy])

  const unassigned = await request(placements, 'POST', { modelId: 1, spaceId: null, anchor: null })
  assert.deepEqual(refs(await request(objects + '/pending')), [...refs(pending.slice(1)), ref('placement', unassigned.id)])

  // A standalone asset catalog can still manage segments when there is no snapshot for a line.
  orders.delete(11)
  assert.deepEqual(refs(await request(objectPath(ref('line', 11)) + '/members')), [
    ref('segment', 101), ref('segment', 102), ref('segment', 103),
  ])
  assert.deepEqual((await request(objectPath(ref('placement', 22)))).object.ownership, { status: 'assigned', segmentId: 103 })
  await request(placements + '/21', 'PUT', { spaceId: 103, expectRevision: pending[1].revision, anchor: null })
  assert.deepEqual(refs(await request(objectPath(ref('segment', 103)) + '/members')), [ref('placement', 21), ref('placement', 22)])
})

test('空间主绑定独立于旧文件目录，冲突不落盘，解绑和失效均保留业务资料', async t => {
  const seed = seedCatalog()
  const { ctx, dataDir, exchange, request } = await fixture(t, seed)
  const service = ctx.get(engineeringBusinessService)
  const changes = []
  const brokenSubscriber = service.subscribe(() => { throw new Error('test subscriber') })
  const unsubscribe = service.subscribe(change => changes.push(change.kind))
  t.after(unsubscribe)
  t.after(brokenSubscriber)
  assert.deepEqual(await request(business), [])
  assert.deepEqual(refs(await request(objects + '/line/2/members')), [segment(3), segment(4), segment(5)])
  assert.equal((await exchange(business, 'POST', { object: segment(3), name: '跨源' }, {
    origin: 'https://example.invalid',
  })).status, 403)
  await request(business, 'POST', { object: ref('tunnel', 3), name: '类型与引用不符' }, 404)
  assert.deepEqual(changes, [])

  const { receipt, conflict } = oneBinding(await Promise.all(['巡检甲', '巡检乙'].map(name =>
    exchange(business, 'POST', { object: segment(3), name }),
  )))
  const path = business + '/' + receipt.id
  assert.match(conflict, new RegExp(receipt.id))
  assert.deepEqual(changes, ['business'])
  assert.equal((await request(business)).length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'catalog.json'), 'utf8')), seed)

  const summaries = await request(business + '/bindings?ref=tunnel:1&ref=line:2&ref=segment:3&ref=placement:3&ref=segment:3')
  assert.deepEqual(summaries.map(row => row.businessType.spaceKind), ['tunnel', 'line', 'segment'])
  assert.equal(summaries[2].binding.business.id, receipt.id)
  assert.equal((await service.listSummaries([segment(3)]))[0].binding.status, 'bound')
  assert.equal((await request(business + '?spaceKind=line')).length, 0)
  const documents = [{ title: '巡检记录', reference: 'https://example.invalid/inspection' }, { title: '验收原件', reference: 'archive:01' }]
  const saved = await request(path, 'PATCH', { expectRevision: 1, status: '已巡检', documents })
  assert.deepEqual(saved, { id: receipt.id, revision: 2 })
  await request(path, 'PATCH', { expectRevision: 1, documents: [] }, 409)
  await request(path + '/binding', 'PUT', { object: segment(4), expectRevision: 2 }, 409)

  const restartedReader = await fixture(t, undefined, { directory: dataDir })
  const read = await restartedReader.request(path)
  assert.equal(read.status.text, '已巡检')
  assert.ok(Number.isFinite(Date.parse(read.status.updatedAt)))
  assert.deepEqual(read.documents, documents)
  await request(path + '/binding', 'PUT', { object: null, expectRevision: 2 })
  assert.equal((await request(business + '?spaceKind=segment'))[0].binding, null)
  await request(path + '/binding', 'PUT', { object: ref('line', 2), expectRevision: 3 }, 409)
  oneBinding(await Promise.all([3, 4].map(id =>
    exchange(path + '/binding', 'PUT', { object: segment(id), expectRevision: 3 }),
  )))
  const current = await request(path)
  assert.equal(current.revision, 4)
  const missing = current.binding.object
  await request('/spaces/' + missing.id, 'DELETE', { expectRevision: 1 })
  assert.equal((await request(path)).binding.status, 'invalid')
  const [stale] = await request(business + '/bindings?ref=segment:' + missing.id)
  assert.equal(stale.binding.objectName, '旧目录段 ' + missing.id)
  await request(path + '/binding', 'PUT', { object: missing, expectRevision: 4 }, 404)
  await request(path + '/binding', 'PUT', { object: segment(5), expectRevision: 4 })
  const rebound = await request(path)
  assert.equal(rebound.id, receipt.id)
  assert.deepEqual(rebound.binding.object, segment(5))
  assert.deepEqual(rebound.status, read.status)
  assert.deepEqual(rebound.documents, documents)
  assert.deepEqual(changes, ['business', 'business', 'business', 'business', 'space', 'business'])
  for (const object of [ref('tunnel', 1), ref('line', 2)]) {
    const { id } = await request(business, 'POST', { object, name: object.kind + ' 业务实例' })
    assert.notEqual(id, receipt.id)
    assert.deepEqual((await request(business + '/' + id)).binding.object, object)
  }
  assert.deepEqual(refs(await request(objects + '/line/2/members')), [3, 4, 5].filter(id => id !== missing.id).map(segment))
})

test('普通摆放可逐实例定型，只有同类型业务实例能取得唯一主绑定', async t => {
  const { ctx, dataDir, exchange, request } = await fixture(t, seedCatalog())
  const model = await request('/models', 'POST', { name: '共享标牌模型' })
  const [left, right] = await Promise.all([null, 3].map(spaceId =>
    request(placements, 'POST', { modelId: model.id, spaceId, anchor: null }),
  ))
  const first = ref('placement', left.id)
  const second = ref('placement', right.id)
  const summaryPath = `${business}/bindings?ref=placement:${left.id}&ref=placement:${right.id}`
  assert.deepEqual((await request(summaryPath)).map(row => row.businessType), [null, null])
  const pending = await exchange(business, 'POST', { object: first, name: '未定型' })
  assert.equal(pending.status, 409)
  assert.match(pending.envelope.message, /先设置.*业务对象类型/)

  const typePath = row => `${business}/placements/${row.id}/type`
  const evacuation = await request(business + '/types', 'POST', { name: '疏散指示牌' })
  const speed = await request(business + '/types', 'POST', { name: '限速标志' })
  assert.notEqual(evacuation.id, speed.id)
  await request(business + '/types', 'POST', { name: ' 疏散指示牌 ' }, 409)
  const changes = []
  t.after(ctx.get(engineeringBusinessService).subscribe(change => changes.push(change.kind)))
  const typed = await request(typePath(left), 'PUT', { typeId: evacuation.id, expectRevision: 0 })
  await request(typePath(right), 'PUT', { typeId: speed.id, expectRevision: 0 })
  await request(typePath(left), 'PUT', { typeId: speed.id, expectRevision: 0 }, 409)
  assert.deepEqual(changes, ['business', 'business'])
  assert.equal((await request(objectPath(first))).object.revision, left.revision)
  assert.equal((await request(objectPath(second))).object.revision, right.revision)

  const restarted = await fixture(t, undefined, { directory: dataDir })
  assert.deepEqual(await restarted.request(summaryPath), [
    { object: first, businessType: evacuation, typeRevision: 1, binding: null },
    { object: second, businessType: speed, typeRevision: 1, binding: null },
  ])
  const { receipt, conflict } = oneBinding(await Promise.all(['指示牌甲', '指示牌乙'].map(name =>
    exchange(business, 'POST', { object: first, name }),
  )))
  assert.match(conflict, new RegExp(receipt.id))
  const path = business + '/' + receipt.id
  assert.deepEqual((await request(path)).businessType, evacuation)
  const blocked = await exchange(typePath(left), 'PUT', { typeId: speed.id, expectRevision: typed.revision })
  assert.equal(blocked.status, 409)
  assert.match(blocked.envelope.message, /先解除/)
  await request(path + '/binding', 'PUT', { object: null, expectRevision: receipt.revision })
  assert.deepEqual((await request(business + '?type=catalog:' + evacuation.id)).map(row => row.id), [receipt.id])
  const mismatch = await exchange(path + '/binding', 'PUT', { object: second, expectRevision: 2 })
  assert.equal(mismatch.status, 409)
  assert.match(mismatch.envelope.message, /类型.*不匹配/)
  await request(path + '/binding', 'PUT', { object: first, expectRevision: 2 })
  assert.equal((await request(summaryPath))[0].binding.business.id, receipt.id)
})

function legacyFans(seed) {
  const model = { id: 60, name: '射流风机', ownerMetaId: 61, tagIds: [], currentVersionId: null, enabled: true }
  seed.models.push(model)
  seed.templates.push({ id: 61, modelId: model.id, name: model.name, codePrefix: 'FAN', modules: [] })
  for (const id of [17, 18]) {
    seed.placements.push({ id, name: 'FAN-0' + id, modelId: model.id, metaModelId: 61, legacyTagId: 500 + id,
      spaceId: 3, anchor: null, revision: 1 })
  }
  return seed
}

test('旧元模型实例按原实例号登记一次，移段和重启后可按原身份读取解绑前的资料', async t => {
  const seed = legacyFans(seedCatalog())
  const first = await fixture(t, seed)
  const second = await fixture(t, undefined, { directory: first.dataDir })
  const path = business + '/17'
  const type = { kind: 'meta-model', metaModelId: 61, name: '射流风机' }
  const [, source] = await Promise.all([first.request(business), second.request(path)])
  assert.equal(source.name, 'FAN-017')
  assert.equal(source.id, '17')
  assert.deepEqual(source.businessType, type)
  assert.deepEqual(source.binding.object, ref('placement', 17))
  assert.equal((await first.request(business + '/18')).name, 'FAN-018')
  assert.deepEqual(JSON.parse(await readFile(join(first.dataDir, 'catalog.json'), 'utf8')), seed)
  const incoming = first.ctx.get(engineeringBusinessService)
  assert.deepEqual((await incoming.listInstances(type)).map(row => row.id), ['17', '18'])
  await first.request(business + '/517', 'GET', undefined, 404)
  await first.request(business + '/placements/17/type', 'PUT', { typeId: 61, expectRevision: 1 }, 409)

  const documents = [{ title: 'FAN-017 巡检资料', reference: 'archive:fan-017' }]
  const otherDocuments = [{ title: 'FAN-018 检修资料', reference: 'archive:fan-018' }]
  const saved = await first.request(path, 'PATCH', { expectRevision: source.revision, status: '正常运行', documents })
  await second.request(business + '/18', 'PATCH', { expectRevision: 1, status: '检修中', documents: otherDocuments })
  await first.request(placements + '/17', 'PUT', { spaceId: 4, anchor: null, expectRevision: 1 })
  assert.deepEqual(refs(await first.request(objects + '/segment/4/members')), [ref('placement', 17)])
  const moved = await first.request(path)
  assert.equal(moved.revision, saved.revision)
  assert.deepEqual(moved.binding, source.binding)
  assert.deepEqual(moved.documents, documents)
  await first.request(path + '/binding', 'PUT', { object: null, expectRevision: moved.revision })

  const restarted = await fixture(t, undefined, { directory: first.dataDir })
  const summaries = await restarted.request(business + '/bindings?ref=placement:17&ref=placement:18')
  assert.equal(summaries[0].binding, null)
  assert.deepEqual(summaries[0].businessType, type)
  assert.equal(summaries[1].binding.business.id, '18')
  const list = await restarted.request(business + '?type=meta-model:61')
  assert.deepEqual(list.map(row => row.id), ['17', '18'])
  const detached = await restarted.request(path)
  assert.equal(detached.name, 'FAN-017')
  assert.equal(detached.binding, null)
  assert.equal(detached.status.text, '正常运行')
  assert.deepEqual(detached.documents, documents)
  assert.deepEqual((await restarted.request(business + '/18')).documents, otherDocuments)
})

test('业务实例删除只允许未绑定或引用失效，显式删除的元模型实例不会自动重建', async t => {
  const seed = legacyFans(seedCatalog())
  const first = await fixture(t, seed)
  const path = id => business + '/' + id
  const service = first.ctx.get(engineeringBusinessService)
  // 先读一次目录，让旧元模型实例完成登记；后续删除事件才对应真实操作。
  await first.request(business)
  const changes = []
  t.after(service.subscribe(change => changes.push(change.kind)))

  const bound = await first.exchange(path(17), 'DELETE', { expectRevision: 1 })
  assert.equal(bound.status, 409)
  assert.match(bound.envelope.message, /请先解除有效绑定后再删除业务实例/)
  await first.request(path(17), 'DELETE', {}, 400)
  await first.request(path(17), 'DELETE', { expectRevision: -1 }, 400)
  await first.request(path(17), 'DELETE', { expectRevision: '1' }, 400)
  await first.request(path(17), 'DELETE', { expectRevision: 2 }, 409)
  await first.request(business + '/missing', 'DELETE', { expectRevision: 1 }, 404)
  assert.equal((await first.request(path(17))).name, 'FAN-017')

  await first.request(path(17) + '/binding', 'PUT', { object: null, expectRevision: 1 })
  const removed = await first.request(path(17), 'DELETE', { expectRevision: 2 })
  assert.deepEqual(removed, { id: '17' })
  await first.request(path(17), 'GET', undefined, 404)
  assert.deepEqual(changes, ['business', 'business'])
  assert.deepEqual((await first.request(business + '?type=meta-model:61')).map(row => row.id), ['18'])

  // 重启后摆放 17 仍在且已解绑，但显式删除的业务记录不会随自动登记复活。
  const restarted = await fixture(t, undefined, { directory: first.dataDir })
  await restarted.request(path(17), 'GET', undefined, 404)
  assert.deepEqual((await restarted.request(business)).map(row => row.id), ['18'])
  assert.deepEqual(refs(await restarted.request(objects + '/segment/3/members')), [ref('placement', 17), ref('placement', 18)])
  assert.equal((await restarted.request(business + '/bindings?ref=placement:17'))[0].binding, null)

  // 引用失效（原空间已删）也可删除；有效绑定的空间实例仍被拒绝。
  const spare = await restarted.request('/spaces', 'POST', { kind: 'segment', parentId: 2, name: '待删业务段' })
  const doomed = await restarted.request(business, 'POST', { object: segment(spare.id), name: '待删空间业务' })
  await restarted.request('/spaces/' + spare.id, 'DELETE', { expectRevision: spare.revision })
  assert.equal((await restarted.request(path(doomed.id))).binding.status, 'invalid')
  await restarted.request(path(doomed.id), 'DELETE', { expectRevision: doomed.revision })
  await restarted.request(path(doomed.id), 'GET', undefined, 404)
  const keeper = await restarted.request(business, 'POST', { object: segment(4), name: '有效绑定空间业务' })
  const blocked = await restarted.exchange(path(keeper.id), 'DELETE', { expectRevision: keeper.revision })
  assert.equal(blocked.status, 409)
  assert.match(blocked.envelope.message, /请先解除有效绑定/)
  assert.equal((await restarted.request(path(keeper.id))).binding.status, 'bound')
})

test('空间业务实例的类型名按现名读取，旧数据里的「工程单体」不会回显', async t => {
  const first = await fixture(t, seedCatalog())
  const created = await first.request(business, 'POST', { object: { kind: 'tunnel', id: 1 }, name: '旧名空间实例' })
  const file = join(first.dataDir, 'business-objects.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.instances = saved.instances.map(row => row.id === created.id
    ? { ...row, businessType: { ...row.businessType, name: '工程单体' } }
    : row)
  await writeFile(file, JSON.stringify(saved))

  const restarted = await fixture(t, undefined, { directory: first.dataDir })
  assert.deepEqual((await restarted.request(business + '/' + created.id)).businessType,
    { kind: 'space', spaceKind: 'tunnel', name: '隧道单体' })
  assert.deepEqual((await restarted.request(business + '?spaceKind=tunnel')).map(row => row.businessType.name), ['隧道单体'])
})

const databaseUrl = process.env.TUNNEL_TEST_POSTGRES_URL
test('PostgreSQL 旧目录与本地回退可读，跨宿主重复绑定与删除使用提交时的空间引用', { skip: !databaseUrl }, async t => {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const name = 'dsh_binding_test_' + process.pid
  await admin.query('CREATE DATABASE ' + name)
  const url = new URL(databaseUrl)
  url.pathname = '/' + name
  const database = new pg.Pool({ connectionString: url.href })
  const plugins = []
  t.after(async () => {
    await Promise.all(plugins.map(plugin => plugin.dispose()))
    await database.end()
    try { await admin.query('DROP DATABASE ' + name) } finally { await admin.end() }
  })

  const seed = legacyFans(seedCatalog())
  const first = await fixture(t, seed, { databaseUrl: url.href })
  plugins.push(first.plugin)
  const second = await fixture(t, undefined, { directory: first.dataDir, databaseUrl: url.href })
  plugins.push(second.plugin)
  const fanType = business + '?type=meta-model:61'
  const fans = await Promise.all([first, second].map(host => host.request(fanType)))
  for (const rows of fans) {
    assert.deepEqual(rows.map(row => [row.id, row.binding.object]), [['17', ref('placement', 17)], ['18', ref('placement', 18)]])
  }
  const fan = business + '/17'
  await first.request(fan, 'PATCH', { expectRevision: 1, status: '已巡检', documents: [{ title: '设备档案', reference: 'fan:17' }] })
  await second.request(fan + '/binding', 'PUT', { object: null, expectRevision: 2 })

  await first.request(business, 'POST', { object: segment(3), name: '本地旧目录回退' })
  assert.equal((await database.query('SELECT id FROM tunnel_view.catalog')).rowCount, 0)
  const newSpace = await first.request('/spaces', 'POST', { kind: 'segment', parentId: 2, name: '已入库的段' })
  assert.deepEqual(refs(await second.request(objects + '/line/2/members')), [segment(3), segment(4), segment(5), segment(newSpace.id)])
  assert.equal((await second.request(business + '?spaceKind=segment'))[0].name, '本地旧目录回退')
  const reopened = await fixture(t, undefined, { databaseUrl: url.href })
  plugins.push(reopened.plugin)
  const detached = await reopened.request(fan)
  assert.equal(detached.binding, null)
  assert.equal(detached.status.text, '已巡检')
  assert.equal(detached.documents[0].reference, 'fan:17')
  assert.equal((await reopened.request(fanType)).length, 2)

  const { receipt, conflict } = oneBinding(await Promise.all([first, second].map((host, index) =>
    host.exchange(business, 'POST', { object: segment(4), name: '跨宿主占用 ' + index }),
  )))
  assert.match(conflict, new RegExp(receipt.id))
  const path = business + '/' + receipt.id
  await first.request(path + '/binding', 'PUT', { expectRevision: 1, object: null })
  oneBinding(await Promise.all([first, second].map((host, index) =>
    host.exchange(path + '/binding', 'PUT', { expectRevision: 2, object: segment([4, 5][index]) }),
  )))
  assert.equal((await second.request(path)).revision, 3)

  const transaction = await database.connect()
  let pending
  try {
    await transaction.query('BEGIN')
    const { rows: [{ body }] } = await transaction.query('SELECT body FROM tunnel_view.catalog WHERE id = 1 FOR UPDATE')
    body.spaces = body.spaces.filter(row => row.id !== newSpace.id)
    await transaction.query('UPDATE tunnel_view.catalog SET body = $1, revision = revision + 1 WHERE id = 1', [body])
    pending = second.exchange(business, 'POST', { object: segment(newSpace.id), name: '不应保存' })
    let waiting = false
    for (let attempt = 0; attempt < 60 && !waiting; attempt++) {
      const { rows } = await database.query(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%tunnel_view.catalog%FOR SHARE%'`)
      waiting = rows.length > 0
      if (!waiting) await delay(20)
    }
    assert.ok(waiting, '绑定应等待空间删除事务提交')
    await transaction.query('COMMIT')
  } finally {
    await transaction.query('ROLLBACK')
    transaction.release()
    if (pending) assert.equal((await pending).status, 404)
  }
  assert.equal((await second.request(business + '?spaceKind=segment')).length, 2)

  const model = await first.request('/models', 'POST', { name: '并发定型用标牌' })
  const place = await first.request(placements, 'POST', { modelId: model.id, spaceId: null, anchor: null })
  const typePath = `${business}/placements/${place.id}/type`
  const evacuation = await first.request(business + '/types', 'POST', { name: '疏散指示牌' })
  const speed = await second.request(business + '/types', 'POST', { name: '限速标志' })
  const typed = await first.request(typePath, 'PUT', { typeId: evacuation.id, expectRevision: 0 })
  const [, created] = await Promise.all([
    first.exchange(typePath, 'PUT', { typeId: speed.id, expectRevision: typed.revision }).then(result => {
      if (result.status !== 200) assert.match(result.envelope.message, /先解除/)
      assert.ok([200, 409].includes(result.status))
    }),
    second.request(business, 'POST', { object: ref('placement', place.id), name: '跨宿主并发绑定' }),
  ])
  const [summary] = await first.request(business + '/bindings?ref=placement:' + place.id)
  assert.equal((await second.request(objectPath(ref('placement', place.id)))).object.revision, place.revision)
  assert.equal(summary.binding.business.id, created.id)
  assert.deepEqual(summary.businessType, (await second.request(business + '/' + created.id)).businessType)

  // DELETE：有效绑定 409；空间删除后的引用失效记录可删；未知 404；删除写入墓碑，跨宿主与重启均不复活。
  const legacyRow = (await first.request(business + '?spaceKind=segment')).find(row => row.name === '本地旧目录回退')
  assert.ok(legacyRow)
  await first.request(business + '/' + legacyRow.id, 'DELETE', { expectRevision: legacyRow.revision }, 409)
  const spare = await first.request('/spaces', 'POST', { kind: 'segment', parentId: 2, name: 'PG 待删业务段' })
  const doomed = await first.request(business, 'POST', { object: segment(spare.id), name: 'PG 待删空间业务' })
  await second.request('/spaces/' + spare.id, 'DELETE', { expectRevision: spare.revision })
  assert.equal((await first.request(business + '/' + doomed.id)).binding.status, 'invalid')
  await first.request(business + '/' + doomed.id, 'DELETE', { expectRevision: doomed.revision + 1 }, 409)
  await first.request(business + '/' + doomed.id, 'DELETE', { expectRevision: doomed.revision })
  await second.request(business + '/' + doomed.id, 'GET', undefined, 404)
  await second.request(business + '/404-not-found', 'DELETE', { expectRevision: 1 }, 404)

  await second.request(fan, 'DELETE', { expectRevision: detached.revision })
  await first.request(fan, 'GET', undefined, 404)
  const afterDelete = await fixture(t, undefined, { databaseUrl: url.href })
  plugins.push(afterDelete.plugin)
  assert.deepEqual((await afterDelete.request(fanType)).map(row => row.id), ['18'])
  const { rows: retiredRows } = await database.query('SELECT id FROM tunnel_view.business_retired_instances')
  assert.deepEqual(retiredRows.map(row => row.id), ['17'])
})

const groupings = '/assembly-groupings'
const groupingInput = {
  name: '机电设备',
  levels: ['隧道单体', '线路', '风机'],
  nodes: [
    { id: -1, parentId: null, name: '田东隧道', devices: [] },
    { id: -2, parentId: -1, name: '左线', devices: [17] },
    { id: -3, parentId: -1, name: '右线', devices: [18] },
  ],
}

async function seedGroupingFixture(t, databaseUrl, seed = seedCatalog()) {
  legacyFans(seed)
  const host = await fixture(t, seed, { databaseUrl })
  await host.request('/spaces/import', 'POST')
  return host
}

test('动态装配分组可增删改，节点编号稳定且设备解析标记失效', async t => {
  const { request, exchange, dataDir } = await seedGroupingFixture(t)
  assert.deepEqual(await request(groupings), [])
  const created = await request(groupings, 'POST', groupingInput)
  assert.equal(created.id, 1)
  assert.equal(created.revision, 1)
  assert.ok(created.nodes.every(node => node.id > 0))
  const [root, left, right] = created.nodes
  assert.equal(root.parentId, null)
  assert.equal(left.devices[0], 17)
  assert.equal(right.devices[0], 18)

  const detail = await request(groupings + '/1')
  assert.deepEqual(detail.nodes.map(node => node.name), ['田东隧道'])
  assert.equal(detail.nodes[0].children.length, 2)
  assert.deepEqual(detail.devices, [
    { id: 17, name: 'FAN-017', missing: false },
    { id: 18, name: 'FAN-018', missing: false },
  ])
  await request(groupings + '/99', 'GET', undefined, 404)

  const renamed = await request(groupings + '/1', 'PUT', {
    name: '机电设备（更新）', levels: groupingInput.levels,
    nodes: [
      { ...root, name: '田东隧道（改名）' },
      { ...left, devices: [17, 18] },
      { ...right, devices: [] },
    ],
    expectRevision: created.revision,
  })
  assert.equal(renamed.nodes[0].id, root.id, '改名后节点编号保持不变')
  assert.equal(renamed.revision, 2)
  assert.equal((await request(groupings + '/1')).devices.length, 2)

  await request(groupings + '/1', 'PUT', {
    name: '旧修订', levels: groupingInput.levels, nodes: renamed.nodes, expectRevision: 1,
  }, 409)
  await request(groupings + '/1', 'PUT', {
    name: '同一设备', levels: groupingInput.levels,
    nodes: [{ ...root }, { ...left, devices: [17, 17] }, { ...right, devices: [] }], expectRevision: 2,
  }, 400)
  await request(groupings + '/1', 'PUT', {
    name: '设备放错层', levels: groupingInput.levels,
    nodes: [{ ...root, devices: [17] }, { ...left, devices: [] }, { ...right, devices: [] }], expectRevision: 2,
  }, 400)
  await request(groupings + '/1', 'PUT', {
    name: '只有一层', levels: ['设备'], nodes: [{ ...root }, { ...left }, { ...right }], expectRevision: 2,
  }, 400)

  const saved = JSON.parse(await readFile(new URL('file://' + dataDir + '/assembly-groupings.json'), 'utf8'))
  assert.equal(saved.groupings.length, 1)
  assert.equal(saved.groupings[0].revision, 2)

  await request(groupings + '/1', 'DELETE', { expectRevision: 2 })
  assert.deepEqual(await request(groupings), [])
  assert.equal((await exchange(groupings + '/1', 'DELETE', { expectRevision: 2 })).status, 404)
})

test('分组变更通过装配事件流发布，设备被移除后详情保留失效记录', async t => {
  const { ctx, request } = await seedGroupingFixture(t)
  const service = ctx.get('tunnelEngineeringBusiness')
  const seen = []
  const unsubscribe = service.subscribe(change => seen.push(change))
  t.after(unsubscribe)
  await request(groupings, 'POST', groupingInput)
  assert.deepEqual(seen, [{ kind: 'grouping' }])

  const detail = await request(groupings + '/1')
  assert.equal(detail.devices[0].missing, false)
  assert.equal(detail.devices[1].name, 'FAN-018')
  const ordinary = await request('/models', 'POST', { name: '失效设备测试' })
  const placement = await request(placements, 'POST', { modelId: ordinary.id, spaceId: 3, anchor: null })
  const transient = await request(groupings, 'POST', { ...groupingInput, name: '失效明细',
    nodes: [{ id: -1, parentId: null, name: '田东隧道', devices: [] },
      { id: -2, parentId: -1, name: '左线', devices: [placement.id] }] })
  assert.equal((await request(groupings + '/' + transient.id)).devices[0].missing, false)
  await request(placements + '/' + placement.id, 'DELETE', { expectRevision: placement.revision })
  const stale = await request(groupings + '/' + transient.id)
  assert.equal(stale.devices[0].name, '#' + placement.id)
  assert.equal(stale.devices[0].missing, true)
})

test('装配变更在首次查询期间抵达时，刷新结果保留，迟到的旧响应被丢弃', async t => {
  const client = new QueryClient()
  const queryKey = ['engineering-business', 'types']
  const first = Promise.withResolvers()
  let requests = 0
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => {
      requests += 1
      return requests === 1 ? first.promise : []
    },
  })
  const unsubscribe = observer.subscribe(() => {})
  t.after(() => { unsubscribe(); client.clear() })
  assert.equal(observer.getCurrentResult().fetchStatus, 'fetching')
  assert.equal(observer.getCurrentResult().data, undefined)

  const refresh = refreshQueries(client, { queryKey: ['engineering-business'] })
  first.resolve(['交通信号灯'])
  await refresh
  assert.equal(requests, 2)
  assert.deepEqual(observer.getCurrentResult().data, [])
})
