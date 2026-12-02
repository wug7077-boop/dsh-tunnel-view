import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as main from 'dsh-tunnel-view'
import * as environment from 'dsh-tunnel-view/environment'
import { databaseUrl as postgres, postgresFixture } from './helpers/postgres-store.js'

test('预设编辑保持源快照，连续保存和复制按修订约束', async t => {
  const catalogFile = fileURLToPath(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url))
  const original = await readFile(catalogFile, 'utf8')
  const folder = await mkdtemp(join(tmpdir(), 'environment-editor-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const editableCatalogFile = join(folder, 'presets.json')
  async function open(config) {
    const ctx = new Context()
    const fiber = ctx.plugin(environment, { catalogFile, ...config })
    await fiber.await()
    t.after(() => fiber.dispose())
    return ctx.get(environment.environmentService)
  }
  const standalone = await open({ stateFile: ':memory:' })
  assert.equal((await standalone.listOriginals()).editable, true)
  const service = await open({ editableCatalogFile })
  const { defaultId } = await service.listOriginals()
  const seed = await service.readOriginal(defaultId)
  const config = structuredClone(seed.original)
  config.lighting.zones.overview.directional.intensity = 2
  config.lighting.zones.overview.directional.direction = { mode: 'offset', offset: [30, 40, 0] }
  const item = await service.saveOriginal({ action: 'create', name: ' 环境草稿 ', config })
  assert.equal(item.revision, 1)
  assert.equal(item.name, '环境草稿')
  assert.notEqual(item.id, defaultId)
  const copy = await service.saveOriginal({ action: 'copy', id: item.id, expectRevision: 1, name: '副本', config: {} })
  assert.notEqual(copy.id, item.id)
  assert.deepEqual((await service.readOriginal(copy.id)).original, config)
  const update = name => service.saveOriginal({ action: 'update', id: item.id, expectRevision: 1, name, config })
  const simultaneous = await Promise.allSettled([update('重命名'), update('旧草稿')])
  assert.equal(simultaneous[0].value.revision, 2)
  assert.equal(simultaneous[1].reason.status, 409)
  await assert.rejects(service.saveOriginal({ action: 'create', name: '无效配置', config: {} }), { status: 400 })
  const restarted = await open({ editableCatalogFile })
  assert.equal((await restarted.readOriginal(item.id)).name, '重命名')
  const { directional } = (await restarted.resolve(item.id, 2)).lighting
  assert.equal(directional.intensity, 2)
  assert.deepEqual(directional.direction, [0.6, 0.8, 0])
  assert.equal(directional.distance, 50)
  await assert.rejects(restarted.resolve(item.id, 1), { status: 409 })
  assert.equal(await readFile(catalogFile, 'utf8'), original)
})

test('停用验证插件后，离线容器引用仍阻止删除预设', async t => {
  const fixture = path => fileURLToPath(new URL('../fixtures/' + path, import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'environment-offline-references-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const catalogFile = fixture('scene-verification/environment-presets.json')
  const stageFile = fixture('scene-stage/catalog.json')
  const savedStage = join(root, 'stage.json')
  const routes = new Map()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  await ctx.plugin(environment, { catalogFile, editableCatalogFile: join(root, 'presets.json') }).await()
  await ctx.plugin(main, { formalScene: {
    stateFile: ':memory:', verificationPresetReferences: { catalogFile: stageFile, editableCatalogFile: savedStage },
  } }).await()
  assert.equal(routes.has('/twin/api/scene-stage'), false)
  const service = ctx.get(environment.environmentService)
  const { defaultId } = await service.listOriginals()
  const { revision } = await service.readOriginal(defaultId)
  const copy = await service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '离线引用' })
  const stage = JSON.parse(await readFile(stageFile, 'utf8'))
  stage.containers[0].presetId = copy.id
  stage.containers[0].enabled = false
  await writeFile(savedStage, JSON.stringify(stage))

  const request = query => routes.get('/twin/api/environment-presets').resource(new Request(
    'http://localhost/twin/api/environment-presets?' + query,
  ))
  const { references } = await (await request('id=' + copy.id + '&references=1')).json()
  assert.deepEqual(references.map(({ id, editable, enabled }) => ({ id, editable, enabled })),
    [{ id: stage.containers[0].id, editable: false, enabled: false }])
  const server = createServer(routes.get('/twin/api/environment-presets/save').handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const remove = () => fetch('http://127.0.0.1:' + server.address().port, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'delete', id: copy.id, expectRevision: copy.revision }),
  })
  const blocked = await remove()
  assert.equal(blocked.status, 409)
  assert.match((await blocked.json()).error, /预设仍被场景容器引用/)
  stage.containers[0].presetId = null
  await writeFile(savedStage, JSON.stringify(stage))
  assert.equal((await remove()).status, 200)
})

