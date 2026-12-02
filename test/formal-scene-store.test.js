import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as formal from 'dsh-tunnel-view/formal-scene'
import { openFormalSceneStore } from '../dist/formal-scene-store.js'

test('数据库仅在初始化读取种子，保存完整空间选择、原始资产和镜头', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-seed-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'scene.sqlite'), catalogFile: join(dir, 'catalog.json'), spaceBindingsFile: join(dir, 'spaces.json') }
  const source = await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url), 'utf8')
  const selection = { usesOriginal: false, spaceIds: [1], excludeSpaceIds: [2], excludeModelIds: [3], excludePlacementIds: [4],
    includeModelIds: [5], includePlacementIds: [6] }
  const spaceSource = JSON.stringify({ revision: 7, byContainer: { 'scene-s0': selection, 'scene-s1': [9] } })
  await writeFile(config.catalogFile, source)
  await writeFile(config.spaceBindingsFile, spaceSource)
  const store = await openFormalSceneStore(config, () => undefined)
  const first = await store.snapshot()
  assert.equal(first.revision, 7)
  assert.deepEqual(first.byContainer['scene-s0'], selection)
  assert.deepEqual(first.byContainer['scene-s1'].spaceIds, [9])
  assert.deepEqual(first.catalog.legacyAssets, JSON.parse(source).legacyAssets)
  const c = await store.getContainer('scene-s0')
  assert.ok(c.cameras.length)
  const changed = await store.saveContainer(c.id, { expectRevision: c.revision, name: '更新', cameras: [] })
  await store.close()
  assert.equal(await readFile(config.catalogFile, 'utf8'), source)
  assert.equal(await readFile(config.spaceBindingsFile, 'utf8'), spaceSource)
  await rm(config.catalogFile)
  await rm(config.spaceBindingsFile)
  const reopened = await openFormalSceneStore(config, () => undefined)
  t.after(reopened.close)
  assert.deepEqual(await reopened.getContainer(c.id), changed)
  assert.equal((await reopened.snapshot()).revision, 8)
})

test('布局预置计算互不重叠的槽位，校验启用状态、修订和内置布局', async t => {
  const store = await openFormalSceneStore({ stateFile: ':memory:' }, () => undefined)
  t.after(store.close)
  const { id, revision } = await store.saveContainer(null, { name: '新容器' })
  for (const [gridTemplate, count] of Object.entries({ single: 1, 'dual-h': 2, 'dual-v': 2, 'triple-work': 3, quad: 4 })) {
    const l = await store.saveLayout(null, { name: gridTemplate, gridTemplate, slots: Array.from({ length: count }, () => ({ containerId: id })) })
    assert.equal(l.builtin, false)
    const rects = l.slots.map(s => s.rect)
    for (const [i, r] of rects.entries()) {
      assert.ok(r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x+r.w <= 1 && r.y+r.h <= 1)
      assert.ok(rects.slice(0,i).every(p => p.x+p.w <= r.x || p.y+p.h <= r.y || r.x+r.w <= p.x || r.y+r.h <= p.y))
    }
    assert.equal((await store.saveLayout(l.id, { expectRevision: 1, name: '更新' })).name, '更新')
    await assert.rejects(store.deleteLayout(l.id, 1), { status: 409 })
    await store.deleteLayout(l.id, 2)
  }
  for (const id of ['layout-overview', 'layout-work']) {
    const layout = await store.getLayout(id)
    assert.equal(layout.builtin, true)
    await assert.rejects(store.deleteLayout(id, layout.revision), { status: 409 })
  }
  await store.saveContainer(id, { enabled: false, expectRevision: revision })
  for (const containerId of [id, 'unknown']) {
    await assert.rejects(store.saveLayout(null, { name: '无效', slots: [{ containerId }] }), { status: 400 })
  }
})

