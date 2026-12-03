import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
import { openDeviceStore } from '../dist/device-runtime-store.js'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/device-runtime'
import { reduceDevice } from 'dsh-tunnel-view/device-runtime-contract'

test('模拟点位、控制回执、质量和速度单位', async () => {
  let now = 1000
  const adapter = new plugin.SimulatedDeviceAdapter(() => now)
  const events = []
  const off = adapter.subscribe(event => events.push(event))
  adapter.register('L', 'lane_indicator')
  const latest = (profile, mappings = {}) => reduceDevice(profile, events.at(-1), now, mappings)
  for (const mode of ['green_arrow', 'red_cross', 'forward', 'reverse', 'prohibited', 'off']) {
    const receipt = await adapter.command('L', { action: mode })
    assert.equal(latest('lane_indicator').state, mode)
    assert.equal(receipt.seq, events.at(-1).seq)
    assert.equal(receipt.ts, now)
  }
  adapter.update('L', { rack1: 'reverse' })
  assert.equal(latest('lane_indicator', { mode: 'rack1' }).state, 'reverse')
  adapter.update('L', { fault: true })
  assert.equal(latest('lane_indicator').visual.blink, true)
  adapter.update('L', { fault: false, mode: { value: 'off', quality: 'bad' } })
  assert.equal(latest('lane_indicator').state, 'fault')
  adapter.update('L', { mode: { value: 'off', quality: 'stale' } })
  assert.equal(latest('lane_indicator').state, 'offline')
  adapter.update('L', {}, false)
  await assert.rejects(adapter.command('L', { action: 'off' }), { status: 409 })
  adapter.register('F', 'jet_fan')
  assert.equal(latest('jet_fan').state, 'stopped')
  for (const action of ['forward', 'reverse']) {
    await adapter.command('F', { action, rpm: 600 })
    assert.equal(latest('jet_fan').state, 'running_' + action)
    adapter.tick()
    assert.equal(Math.sign(latest('jet_fan').visual.radPerSec), action === 'forward' ? 1 : -1)
  }
  adapter.update('F', { rpm: 60 })
  assert.equal(latest('jet_fan').visual.radPerSec, -2 * Math.PI)
  const valid = events.at(-1)
  assert.throws(() => adapter.update('F', { rpm: -1 }), { status: 400 })
  assert.equal(valid, events.at(-1))
  now += 15000
  assert.equal(latest('jet_fan').state, 'offline')
  adapter.tick()
  await adapter.command('F', { action: 'stop' })
  assert.equal(latest('jet_fan').visual.radPerSec, 0)
  off()
})

