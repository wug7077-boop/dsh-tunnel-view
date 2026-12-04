import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { openFormalSceneStore } from '../dist/formal-scene-store.js'
import { openImageAdjustmentsStore } from '../dist/image-adjustments-store.js'
import { openViewportInteractionStore } from '../dist/viewport-interaction-store.js'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/image-adjustments'

test('图像调整在正式容器间隔离，原子校验修订，重新装配后恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-image-adjustments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = { stateFile: join(dir, 'settings.sqlite') }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.equal(route.auth, 'required')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    }
  })
  const old = new DatabaseSync(config.stateFile)
  old.exec(`CREATE TABLE image_adjustments (container_id TEXT PRIMARY KEY,smaa INTEGER,bloom INTEGER,revision INTEGER);
    INSERT INTO image_adjustments VALUES ('a',1,0,3),('b',1,0,4),('c',0,1,5)`)
  old.close()
  const ids = new Set(['a', 'b', 'c'])
  const directory = { listContainers: async () => [...ids].map(id => ({ id, name: id })), hasContainer: async id => ids.has(id) }
  const disconnect = ctx.provide('tunnelFormalContainerDirectory', directory)
  let fiber = ctx.plugin(plugin, config)
  await fiber.await()
  const api = '/twin/api/image-adjustments'
  const server = createServer((req, res) => routes.get(api).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + api
  async function request(path = '', method = 'GET', body, status = 200) {
    const response = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return result
  }
  assert.equal((await fetch(url, { headers: { origin: 'https://elsewhere.example' } })).status, 403)
  const snapshot = await request()
  assert.deepEqual(snapshot.containers.map(c => [c.smaa, c.bloom]), [[true, false], [true, false], [false, true]])
  const rows = await request('/instances')
  assert.equal(rows.length, 3)
  // 每个实例附带引用它的正式容器清单，默认实例没有容器引用。
  assert.deepEqual(rows.find(row => row.id === 'default').containerIds, [])
  assert.deepEqual(rows.find(row => row.id === 'legacy-10').containerIds, ['a', 'b'])
  assert.deepEqual(rows.find(row => row.id === 'legacy-01').containerIds, ['c'])
  await request('/instances/default', 'DELETE', { expectRevision: rows.find(row => row.id === 'default').revision }, 409)
  const first = await request('/bindings/a')
  assert.equal(first.binding.instanceId, (await request('/bindings/b')).binding.instanceId)
  const path = '/instances/' + first.binding.instanceId
  const source = await request(path)
  const copy = await request(path + '/copy', 'POST', { name: '新画质', expectRevision: source.revision })
  assert.equal(copy.smaa, true)
  await request(path, 'DELETE', { expectRevision: source.revision }, 409)
  const target = '/instances/' + copy.id
  const draft = { expectRevision: copy.revision, bloom: true }
  const changed = await request(target, 'PUT', draft)
  await request(target, 'PUT', draft, 409)
  await request('/bindings/missing', 'PUT', {}, 404)
  await request('/bindings/a', 'PUT', { instanceId: copy.id, enabled: true, expectRevision: first.binding.revision })
  assert.deepEqual((await request('/instances')).find(row => row.id === copy.id).containerIds, ['a'])
  const saved = await request()
  assert.deepEqual(saved.containers[0], { id: 'a', name: 'a', smaa: true, bloom: true })
  await fiber.dispose()
  fiber = ctx.plugin(plugin, config)
  await fiber.await()
  assert.deepEqual(await request(), saved)
  ids.delete('a')
  assert.deepEqual((await request('/orphans')).map(row => row.containerId), ['a'])
  async function assertMethods() {
    for (const [path, method, allow] of [
      ['', 'PUT', 'GET'], ['/orphans', 'PUT', 'GET'], ['/orphans/cleanup', 'GET', 'POST'],
      ['/bindings/missing', 'POST', 'GET, PUT, DELETE'], ['/instances/missing', 'POST', 'GET, PUT, PATCH, DELETE'],
      ['/instances/missing/copy', 'PATCH', 'POST'], ['/instances', 'DELETE', 'GET, POST'],
    ]) {
      const response = await fetch(url + path, { method })
      assert.equal(response.status, 405, path)
      assert.equal(response.headers.get('allow'), allow, path)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    await request('/instances/missing/unknown', 'PUT', {}, 404)
  }
  await assertMethods()
  for (const [type, body, status] of [
    ['text/plain', '{}', 415], ['application/json', JSON.stringify({ text: 'a'.repeat(65536) }), 413],
    ['application/json', '{', 400],
  ]) {
    const response = await fetch(url + '/orphans/cleanup', { method: 'POST', headers: { 'content-type': type }, body })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await request('/orphans')).map(row => row.containerId), ['a'])
  }
  await request('/orphans/cleanup', 'POST', {})
  assert.deepEqual(await request('/orphans'), [])
  await request(target, 'DELETE', { expectRevision: changed.revision })
  disconnect()
  await assertMethods()
  await request('/orphans/cleanup', 'POST', 'a'.repeat(65536), 413)
  await request('/orphans/cleanup', 'POST', {}, 503)
  assert.deepEqual((await request()).containers, [])
})