test('实时目录与客户端发现在线创建的布局；历史无效槽位保留各自的占位', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-live-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'formal.sqlite'), catalogFile: join(dir, 'catalog.json'),
    environmentBindingsFile: join(dir, 'environment.json') }
  const seed = JSON.parse(await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url)))
  seed.containers[0].enabled = false
  seed.layouts[1].config.slots[0].initial.templateId = 'missing'
  await writeFile(config.catalogFile, JSON.stringify(seed))
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide('tunnelSceneAssets', { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) })
  await ctx.plugin(formal, config).await()
  t.after(() => ctx.fiber.dispose())
  for (const layout of seed.layouts) {
    const result = await routes.get('/twin/api/formal-scene').resource(new Request('http://local/?layout=' + layout.id))
    assert.equal(result.status, 200)
    const { slots } = await result.json()
    assert.match(slots[0].placeholder, /已停用或不存在/)
    assert.ok(slots.slice(1).every(s => !s.placeholder))
  }
  const missing = await routes.get('/twin/api/formal-scene').resource(new Request('http://local/?layout=absent'))
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('cache-control'), 'no-store')
  const directory = ctx.get('tunnelFormalContainerDirectory')
  const store = await openFormalSceneStore(config, () => undefined)
  t.after(store.close)
  const c = await store.saveContainer(null, { name: '实时容器' })
  assert.equal(await directory.hasContainer(c.id), true)
  assert.ok((await directory.listContainers()).some(row => row.id === c.id))
  await ctx.get('tunnelFormalEnvironmentBindings').save(c.id, 'private-to-first-container', 1)
  const l = await store.saveLayout(null, { name: '实时布局', slots: [{ containerId: c.id }] })
  const response = Object.assign(new EventEmitter(), {
    writeHead(status) { assert.equal(status, 200) },
    write(event) { assert.match(event, /event: connected/); return true }, end() {},
  })
  await routes.get('/twin/api/formal-scene/client').handler({ method: 'GET', headers: {}, url: '/?layout='+l.id }, response)
  response.emit('close')
  await store.deleteLayout(l.id, l.revision)
  await store.deleteContainer(c.id, { expectRevision: c.revision })
  assert.equal(await directory.hasContainer(c.id), false)
  const survivors = await ctx.get('tunnelFormalEnvironmentBindings').read()
  assert.deepEqual(survivors.containers.map(row => row.id), seed.containers.map(row => row.id))
  assert.equal(Object.hasOwn(survivors.overrides, c.id), false)
  await store.saveContainer(null, { id: c.id, name: '新容器' })
  const restored = await ctx.get('tunnelFormalEnvironmentBindings').read()
  assert.equal(restored.containers.find(row => row.id === c.id).presetId, null)
})

const databaseUrl = process.env.TUNNEL_TEST_POSTGRES_URL
test('PostgreSQL 双宿主同时初始化，绑定布局与停用容器只能提交一方', { skip: !databaseUrl }, async t => {
  const { Pool } = await import('pg')
  const admin = new Pool({ connectionString: databaseUrl })
  const name = 'dsh_formal_test_' + process.pid
  await admin.query('CREATE DATABASE ' + name)
  const dir = await mkdtemp(join(tmpdir(), 'formal-pg-'))
  const url = new URL(databaseUrl)
  url.pathname = '/' + name
  const config = { storageConfigFile: join(dir, 'storage.json') }
  const stores = []
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()))
    await rm(dir, { force: true, recursive: true })
    try { await admin.query('DROP DATABASE ' + name) } finally { await admin.end() }
  })
  await writeFile(config.storageConfigFile, JSON.stringify({ databaseUrl: url.href,
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' } }))
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let cleans = 0
  const plugins = { list: () => [], describeBindings: async () => [], async cleanupBindings() {
    cleans++
    entered.resolve()
    await release.promise
  } }
  await Promise.all([1, 2].map(async () => stores.push(await openFormalSceneStore(config, () => plugins))))
  const [a, b] = stores
  const c = await a.saveContainer(null, { name: '竞态测试' })
  assert.deepEqual(await b.getContainer(c.id), c)
  const results = await Promise.allSettled([
    a.saveLayout(null, { name: '绑定', slots: [{ containerId: c.id }] }),
    b.saveContainer(c.id, { expectRevision: c.revision, enabled: false }),
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const [first] = results
  if (first.status === 'fulfilled') {
    assert.equal(results[1].reason.status, 409)
    await b.deleteLayout(first.value.id, first.value.revision)
  } else assert.equal(first.reason.status, 400)
  const deleting = a.deleteContainer(c.id, { expectRevision: (await b.getContainer(c.id)).revision })
  await entered.promise
  try {
    assert.equal(await b.recover(), false)
    await assert.rejects(b.saveContainer(null, { id: c.id, name: '过早复用' }), { status: 409 })
  } finally { release.resolve() }
  await deleting
  assert.equal(cleans, 1)
  assert.equal(await b.hasContainer(c.id), false)
})

test('仅有业务行时补齐目录元数据，旧五格保留原始顺序与非均匀矩形', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'formal-legacy-layout-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'formal.sqlite'), catalogFile: join(dir, 'catalog.json') }
  const seed = JSON.parse(await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url)))
  const slot = seed.layouts[0].config.slots[0]
  const slots = [0.5, 0.3, 0.2, 0.1, 0].map((x, i) => ({ ...slot, id: 's'+i,
    rect: { x, y: 0, w: i === 0 ? 0.5 : i === 1 ? 0.2 : 0.1, h: 1 } }))
  seed.layouts.push({ id: 'old-five', name: '五格', revision: 2, config: { slots } })
  await writeFile(config.catalogFile, JSON.stringify(seed))
  const first = await openFormalSceneStore(config, () => undefined)
  assert.equal((await first.getLayout('old-five')).gridTemplate, 'custom')
  assert.deepEqual((await first.getLayout('old-five')).slots.map(s => s.rect), slots.map(s => s.rect))
  await assert.rejects(first.saveLayout(null, { name: '新五格', gridTemplate: 'custom', slots }), { status: 400 })
  await first.close()
  await rm(config.catalogFile)
  for (const table of ['scene_layouts', 'scene_containers']) {
    const raw = new DatabaseSync(config.stateFile)
    raw.exec('DELETE FROM scene_directory_state')
    if (table === 'scene_layouts') raw.exec('DELETE FROM scene_containers')
    else raw.exec("DELETE FROM scene_layouts; INSERT INTO scene_containers(id,name,template_kind,cameras,asset_selection,definition,revision,sort_order) VALUES ('kept','kept','custom','[]','{}','{}',1,0)")
    raw.close()
    const reopened = await openFormalSceneStore(config, () => undefined)
    if (table === 'scene_layouts') {
      assert.equal((await reopened.getLayout('old-five')).revision, 2)
      assert.deepEqual(await reopened.listContainers(), [])
    } else {
      assert.deepEqual((await reopened.listContainers()).map(c => c.id), ['kept'])
      assert.deepEqual(await reopened.listLayouts(), [])
    }
    await reopened.close()
  }
})