test('容器绑定与预设删除互斥，正式绑定、验证目录和预设目录并行写入不死锁', { timeout: 10000 }, async t => {
  const fixture = path => fileURLToPath(new URL('../fixtures/' + path, import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'environment-bind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stageFile = fixture('scene-stage/catalog.json')
  const savedStage = join(root, 'stage.json')
  const bindingsFile = join(root, 'environment.json')
  const routes = new Map()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  await writeFile(savedStage, await readFile(stageFile))
  await ctx.plugin(environment, {
    catalogFile: fixture('scene-verification/environment-presets.json'), editableCatalogFile: join(root, 'presets.json'),
  }).await()
  await ctx.plugin(main, {
    formalScene: { stateFile: ':memory:', environmentBindingsFile: bindingsFile },
    sceneStage: { catalogFile: stageFile, editableCatalogFile: savedStage },
  }).await()
  const service = ctx.get(environment.environmentService)
  const { defaultId } = await service.listOriginals()
  const { revision } = await service.readOriginal(defaultId)
  const preset = await service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '绑定目标' })
  const server = createServer((req, res) => routes.get(req.url).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  // 写入若死锁，请求会一直挂着；先断开连接再关服务，测试才会以失败收场而不是挂起。
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const post = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const presets = '/twin/api/environment-presets'
  const bind = (kind, containerId, presetId, expectRevision) =>
    post(presets + '/save', { action: 'bind', kind, containerId, presetId, expectRevision })
  const listed = await routes.get(presets).resource(new Request('http://localhost' + presets + '?bindings=1'))
  const containers = (await listed.json()).containers
  const formal = containers.filter(({ kind, editable }) => kind === 'formal' && editable)
  const stage = containers.filter(({ kind, editable }) => kind === 'stage' && editable)
  assert.ok(formal.length >= 2 && stage.length >= 1)
  // 同一容器的并发修改只接受一次，其它容器按各自修订保存。
  const racing = await Promise.all([1, 2].map(() => bind('formal', formal[0].id, preset.id, formal[0].revision)))
  assert.deepEqual(racing.map(({ status }) => status).sort(), [200, 409])
  assert.equal((await bind('formal', formal[0].id, null, formal[0].revision + 1)).status, 200)
  await assert.rejects(readFile(bindingsFile), { code: 'ENOENT' })
  const [bound, staged, created] = await Promise.all([
    bind('formal', formal[1].id, null, formal[1].revision),
    bind('stage', stage[0].id, preset.id, 1),
    service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '并发保存' }),
  ])
  assert.equal(bound.status, 200)
  assert.equal(staged.status, 200)
  assert.ok(created.id)
  const stageContainers = async () => JSON.parse(await readFile(savedStage, 'utf8')).containers
  assert.equal((await stageContainers()).find(({ id }) => id === stage[0].id).presetId, preset.id)
  // 仍被验证场景容器引用的预设不能删除，解除绑定后才能删除
  const remove = () => post(presets + '/save', { action: 'delete', id: preset.id, expectRevision: preset.revision })
  assert.equal((await remove()).status, 409)
  assert.equal((await bind('stage', stage[0].id, null, 2)).status, 200)
  assert.equal((await remove()).status, 200)
  // 验证目录的整目录保存先取全局锁再取目录文件的锁，与容器绑定共用同一修订序列
  const layout = JSON.parse(await readFile(savedStage, 'utf8')).layouts[0]
  const saved = await post('/twin/api/scene-stage/save', { expectRevision: 3, kind: 'layout', value: layout })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).revision, 4)
})