test('旧画质表缺列或含非法行时回滚，修复后可完整重试迁移', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't5-migration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'legacy.sqlite')
  const old = new DatabaseSync(stateFile)
  t.after(() => old.close())
  old.exec("CREATE TABLE image_adjustments (container_id TEXT,smaa,bloom_placeholder,revision); INSERT INTO image_adjustments VALUES ('a','0',1,7)")
  async function rejectsWithoutMarker(reason) {
    await assert.rejects(openImageAdjustmentsStore({ stateFile }), reason)
    assert.deepEqual(old.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'image_adjustment_%' AND name != 'image_adjustments'").all(), [])
  }
  await rejectsWithoutMarker(/bloom/)
  old.exec('ALTER TABLE image_adjustments RENAME COLUMN bloom_placeholder TO bloom')
  await rejectsWithoutMarker(/smaa/)
  old.exec("UPDATE image_adjustments SET smaa=0,container_id='  '")
  await rejectsWithoutMarker(/container_id/)
  old.exec("UPDATE image_adjustments SET container_id='a',revision=0")
  await rejectsWithoutMarker(/revision/)
  old.exec('UPDATE image_adjustments SET revision=7')
  const store = await openImageAdjustmentsStore({ stateFile })
  t.after(() => store.close())
  const { bindings, instances, revision } = await store.snapshot()
  assert.equal(revision, 7)
  assert.deepEqual(bindings, [{ containerId: 'a', instanceId: 'legacy-01', enabled: true, revision: 7 }])
  assert.deepEqual(instances.find(row => row.id === 'legacy-01'), { id: 'legacy-01', name: '迁移画质 01', smaa: false, bloom: true, revision: 1, containerIds: ['a'] })
})

const postgresTest = { skip: !process.env.TUNNEL_TEST_POSTGRES_URL }

async function isolatedDatabase(t) {
  const url = new URL(process.env.TUNNEL_TEST_POSTGRES_URL)
  const admin = new pg.Pool({ connectionString: url.href })
  const database = 't5_test_' + randomUUID().replaceAll('-', '')
  const dir = await mkdtemp(join(tmpdir(), 't5-test-pg-'))
  await admin.query('CREATE DATABASE ' + database)
  url.pathname = '/' + database
  const storageConfigFile = join(dir, 'storage.json')
  async function configure(connection = url) {
    await writeFile(storageConfigFile, JSON.stringify({
      databaseUrl: connection.href,
      objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' },
    }))
  }
  t.after(async () => {
    try { await admin.query('DROP DATABASE ' + database) }
    finally { await admin.end(); await rm(dir, { recursive: true, force: true }) }
  })
  await configure()
  return { database, url, configure, admin, dir, storageConfigFile }
}

test('PostgreSQL 16 实际画质与交互仓储保存独立实例和绑定，并跨连接守住修订', postgresTest, async t => {
  const { dir, storageConfigFile } = await isolatedDatabase(t)
  const stores = []
  try {
    for (const open of [openImageAdjustmentsStore, openViewportInteractionStore]) {
      const stateFile = join(dir, 'legacy.sqlite')
      if (open === openImageAdjustmentsStore) {
        const old = new DatabaseSync(stateFile)
        old.exec("CREATE TABLE image_adjustments (container_id TEXT,smaa INTEGER,bloom INTEGER,revision INTEGER); INSERT INTO image_adjustments VALUES ('old',1,1,8)")
        old.close()
      }
      const peers = await Promise.all([1, 2].map(() => open({ storageConfigFile, stateFile })))
      stores.push(...peers)
      const [store] = peers
      if (open === openImageAdjustmentsStore) {
        const state = await store.snapshot()
        assert.equal(state.revision, 8)
        assert.equal(state.bindings[0].containerId, 'old')
        await store.removeBinding('old')
      }
      const created = await store.saveInstance(undefined, { name: '新实例' })
      const copy = await store.saveInstance(created.id, { name: '副本', expectRevision: created.revision }, true)
      const race = await Promise.allSettled(peers.map(peer => peer.saveBinding('scene-a', { instanceId: copy.id, enabled: true, expectRevision: 0 })))
      assert.equal(race.filter(row => row.status === 'fulfilled').length, 1)
      assert.equal(race.find(row => row.status === 'rejected').reason.status, 409)
      await assert.rejects(store.removeInstance(copy.id, copy.revision), { status: 409 })
      await store.removeBinding('scene-a')
      await store.removeInstance(copy.id, copy.revision)
      assert.deepEqual((await peers[1].snapshot()).bindings, [])
    }
  } finally { await Promise.all(stores.map(store => store.close())) }
})

