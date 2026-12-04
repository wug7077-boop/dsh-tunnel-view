import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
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
  // 新建自定义容器默认不再沿用原场景范围，显式传入 selection 时以传入值为准。
  const { assetSelection } = await store.getContainer(id)
  assert.deepEqual(assetSelection, { usesOriginal: false, spaceIds: [], excludeSpaceIds: [], excludeModelIds: [],
    excludePlacementIds: [], includeModelIds: [], includePlacementIds: [] })
  const explicit = await store.saveContainer(null, { name: '显式范围' }, { usesOriginal: true, spaceIds: [1],
    excludeSpaceIds: [], excludeModelIds: [], excludePlacementIds: [], includeModelIds: [], includePlacementIds: [] })
  assert.deepEqual(explicit.assetSelection, { usesOriginal: true, spaceIds: [1], excludeSpaceIds: [], excludeModelIds: [],
    excludePlacementIds: [], includeModelIds: [], includePlacementIds: [] })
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
  const store = await openFormalSceneStore({ stateFile: config.stateFile }, () => undefined)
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
  const file = JSON.parse(await readFile(config.environmentBindingsFile))
  assert.equal(file.overrides[c.id], 'private-to-first-container')
  assert.equal(file.generations[c.id], c.generation)
  await store.saveContainer(null, { id: c.id, name: '新容器' })
  const restored = await ctx.get('tunnelFormalEnvironmentBindings').read()
  assert.equal(restored.containers.find(row => row.id === c.id).presetId, null)
  // 同文件的宿主删除时，旧覆盖和代号同时从文件移除。
  const local = await openFormalSceneStore(config, () => undefined)
  try {
    const fresh = await local.getContainer(c.id)
    await ctx.get('tunnelFormalEnvironmentBindings').save(c.id, 'new-preset', restored.revision)
    await local.deleteContainer(c.id, { expectRevision: fresh.revision })
    const cleaned = JSON.parse(await readFile(config.environmentBindingsFile))
    assert.equal(Object.hasOwn(cleaned.overrides, c.id), false)
    assert.equal(Object.hasOwn(cleaned.generations, c.id), false)
  } finally { await local.close() }
})

test('PostgreSQL formal scene opens and writes with DML-only runtime grants', { skip: !databaseUrl }, async t => {
  const { config, stores, runtimeConfig } = await postgresFixture(t)
  const owner = await openFormalSceneStore(config, () => undefined)
  await owner.close()

  const runtime = await openFormalSceneStore(await runtimeConfig(), () => undefined)
  stores.push(runtime)
  const container = await runtime.saveContainer(null, { name: 'Runtime scene' })
  assert.deepEqual(await runtime.getContainer(container.id), container)
})