async function duplicateSeed(dir) {
  const catalog = JSON.parse(await readFile(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url)))
  catalog.presets[1].name = catalog.presets[0].name
  const catalogFile = join(dir, 'duplicates.json')
  await writeFile(catalogFile, JSON.stringify(catalog))
  return { catalogFile, pair: catalog.presets.slice(0, 2) }
}

async function checkDuplicates(service, pair) {
  for (const p of pair) assert.equal((await service.readOriginal(p.id)).name, p.name)
  const [a, b] = pair
  await service.importFormalBindings(async () => ({ revision: 1, containers: pair.map(p => ({ id: p.id, presetId: p.id })) }))
  const bound = await service.formalBindings()
  for (const p of pair) assert.equal(bound.find(r => r.id === p.id).presetId, p.id)
  await assert.rejects(service.saveOriginal({ action: 'create', name: a.name, config: a.config }), { status: 409 })
  await assert.rejects(service.saveOriginal({ action: 'copy', id: a.id, name: a.name, expectRevision: a.revision }), { status: 409 })
  const update = await service.saveOriginal({ action: 'update', id: b.id, name: b.name, config: b.config, expectRevision: b.revision })
  const copy = await service.saveOriginal({ action: 'copy', id: b.id, name: '独立副本', expectRevision: update.revision })
  await assert.rejects(service.saveOriginal({ action: 'update', id: copy.id, name: b.name, config: b.config, expectRevision: copy.revision }), { status: 409 })
}

function duplicateDirectory(pair) {
  const containers = [...pair.map(p => ({ id: p.id, name: p.name })), { id: 'board', name: '大屏' }]
  return { containers, listContainers: async () => containers, hasContainer: async id => containers.some(c => c.id === id) }
}

test('SQLite 导入同名历史实例，保留 UUID、名称和绑定', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'environment-duplicates-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { catalogFile, pair } = await duplicateSeed(dir)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('tunnelFormalContainerDirectory', duplicateDirectory(pair))
  await ctx.plugin(environment, { catalogFile, stateFile: ':memory:' }).await()
  await checkDuplicates(ctx.tunnelSceneEnvironment, pair)
})

test('PostgreSQL environment opens and writes with DML-only runtime grants', { skip: !postgres }, async t => {
  const { openEnvironmentStore } = await import('../dist/environment-store.js')
  const { config, database, stores, runtimeConfig } = await postgresFixture(t)
  const seed = { defaultId: 'demo', entries: new Map([['demo', { identity: { id: 'demo', name: 'Demo', revision: 1 }, config: {} }]]) }
  const owner = await openEnvironmentStore(config, async () => seed)
  await owner.close()
  assert.equal((await database.query("SELECT id FROM tunnel_view.environment_migrations WHERE id='schema-2'")).rowCount, 1)

  const runtime = await openEnvironmentStore(await runtimeConfig(), () => assert.fail('unexpected reseed'))
  stores.push(runtime)
  assert.equal((await runtime.originals()).defaultId, seed.defaultId)
  const identity = { id: 'runtime', name: 'Runtime preset', revision: 1 }
  await runtime.save(identity, { exposure: 2 })
  assert.deepEqual((await runtime.originals()).entries.get(identity.id), { identity, config: { exposure: 2 } })
})

