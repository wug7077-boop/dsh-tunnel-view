import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
  const saved = await request()
  assert.deepEqual(saved.containers[0], { id: 'a', name: 'a', smaa: true, bloom: true })
  await fiber.dispose()
  fiber = ctx.plugin(plugin, config)
  await fiber.await()
  assert.deepEqual(await request(), saved)
  ids.delete('a')
  assert.deepEqual((await request('/orphans')).map(row => row.containerId), ['a'])
  await request('/orphans/cleanup', 'POST', {})
  assert.deepEqual(await request('/orphans'), [])
  await request(target, 'DELETE', { expectRevision: changed.revision })
  disconnect()
  await request('/orphans/cleanup', 'POST', {}, 503)
  assert.deepEqual((await request()).containers, [])
})

test('PostgreSQL 16 实际画质与交互仓储保存独立实例和绑定，并跨连接守住修订', {
  skip: !process.env.TUNNEL_TEST_POSTGRES_URL,
}, async t => {
  const { default: pg } = await import('pg')
  const { randomUUID } = await import('node:crypto')
  const { writeFile } = await import('node:fs/promises')
  const { openImageAdjustmentsStore } = await import('../dist/image-adjustments-store.js')
  const { openViewportInteractionStore } = await import('../dist/viewport-interaction-store.js')
  const url = new URL(process.env.TUNNEL_TEST_POSTGRES_URL)
  const admin = new pg.Pool({ connectionString: url.href })
  const database = 't5_test_' + randomUUID().replaceAll('-', '')
  await admin.query('CREATE DATABASE ' + database)
  const dir = await mkdtemp(join(tmpdir(), 't5-test-pg-'))
  const stores = []
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()))
    try { await admin.query('DROP DATABASE ' + database) } finally { await admin.end(); await rm(dir, { recursive: true, force: true }) }
  })
  url.pathname = '/' + database
  const storageConfigFile = join(dir, 'storage.json')
  await writeFile(storageConfigFile, JSON.stringify({
    databaseUrl: url.href,
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' }
  }))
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
})