test('待处理的布局读取在卸载后结束请求，新绑定拒绝旧容器的成功回执', async t => {
  const { Readable } = await import('node:stream')
  const { registerViewportClients } = await import('../dist/formal-viewport-clients.js')
  const lookup = Promise.withResolvers(), command = Promise.withResolvers()
  const layout = { id: 'layout-overview', name: '总览', slots: [{ id: 's', name: '单格', initial: { templateId: 'old' } }] }
  let handler, dispose, paused = false, pageId
  const ctx = { effect(register) { dispose = register() }, get() { return { register(route) { handler = route.handler; return () => {} } } } }
  const clients = registerViewportClients(ctx, () => paused ? lookup.promise : Promise.resolve([layout]))
  t.after(dispose)
  const req = { method: 'GET', headers: {}, url: '/?layout=layout-overview' }
  const response = Object.assign(new EventEmitter(), { writeHead() {}, end() {}, write(event) {
    const data = JSON.parse(event.split('\ndata: ')[1]).data
    if (event.startsWith('event: connected')) pageId = data.pageId
    else command.resolve(data)
    return true
  } })
  await handler(req, response)
  layout.slots[0].initial.templateId = 'replacement'
  const abort = new AbortController()
  const outcome = clients.operate({ page: 'overview' }, { action: 'focus', object: { id: 1, kind: 'placement' } }, abort.signal)
  const sent = await command.promise
  assert.equal(sent.command.expectedContainerId, 'replacement')
  const invalid = { ...sent.command, status: 'applied', containerId: 'old', instanceId: 'old', placementIds: [1], drawnPlacementIds: [1],
    camera: { position: [0,0,1], target: [0,0,0] } }
  const post = Object.assign(Readable.from([Buffer.from(JSON.stringify({ id: sent.id, pageId, result: invalid }))]),
    { method: 'POST', headers: { 'content-type': 'application/json' } })
  const rejected = { setHeader() {}, end() {} }
  await handler(post, rejected)
  assert.equal(rejected.statusCode, 400)
  abort.abort()
  assert.equal((await outcome).status, 'receipt-unavailable')
  paused = true
  let ended = false
  const pending = handler(req, { writeHead() { assert.fail('disposed') }, write() { assert.fail('disposed') }, end() { ended = true } })
  dispose()
  lookup.resolve([layout])
  await pending
  assert.equal(ended, true)
})