test('PostgreSQL 环境实例和正式绑定跨宿主持久化并独立于资产目录', { skip: !postgres }, async t => {
  const { Pool } = await import('pg')
  const admin = new Pool({ connectionString: postgres })
  const database = 'environment_test_' + process.pid
  await admin.query('CREATE DATABASE ' + database)
  const url = new URL(postgres)
  url.pathname = '/' + database
  const audit = new Pool({ connectionString: url.href })
  const dir = await mkdtemp(join(tmpdir(), 'environment-pg-'))
  const storageConfigFile = join(dir, 'storage.json')
  const { catalogFile, pair } = await duplicateSeed(dir)
  const hosts = []
  t.after(async () => {
    for (const ctx of hosts) await ctx.fiber.dispose()
    await audit.end()
    try { await admin.query('DROP DATABASE ' + database) } finally { await admin.end(); await rm(dir, { recursive: true }) }
  })
  await writeFile(storageConfigFile, JSON.stringify({ databaseUrl: url.href,
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' } }))
  async function open() {
    const ctx = new Context()
    hosts.push(ctx)
    ctx.provide('tunnelFormalContainerDirectory', duplicateDirectory(pair))
    await ctx.plugin(environment, { storageConfigFile, catalogFile }).await()
    return ctx.tunnelSceneEnvironment
  }
  const [first, second] = await Promise.all([open(), open()])
  const { defaultId } = await first.listOriginals()
  const seed = await first.readOriginal(defaultId)
  const copy = await second.saveOriginal({ action: 'copy', name: '正式容器环境', id: defaultId, expectRevision: seed.revision })
  await first.saveBinding('formal', 'board', copy.id, 1, false)
  const binding = (await second.formalBindings()).find(r => r.id === 'board')
  assert.deepEqual(binding, { id: 'board', presetId: copy.id, revision: 2, enabled: false })
  await assert.rejects(second.deleteOriginal(copy.id, 1), { status: 409 })
  await second.saveBinding('formal', 'board', null, 2)
  await assert.rejects(first.saveBinding('formal', 'board', copy.id, 1), { status: 409 })
  assert.deepEqual(await first.deleteOriginal(copy.id, 1), { id: copy.id })
  await checkDuplicates(first, pair)
  const { rows } = await audit.query(`SELECT table_name, column_name, data_type, column_default FROM information_schema.columns
    WHERE table_schema='tunnel_view' AND table_name IN ('environment_instances','environment_container_bindings')`)
  const column = (table, name) => rows.find(c => c.table_name === 'environment_' + table && c.column_name === name)
  assert.equal(column('instances', 'config').data_type, 'jsonb')
  assert.equal(column('instances', 'is_default').column_default, 'false')
  assert.equal(column('container_bindings', 'enabled').column_default, 'true')
  for (const table of ['instances', 'container_bindings']) {
    assert.equal(column(table, 'revision').column_default, '1')
    assert.match(column(table, 'updated_at').column_default, /CURRENT_TIMESTAMP/i)
  }
  assert.equal((await audit.query("SELECT to_regclass('tunnel_view.catalog') AS assets")).rows[0].assets, null)
})

test('无效、离线及缺失环境音频响应不可缓存', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'environment-audio-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context(), routes = new Map()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  const env = ctx.plugin(environment, { stateFile: ':memory:', ambienceAssetsDir: dir })
  await env.await()
  async function check(resource, biome, status) {
    const response = await resource(new Request('http://localhost/?biome=' + biome))
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  const { resource } = routes.get('/twin/api/environment-presets/ambient-audio')
  await check(resource, 'invalid', 400)
  await check(resource, 'desert', 404)
  await env.dispose()
  await check(resource, 'temperate', 503)
})

test('升级已有 SQLite 环境库，保留实例配置、修订、停用绑定与容器代号', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'environment-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'environment.sqlite')
  const catalog = JSON.parse(await readFile(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url)))
  const preset = catalog.presets.find(p => p.id === catalog.defaultId)
  const db = new DatabaseSync(stateFile)
  try {
    db.exec(`CREATE TABLE environment_instances (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, is_default BOOLEAN NOT NULL DEFAULT FALSE,
        config TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE environment_container_bindings (container_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES environment_instances(id) ON DELETE RESTRICT,
        enabled BOOLEAN NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE environment_migrations (id TEXT PRIMARY KEY);
      INSERT INTO environment_migrations VALUES ('formal');
      CREATE TABLE environment_binding_versions (container_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      INSERT INTO environment_binding_versions VALUES ('survivor', 8);`)
    db.prepare('INSERT INTO environment_instances VALUES (?,?,TRUE,?,?,?)').run(preset.id, preset.name, JSON.stringify(preset.config), preset.revision, '2025-01-01')
    db.prepare('INSERT INTO environment_container_bindings VALUES (?, ?, FALSE, 8, ?)').run('survivor', preset.id, '2025-01-01')
    db.exec("INSERT INTO environment_binding_versions VALUES ('recreated',8)")
    db.prepare('INSERT INTO environment_container_bindings VALUES (?, ?, TRUE, 8, ?)').run('recreated', preset.id, '2025-01-01')
  } finally { db.close() }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const container = { id: 'survivor', name: '原容器', generation: 'first' }
  const recreated = { id: 'recreated', name: '重建', generation: 'replacement' }
  const added = { id: 'added', name: '动态容器', generation: 'new' }
  ctx.provide('tunnelFormalContainerDirectory', { listContainers: async () => [container, recreated, added], hasContainer: async () => true })
  await ctx.plugin(environment, { stateFile }).await()
  const service = ctx.tunnelSceneEnvironment
  await service.importFormalBindings(async () => ({ revision: 8, containers: [
    { ...container, legacyEnvironment: true, presetId: null },
    { ...recreated, historicalOverride: { generation: 'retired', presetId: preset.id }, presetId: null },
    { ...added, presetId: preset.id },
  ] }))
  assert.deepEqual((await service.readOriginal(preset.id)).original, preset.config)
  const snapshot = await service.readFormalSnapshot()
  assert.equal(snapshot.revision, 9)
  assert.deepEqual(snapshot.bindings, [
    { id: 'added', enabled: true, generation: 'new', revision: 8, presetId: preset.id },
    { id: 'survivor', enabled: false, generation: 'first', revision: 8, presetId: preset.id },
  ])
  await assert.rejects(service.saveBinding('formal', 'recreated', preset.id, 8), { status: 409 })
})

test('PG 正式与环境插件并发创建 schema，受限角色可在已有 schema 装配', { skip: !postgres, timeout: 30000 }, async t => {
  const { Pool } = await import('pg')
  const { openEnvironmentStore } = await import('../dist/environment-store.js')
  const { openFormalSceneStore } = await import('../dist/formal-scene-store.js')
  const admin = new Pool({ connectionString: postgres })
  const database = 'environment_schema_' + process.pid
  const role = 'environment_scoped_' + process.pid
  const dir = await mkdtemp(join(tmpdir(), 'environment-pg-schema-'))
  const storageConfigFile = join(dir, 'config.json')
  const config = { stateFile: ':memory:', storageConfigFile }
  const url = new URL(postgres)
  url.pathname = '/' + database
  const audit = new Pool({ connectionString: url.href })
  const stores = []
  t.after(async () => {
    for (const store of stores) await store.close()
    await audit.end()
    try {
      await admin.query('DROP DATABASE IF EXISTS ' + database)
      await admin.query('DROP ROLE IF EXISTS ' + role)
    } finally { await admin.end(); await rm(dir, { recursive: true, force: true }) }
  })
  await admin.query('CREATE DATABASE ' + database)
  const configure = () => writeFile(storageConfigFile, JSON.stringify({ databaseUrl: url.href,
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' } }))
  await configure()
  const seed = { defaultId: 'demo', entries: new Map([['demo', { identity: { id: 'demo', name: '演示', revision: 1 }, config: {} }]]) }
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const first = openEnvironmentStore(config, async () => { started.resolve(); await release.promise; return seed })
  await started.promise
  const formal = openFormalSceneStore(config, () => undefined)
  const deadline = Date.now() + 5000
  let blocked
  try {
    do {
      const result = await audit.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE 'CREATE SCHEMA IF NOT EXISTS tunnel_view%'`)
      blocked = result.rowCount > 0
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 20))
    } while (!blocked && Date.now() < deadline)
  } finally { release.resolve() }
  stores.push(...await Promise.all([first, formal]))
  assert.ok(blocked, '正式仓储应实际遇到未提交的 schema')
  for (const store of stores.splice(0)) await store.close()

  // Reprovision the isolated test namespace under a login with schema CREATE only.
  const password = (await import('node:crypto')).randomBytes(24).toString('hex')
  await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'")
  await audit.query('DROP SCHEMA tunnel_view CASCADE')
  await audit.query('CREATE SCHEMA tunnel_view AUTHORIZATION ' + role)
  const rights = (await audit.query("SELECT has_database_privilege($1,current_database(),'CREATE') db_create, has_schema_privilege($1,'tunnel_view','CREATE') schema_create", [role])).rows[0]
  assert.deepEqual(rights, { db_create: false, schema_create: true })
  url.username = role
  url.password = password
  await configure()
  stores.push(...await Promise.all([openEnvironmentStore(config, async () => seed), openFormalSceneStore(config, () => undefined)]))
  assert.equal((await stores[0].originals()).defaultId, seed.defaultId)
  assert.ok((await stores[1].listContainers()).length)
})