test('PG 预建模式允许仅有模式权限的应用角色首次建表并在撤销建表权限后重启', postgresTest, async t => {
  const { url, database, storageConfigFile, configure } = await isolatedDatabase(t)
  const owner = new pg.Client({ connectionString: url.href })
  const role = database + '_app'
  const password = randomUUID()
  await owner.connect()
  try {
    await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
    await owner.query('CREATE SCHEMA tunnel_view')
    await owner.query('GRANT USAGE, CREATE ON SCHEMA tunnel_view TO ' + role)
    assert.equal((await owner.query("SELECT has_database_privilege($1,current_database(),'CREATE') AS allowed", [role])).rows[0].allowed, false)
    const login = new URL(url)
    login.username = role
    login.password = password
    await configure(login)
    const options = { stateFile: ':memory:', storageConfigFile }
    for (const open of [openImageAdjustmentsStore, openViewportInteractionStore]) {
      const store = await open(options)
      try { await store.saveInstance(undefined, { name: '持久实例' }) } finally { await store.close() }
    }
    await owner.query('REVOKE CREATE ON SCHEMA tunnel_view FROM ' + role)
    for (const open of [openImageAdjustmentsStore, openViewportInteractionStore]) {
      const restarted = await open(options)
      try { assert.ok((await restarted.snapshot()).instances.some(row => row.name === '持久实例')) }
      finally { await restarted.close() }
    }
  } finally {
    try { await owner.query('DROP OWNED BY ' + role); await owner.query('DROP ROLE ' + role) }
    finally { await owner.end() }
  }
})

for (const first of ['formal-scene', 'image-adjustments']) {
  test(`PG 首次安装由 ${first} 先创建共享模式时两个真实仓储都可用`, postgresTest, async t => {
    const { admin, storageConfigFile } = await isolatedDatabase(t)
    const options = { stateFile: ':memory:', storageConfigFile }
    const open = {
      'formal-scene': () => openFormalSceneStore(options, () => undefined),
      'image-adjustments': () => openImageAdjustmentsStore(options),
    }
    const second = first === 'formal-scene' ? 'image-adjustments' : 'formal-scene'
    const ddl = 'CREATE SCHEMA IF NOT EXISTS tunnel_view'
    const held = Promise.withResolvers()
    const release = Promise.withResolvers()
    const query = pg.Client.prototype.query
    let pause = true
    // Only delay returning a successful real CREATE; the transaction still owns its namespace lock.
    t.mock.method(pg.Client.prototype, 'query', function (sql, ...args) {
      const result = query.call(this, sql, ...args)
      if (!pause || sql !== ddl) return result
      pause = false
      return result.then(async rows => {
        held.resolve(this.processID)
        await release.promise
        return rows
      })
    })

    const openings = { [first]: open[first]() }
    try {
      const pid = await Promise.race([held.promise, openings[first].then(() => assert.fail('应观察到首次建模式'))])
      openings[second] = open[second]()
      async function waitForPeer() {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) {
          const { rowCount } = await admin.query(`SELECT 1 FROM pg_stat_activity
            WHERE $1 = ANY(pg_blocking_pids(pid)) AND query=$2`, [pid, ddl])
          if (rowCount) return
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        assert.fail('另一个仓储应等待未提交的共享模式')
      }
      await Promise.race([waitForPeer(), openings[second].then(() => assert.fail('应先等待模式提交'))])
      release.resolve()
      const [image, formal] = await Promise.all([openings['image-adjustments'], openings['formal-scene']])
      assert.equal((await image.snapshot()).instances[0].name, '默认画质')
      assert.ok(await formal.hasContainer('scene-s0'))
    } finally {
      release.resolve()
      for (const result of await Promise.allSettled(Object.values(openings))) {
        if (result.status === 'fulfilled') await result.value.close()
      }
    }
  })
}