test('PostgreSQL 双宿主同时初始化，绑定布局与停用容器只能提交一方', { skip: !databaseUrl }, async t => {
  const { stores, config } = await postgresFixture(t)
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

test('PostgreSQL 清理会话超时与连接丢失分别保护正在运行的钩子', { skip: !databaseUrl }, async t => {
  const { admin, database, name, stores, config } = await postgresFixture(t)
  await admin.query(`ALTER DATABASE ${name} SET idle_in_transaction_session_timeout TO '800ms'`)
  let binding, entered, release
  let peerCalls = 0
  function registry(cleanupBindings) {
    return { list: () => [], describeBindings: async () => [], cleanupBindings }
  }
  const owner = await openFormalSceneStore(config, () => registry(async () => {
    entered.resolve()
    await release.promise
    binding = undefined
  }))
  stores.push(owner)
  const peer = await openFormalSceneStore(config, () => registry(async () => { peerCalls++; binding = undefined }))
  stores.push(peer)
  async function backend() {
    const { rows } = await admin.query(`SELECT pid,state,xact_start FROM pg_stat_activity a
      WHERE datname=$1 AND application_name='formal-scene-cleanup'
      AND EXISTS (SELECT FROM pg_locks WHERE pid=a.pid AND locktype='advisory' AND granted)`, [name])
    return rows[0]
  }
  async function pending() {
    binding = 'original'
    entered = Promise.withResolvers()
    release = Promise.withResolvers()
    const c = await owner.saveContainer(null, { name: '清理中' })
    const result = owner.deleteContainer(c.id, { expectRevision: c.revision }).then(value => value, error => ({ error }))
    await entered.promise
    return { c, result }
  }
  await t.test('钩子超过空闲事务时限仍持有非事务会话锁', async () => {
    const { result } = await pending()
    try {
      const pid = (await backend()).pid
      await new Promise(resolve => setTimeout(resolve, 1100))
      assert.deepEqual(await backend(), { pid, state: 'idle', xact_start: null })
      assert.equal(await peer.recover(), false)
      assert.equal(peerCalls, 0)
    } finally { release.resolve() }
    assert.deepEqual(await result, { deleted: true })
  })
  await t.test('锁连接终止后保留墓碑至旧回调结算，新一代绑定保持完好', async () => {
    const { c, result } = await pending()
    try {
      const { pid } = await backend()
      const { rows: [terminated] } = await admin.query('SELECT pg_terminate_backend($1, 3000) AS ok', [pid])
      assert.equal(terminated.ok, true)
      assert.equal(await backend(), undefined)
      const { rows: [claim] } = await database.query('SELECT cleanup_owner FROM tunnel_view.scene_containers WHERE id=$1', [c.id])
      assert.equal(await peer.recoverQuiescedClaim(c.id, c.generation, claim.cleanup_owner), false)
      assert.equal(await peer.recover(), false)
      await assert.rejects(peer.saveContainer(null, { id: c.id, name: '复用' }), { status: 409 })
      assert.equal(peerCalls, 0)
      assert.equal(binding, 'original')
    } finally { release.resolve() }
    assert.equal((await result).error?.status, 503)
    assert.equal(binding, undefined)
    assert.equal(await peer.recover(), true)
    assert.equal(peerCalls, 1)
    const fresh = await peer.saveContainer(null, { id: c.id, name: '新一代' })
    assert.notEqual(fresh.generation, c.generation)
    binding = 'replacement'
    assert.equal(await owner.recover(), true)
    assert.equal(binding, 'replacement')
  })
})

test('PostgreSQL 钩子结算后释放令牌遇到锁超时，同一进程重试可完成清理', { skip: !databaseUrl }, async t => {
  const { admin, database, name, stores, config } = await postgresFixture(t)
  await admin.query(`ALTER DATABASE ${name} SET lock_timeout TO '200ms'`)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const plugins = { list: () => [], describeBindings: async () => [], async cleanupBindings() {
    if (++calls === 1) {
      entered.resolve()
      await release.promise
      throw Error('首次清理失败')
    }
  } }
  const store = await openFormalSceneStore(config, () => plugins)
  stores.push(store)
  const c = await store.saveContainer(null, { name: '重试释放' })
  const blocker = await database.connect()
  try {
    const deleting = store.deleteContainer(c.id, { expectRevision: c.revision })
    await entered.promise
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM tunnel_view.scene_directory_state WHERE id=1 FOR UPDATE')
    release.resolve()
    await assert.rejects(deleting, { code: '55P03' })
    const { rows: [pending] } = await blocker.query('SELECT deleting,cleanup_owner FROM tunnel_view.scene_containers WHERE id=$1', [c.id])
    assert.equal(pending.deleting, true)
    assert.ok(pending.cleanup_owner)
  } finally {
    release.resolve()
    await blocker.query('ROLLBACK')
    blocker.release()
  }
  assert.equal(await store.recover(), true)
  assert.equal(calls, 2)
  const replacement = await store.saveContainer(null, { id: c.id, name: '已恢复' })
  assert.notEqual(replacement.generation, c.generation)
})

test('PostgreSQL 旧 UUID 所有者只能按已核实的墓碑代号和令牌显式恢复', { skip: !databaseUrl }, async t => {
  const { database, stores, config } = await postgresFixture(t)
  const original = await openFormalSceneStore(config, () => undefined)
  const c = await original.saveContainer(null, { name: '升级前的容器' })
  await original.close()
  const { rows: [claim] } = await database.query(`UPDATE tunnel_view.scene_containers SET deleting=TRUE,cleanup_owner=gen_random_uuid()::text
    WHERE id=$1 RETURNING cleanup_owner`, [c.id])
  const owner = claim.cleanup_owner
  assert.match(owner, /^[a-f0-9-]{36}$/)
  const cleaned = []
  const store = await openFormalSceneStore(config, () => ({ list: () => [], async cleanupBindings(id) { cleaned.push(id) } }))
  stores.push(store)
  assert.equal(await store.recover(), false)
  assert.equal(await store.recoverQuiescedClaim(c.id, 'other-generation', owner), false)
  assert.equal(await store.recoverQuiescedClaim(c.id, c.generation, 'other-owner'), false)
  assert.deepEqual(cleaned, [])
  await assert.rejects(store.saveContainer(null, { id: c.id, name: '过早复用' }), { status: 409 })
  assert.equal(await store.recoverQuiescedClaim(c.id, c.generation, owner), true)
  assert.deepEqual(cleaned, [c.id])
  const replacement = await store.saveContainer(null, { id: c.id, name: '已恢复' })
  assert.notEqual(replacement.generation, c.generation)
  assert.equal(await store.recoverQuiescedClaim(c.id, c.generation, owner), false)
  assert.deepEqual(cleaned, [c.id])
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

test('待处理的布局读取在卸载后结束请求，编号不同或同编号前一代的成功回执均被拒绝', async t => {
  const { Readable } = await import('node:stream')
  const { registerViewportClients } = await import('../dist/formal-viewport-clients.js')
  const lookup = Promise.withResolvers(), command = Promise.withResolvers()
  const store = await openFormalSceneStore({ stateFile: ':memory:' }, () => undefined)
  t.after(store.close)
  const layout = await store.getLayout('layout-overview')
  const slotId = layout.slots[0].id
  const original = await store.getContainer(layout.slots[0].containerId)
  let handler, dispose, paused = false, pageId
  const ctx = { effect(register) { dispose = register() }, get() { return { register(route) { handler = route.handler; return () => {} } } } }
  const clients = registerViewportClients(ctx, () => paused ? lookup.promise : store.viewportLayouts())
  t.after(dispose)
  const req = { method: 'GET', headers: {}, url: '/?layout=layout-overview' }
  const response = Object.assign(new EventEmitter(), { writeHead() {}, end() {}, write(event) {
    const data = JSON.parse(event.split('\ndata: ')[1]).data
    if (event.startsWith('event: connected')) pageId = data.pageId
    else command.resolve(data)
    return true
  } })
  await handler(req, response)
  const alternate = await store.saveLayout(layout.id, { expectRevision: layout.revision, slots: [{ containerId: 'scene-s1' }] })
  await store.deleteContainer(original.id, { expectRevision: original.revision })
  const replacement = await store.saveContainer(null, { id: original.id, name: '新一代容器' })
  const rebound = await store.saveLayout(layout.id, { expectRevision: alternate.revision, slots: [{ containerId: original.id }] })
  const abort = new AbortController()
  const outcome = clients.operate({ page: 'overview' }, { action: 'focus', object: { id: 1, kind: 'placement' } }, abort.signal)
  const sent = await command.promise
  assert.equal(sent.command.viewport.slotId, slotId)
  assert.equal(sent.command.expectedContainerId, original.id)
  assert.equal(sent.command.containerGeneration, replacement.generation)
  assert.notEqual(replacement.generation, original.generation)
  const invalid = { ...sent.command, status: 'applied', containerId: 'old', instanceId: 'old', placementIds: [1], drawnPlacementIds: [1],
    camera: { position: [0,0,1], target: [0,0,0] } }
  async function rejectedReceipt(result) {
    const post = Object.assign(Readable.from([Buffer.from(JSON.stringify({ id: sent.id, pageId, result }))]),
      { method: 'POST', headers: { 'content-type': 'application/json' } })
    const rejected = { setHeader() {}, end() {} }
    await handler(post, rejected)
    assert.equal(rejected.statusCode, 400)
  }
  await rejectedReceipt(invalid)
  await rejectedReceipt({ ...invalid, containerId: original.id, containerGeneration: original.generation })
  // 回执匹配发出的命令，但发送到接收之间槽位再次换绑。
  await store.saveLayout(layout.id, { expectRevision: rebound.revision, slots: [{ containerId: 'scene-s1' }] })
  await rejectedReceipt({ ...invalid, containerId: replacement.id, containerGeneration: replacement.generation })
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

test('旧数据库中标为双格的 80/20 布局在打开时按持久矩形重新分类', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'formal-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = { stateFile: join(dir, 'state.sqlite') }
  const original = await openFormalSceneStore(config, () => undefined)
  const row = await original.saveLayout(null, { name: '旧布局', gridTemplate: 'dual-h',
    slots: [{ containerId: 'scene-s0' }, { containerId: 'scene-s1' }] })
  await original.close()
  row.slots[0].rect.w = .8
  row.slots[1].rect = { x: .8, y: 0, w: .2, h: 1 }
  const raw = new DatabaseSync(config.stateFile)
  raw.prepare('UPDATE scene_layouts SET slots=? WHERE id=?').run(JSON.stringify(row.slots), row.id)
  raw.exec('ALTER TABLE scene_directory_state DROP COLUMN schema_version')
  raw.close()
  const upgraded = await openFormalSceneStore(config, () => undefined)
  t.after(upgraded.close)
  const result = await upgraded.getLayout(row.id)
  assert.equal(result.gridTemplate, 'custom')
  assert.deepEqual(result.slots.map(s => s.rect), row.slots.map(s => s.rect))
})

test('清扫已删除代号的孤立文件，同时保留仍有持锁者的文件', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { randomUUID } = await import('node:crypto')
  const dir = await mkdtemp(join(tmpdir(), 'formal-sidecars-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = { stateFile: join(dir, 'formal.sqlite') }
  const orphan = config.stateFile + '.cleanup-' + randomUUID()
  const held = config.stateFile + '.cleanup-' + randomUUID()
  new DatabaseSync(orphan).close()
  const lock = new DatabaseSync(held)
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const store = await openFormalSceneStore(config, () => undefined)
  t.after(store.close)
  await assert.rejects(readFile(orphan), { code: 'ENOENT' })
  await readFile(held)
})

test('清理池初始化失败时关闭已经构造的两个 PostgreSQL 池', async t => {
  const { default: pg } = await import('pg')
  const dir = await mkdtemp(join(tmpdir(), 'formal-open-failure-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storageConfigFile = join(dir, 'pg.json')
  await writeFile(storageConfigFile, JSON.stringify({ databaseUrl: 'postgres://localhost/mock',
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' } }))
  const opened = [], ended = []
  const on = pg.Pool.prototype.on, end = pg.Pool.prototype.end
  t.mock.method(pg.Pool.prototype, 'on', function(event, ...args) {
    if (event === 'error') {
      opened.push(this)
      if (this.options.application_name === 'formal-scene-cleanup') throw Error('lock pool setup failed')
    }
    return on.call(this, event, ...args)
  })
  t.mock.method(pg.Pool.prototype, 'end', function(...args) { ended.push(this); return end.apply(this, args) })
  await assert.rejects(openFormalSceneStore({ storageConfigFile }, () => undefined), /lock pool setup failed/)
  assert.equal(opened.length, 2)
  assert.deepEqual(new Set(ended), new Set(opened))
})

test('正式容器台按序发布在线插槽，注销立即生效', async t => {
  const { ensureContainerConfigRegistry } = await import('../dist/container-config-registry.js')
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide('tunnelSceneAssets', {})
  ensureContainerConfigRegistry(ctx)
  await ctx.plugin(formal, { stateFile: ':memory:' }).await()
  t.after(() => ctx.fiber.dispose())
  const slot = (id, order) => ({ id, title: id, order, panelModuleUrl: '/twin/panels/' + id + '.js' })
  const late = slot('late', 20), early = slot('early', 10)
  const registry = ctx.get('tunnelContainerConfig')
  const register = contribution => registry.register({ ...contribution, describeContainerBinding: async () => null,
    cleanupContainerBinding: async () => {} })
  const remove = register(late)
  register(early)
  const route = routes.get('/twin/api/formal-scene/container-slots')
  assert.equal(route.auth, 'required')
  const read = async () => {
    const response = await route.resource(new Request('http://localhost' + route.path))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return (await response.json()).slots
  }
  assert.deepEqual(await read(), [early, late].map(entry => ({ ...entry, pluginId: entry.id })))
  remove()
  assert.deepEqual(await read(), [{ ...early, pluginId: early.id }])
  const html = await (await routes.get('/twin/scene-containers').resource(new Request('http://localhost/twin/scene-containers'))).text()
  assert.doesNotMatch(html, /data-verification-enabled|\/twin\/api\/scene-stage|id="container-form"/)
})

test('矛盾的种子微调规则拒绝初始化，修正后可以初始化同一数据库', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-seed-conflict-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'scene.sqlite'), spaceBindingsFile: join(dir, 'spaces.json') }
  const seed = entry => writeFile(config.spaceBindingsFile, JSON.stringify({ revision: 7, byContainer: { 'scene-s0': entry } }))
  for (const key of ['ModelIds', 'PlacementIds']) {
    await seed({ usesOriginal: true, spaceIds: [], ['exclude' + key]: [101], ['include' + key]: [101] })
    await assert.rejects(openFormalSceneStore(config, () => undefined), { status: 503 })
  }
  await seed([21])
  const store = await openFormalSceneStore(config, () => undefined)
  t.after(store.close)
  assert.deepEqual((await store.snapshot()).byContainer['scene-s0'].spaceIds, [21])
})
