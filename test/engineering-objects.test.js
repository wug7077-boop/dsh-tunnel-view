import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as assets from 'dsh-tunnel-view/assets'
import { engineeringObjectsService } from 'dsh-tunnel-view/engineering-objects-contract'

const ref = (kind, id) => ({ kind, id })
const refs = rows => rows.map(row => row.ref)
const objects = '/engineering-objects'
const placements = '/spaces/placements'
const objectPath = ({ kind, id }) => objects + '/' + kind + '/' + id
const world = { kind: 'world', position: [1, 2, 3], rotation: [0, 0, 0] }

async function fixture(t, storedCatalog) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tunnel-assembly-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  if (storedCatalog) await writeFile(join(dataDir, 'catalog.json'), JSON.stringify(storedCatalog))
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
  const plugin = await ctx.plugin(assets, { dataDir, spaceSeed: { id: 10, name: '验收隧道', lineIds: [11, 12] } }).await()
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    for (const [prefix, handler] of routes) {
      if (path === prefix || path.startsWith(prefix + '/')) return handler(req, res)
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))

  async function request(path, method = 'GET', body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/twin/api' + path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const envelope = await response.json()
    assert.equal(response.status, status, method + ' ' + path + ' ' + (envelope.message ?? ''))
    assert.equal(envelope.code, status === 200 ? 0 : status)
    return envelope.data
  }
  return { ctx, plugin, orders, request }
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