test('Cordis 服务经真实 HTTP/SSE 驱动，修订、容器范围、诊断与卸载', { timeout: 15000 }, async t => {
  const ctx = new Context(), routes = new Map(), listeners = new Set()
  const dir = await mkdtemp(join(tmpdir(), 'device-runtime-'))
  const stateFile = join(dir, 'runtime.sqlite')
  const business = { id: 'A', binding: { object: { kind: 'placement', id: 7 }, status: 'bound' } }
  ctx.provide('tunnelEngineeringBusiness', {
    listInstances: async () => [business], getInstance: async () => business,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  })
  ctx.provide('tunnelFormalContainerDirectory', { resolvePlacementIds: async id => id === 'north' ? [7] : [] })
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const base = '/twin/api/device-runtime'
  const server = createServer((req, res) => {
    const handler = routes.get(base)?.handler
    if (handler) void handler(req, res)
    else res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + base
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const fiber = ctx.plugin(plugin, { stateFile, tickMs: 0 })
  await fiber.await()
  async function api(path, method = 'GET', body, status = 200) {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const result = await res.json()
    assert.equal(res.status, status, JSON.stringify(result))
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(result.code, status === 200 ? 0 : status)
    return result.data
  }
  assert.ok((await api('/profiles')).jet_fan)
  await api('/devices', 'POST', { deviceId: 'L', profileKey: 'lane_indicator' })
  const binding = { businessInstanceId: 'A', physicalDeviceId: 'L', profileKey: 'lane_indicator', expectRevision: 0 }
  assert.equal((await api('/bindings', 'PUT', binding)).revision, 1)
  await api('/bindings', 'PUT', binding, 409)
  const saved = await api('/bindings', 'PUT', { ...binding, expectRevision: 1 })
  assert.equal(saved.revision, 2)
  const [contributor] = ctx.get('tunnelSceneSlotContributors').list()
  assert.equal(contributor.reloadMode, 'hot-update')
  const { byContainer } = await contributor.resolveForLayout(['north', 'south'])
  assert.equal(byContainer.north.data.bindings[0].placementId, 7)
  assert.deepEqual(byContainer.south.data.bindings, [])
  assert.ok(routes.get(byContainer.north.extensionModuleUrl))
  assert.deepEqual((await api('/snapshot?placementIds=8')).states, [])
  assert.deepEqual((await api('/snapshot?containerId=south')).states, [])
  const response = await fetch(url + '/stream?containerId=north', { signal: controller.signal })
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffered = ''
  async function event(type) {
    while (!buffered.includes('\n\n')) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      buffered += decoder.decode(value, { stream: true })
    }
    const end = buffered.indexOf('\n\n'), [name, data] = buffered.slice(0, end).split('\n')
    buffered = buffered.slice(end + 2)
    assert.equal(name, 'event: ' + type)
    return JSON.parse(data.slice(6))
  }
  const initial = await event('snapshot')
  assert.equal(initial.states[0].state, 'off')
  await api('/commands', 'POST', { deviceId: 'L', action: 'green_arrow' })
  const patch = await event('patch')
  assert.ok(patch.seq > initial.seq)
  assert.equal(patch.states[0].state, 'green_arrow')
  await api('/points', 'POST', { deviceId: 'L', online: false })
  assert.equal((await event('patch')).states[0].state, 'offline')
  controller.abort()
  const details = ctx.get('tunnelPluginDetails').get('device-runtime')
  for (let i = 0; i < 100 && details.runtimeConfig().values.streamCount; i++) await delay(5)
  assert.equal(details.runtimeConfig().values.streamCount, 0)
  business.binding.status = 'invalid'
  for (const fn of listeners) fn({ kind: 'business', placementId: 7 })
  for (let i = 0; i < 100 && ctx.get('tunnelDeviceRuntime').bindings()[0].diagnostic !== 'invalid'; i++) await delay(5)
  assert.equal((await api('/bindings?placementId=7'))[0].diagnostic, 'invalid')
  business.binding = null
  for (const fn of listeners) fn({ kind: 'business' })
  for (let i = 0; i < 100 && ctx.get('tunnelDeviceRuntime').bindings()[0].diagnostic !== 'unbound'; i++) await delay(5)
  assert.equal((await api('/bindings?businessInstanceId=A'))[0].diagnostic, 'unbound')
  const db = new DatabaseSync(stateFile, { readOnly: true })
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name), ['device_bindings'])
  assert.equal(db.prepare('SELECT revision FROM device_bindings').get().revision, 2)
  db.close()
  await api('/bindings', 'DELETE', { businessInstanceId: 'A', expectRevision: 1 }, 409)
  await api('/bindings', 'DELETE', { businessInstanceId: 'A', expectRevision: 2 })
  assert.deepEqual(await api('/bindings'), [])
  await fiber.dispose()
  assert.deepEqual(ctx.get('tunnelSceneSlotContributors').list(), [])
  assert.equal(listeners.size, 0)
  assert.equal(routes.size, 0)
})

test('独立 PostgreSQL 实表跨连接并发写、重开读取与删除', { skip: !databaseUrl }, async t => {
  const fixture = await postgresFixture(t)
  const config = { ...fixture.config, stateFile: ':memory:' }
  const first = await openDeviceStore(config), second = await openDeviceStore(config)
  const binding = { businessInstanceId: 'A', physicalDeviceId: 'F', profileKey: 'jet_fan', pointMappings: {}, rule: { meshPaths: [] } }
  try {
    await first.save(binding, 0)
    const writes = await Promise.allSettled([first.save(binding, 1), second.save(binding, 1)])
    assert.deepEqual(writes.map(result => result.value?.revision ?? result.reason.status).sort(), [2, 409])
    assert.deepEqual((await fixture.database.query("SELECT tablename FROM pg_tables WHERE schemaname='tunnel_view'")).rows,
      [{ tablename: 'device_bindings' }])
  } finally { await Promise.all([first.close(), second.close()]) }
  const reopened = await openDeviceStore({ ...config, ...await fixture.runtimeConfig() })
  try {
    assert.deepEqual(await reopened.list(), [{ ...binding, revision: 2 }])
    await reopened.remove('A', 2)
    assert.deepEqual(await reopened.list(), [])
  } finally { await reopened.close() }
})
