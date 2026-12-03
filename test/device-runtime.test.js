import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
import { registerBusinessDetails } from '../dist/business-detail-registry.js'
import { resolvePlan } from '../dist/device-linkage/scene/plan.js'
import { createStreams } from '../dist/device-linkage/stream.js'
import { EventEmitter } from 'node:events'
import { SimulatedDeviceAdapter } from '../dist/device-simulator-engine.js'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/device-linkage'
import * as simulator from 'dsh-tunnel-view/device-simulator'
import * as gateway from 'dsh-tunnel-view/device-gateway'
import { reduceDevice } from 'dsh-tunnel-view/device-runtime-contract'

test('模拟点位、控制回执、质量和速度单位', async () => {
  let now = 1000
  const adapter = new SimulatedDeviceAdapter(() => now)
  const events = []
  const off = adapter.subscribe((event) => events.push(event))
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
  assert.equal(latest('lane_indicator').state, 'invalid-input')
  adapter.update('L', { mode: { value: 'off', quality: 'stale' } })
  assert.equal(latest('lane_indicator').state, 'stale')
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
  assert.equal(latest('jet_fan').state, 'stale')
  adapter.tick()
  await adapter.command('F', { action: 'stop' })
  assert.equal(latest('jet_fan').visual.radPerSec, 0)
  off()
})

const base = '/twin/api/device-runtime',
  sim = '/twin/api/device-simulator',
  gw = '/twin/api/device-gateway'
const device = { id: 'D', name: 'FAN-012', profileKey: 'jet_fan', enabled: true, expectRevision: 0 }
const endpoint = {
  id: 'E',
  deviceId: 'D',
  driverKind: 'simulator',
  sourceInstanceId: 'S',
  externalDeviceKey: 'F',
  expectRevision: 0,
}
const binding = {
  id: 'B',
  deviceId: 'D',
  activeEndpointId: 'E',
  businessId: 'I',
  expectedPlacementId: 7,
  expectedTypeKey: 'meta-model:1',
  enabled: true,
  expectRevision: 0,
}
const model = {
  metaModelId: 1,
  published: {
    modelId: 1,
    versionId: 1,
    sha256: 'published',
    primitives: [{ meshPath: 'Fan/Rotor', gltfNodeIndex: 1, gltfMeshIndex: 0, primitiveIndex: 0 }],
  },
  modules: [
    {
      moduleKey: 'blades',
      meshPaths: ['Fan/Rotor'],
      pivot: [0, 0, 0],
      axis: [0, 0, 1],
      revision: 1,
      resourceVersionId: 1,
    },
  ],
}
const mapping = {
  id: 'R',
  metaModelId: 1,
  actionPreset: 'jet_fan',
  roleKey: 'rotor',
  moduleKey: 'blades',
  confirmedModelSha: 'published',
  confirmedModuleRevision: 1,
  expectRevision: 0,
}
const scene = {
  generation: 'g1',
  members: [{ placementId: 7, modelId: 1, versionId: 1, slotId: 'main' }],
  memberRevision: 'one',
}
async function until(read, pred) {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read()
    if (pred(value)) return value
    await delay(10)
  }
  assert.fail('等待状态超时 ' + String(pred))
}
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'linkage-')),
    ctx = new Context(),
    routes = new Map(),
    listeners = new Set()
  const instance = {
    id: 'I',
    businessType: { kind: 'meta-model', metaModelId: 1 },
    binding: { object: { kind: 'placement', id: 7 }, status: 'bound' },
  }
  if (!options.bare) {
    ctx.provide('tunnelEngineeringBusiness', {
      listInstances: async () => [instance],
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    })
    ctx.provide('tunnelSceneAssets', {
      readModuleSnapshots: async () => [model],
      listPlacements: async () => [{ id: 7, spaceId: 20, metaModelId: 1 }],
    })
    ctx.provide('tunnelFormalContainerDirectory', { readMembers: async () => scene })
  }
  ctx.provide('webServer', {
    register(route) {
      assert.equal(route.auth, 'required')
      assert.ok(!routes.has(route.path), route.path)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  registerBusinessDetails(ctx)
  const server = createServer((req, res) => {
    const route = [...routes.values()].find(
      (row) => req.url.split('?')[0] === row.path || (row.kind === 'prefix' && req.url.startsWith(row.path + '/')),
    )
    if (route?.handler) void route.handler(req, res)
    else if (route?.resource)
      void route.resource(new Request('http://localhost' + req.url)).then(async (result) => {
        res.writeHead(result.status, Object.fromEntries(result.headers))
        res.end(await result.text())
      })
    else res.writeHead(404).end()
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(async () => {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise((ok) => server.close(ok))
    await rm(dir, { recursive: true, force: true })
  })
  async function install(entry, config = {}) {
    const fiber = ctx.plugin(entry, { stateFile: join(dir, entry.name + '.db'), ...options.storage, ...config })
    await fiber.await()
    return fiber
  }
  const sources = await install(simulator, { tickMs: 0 })
  const bridge = await install(gateway, {
    resolveSecret: (ref) => (ref === 'secret-id' ? 'test-token' : undefined),
    baseDelayMs: 20,
  })
  const core = await install(plugin, { staleMs: options.ttl ?? 10000, commandTimeoutMs: options.timeout ?? 1000 })
  async function api(path, method = 'GET', body, status = 200, headers = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify({ path, result }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(result.code, status < 300 ? 0 : status)
    return result.data
  }
  const source = {
    id: 'S',
    name: '模拟',
    enabled: true,
    expectRevision: 0,
    scenario: { devices: [{ id: 'F', profileKey: 'jet_fan' }], delayMs: 60 },
  }
  const detail = async () => (await api(base + '/snapshot?view=detail&bindingId=B')).states[0]
  async function seed() {
    await api(sim + '/sources', 'PUT', source)
    for (const [key, row] of [
      ['devices', device],
      ['endpoints', endpoint],
      ['bindings', binding],
      ['role-maps', mapping],
    ])
      await api(base + '/' + key, 'PUT', row)
  }
  return {
    api,
    origin,
    instance,
    source,
    notify() {
      for (const fn of listeners) fn({ kind: 'business' })
    },
    seed,
    detail,
    ctx,
    core,
    bridge,
    sources,
    routes,
  }
}
async function events(url) {
  const ac = new AbortController(),
    res = await fetch(url, { signal: ac.signal })
  assert.equal(res.status, 200)
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return {
    close: () => ac.abort(),
    async next(type) {
      for (;;) {
        while (!buffer.includes('\n\n')) {
          const r = await reader.read()
          assert.equal(r.done, false)
          buffer += r.value
        }
        const n = buffer.indexOf('\n\n'),
          [name, data] = buffer.slice(0, n).split('\n')
        buffer = buffer.slice(n + 2)
        if (name === 'event: ' + type) return JSON.parse(data.slice(6))
      }
    },
  }
}
test('工作台、只读卡、模块预览和两个来源配置面板跟随插件生命周期', async t => {
  const f = await fixture(t)
  await f.seed()
  const shell = f.ctx.get('tunnelWorkspaceShell')
  assert.equal(shell.hasPage('/twin/device-linkage'), true)
  for (const route of ['/twin/device-linkage', '/twin/device-linkage/assets/device-linkage.js',
    '/twin/device-linkage/assets/device-linkage.css', '/twin/device-simulator/assets/config-panel.js',
    '/twin/device-gateway/assets/config-panel.js']) assert.equal(f.routes.get(route)?.auth, 'required', route)
  const card = (await f.api('/twin/api/business-detail-contributions?businessId=I'))[0]
  assert.equal(card.href, '/twin/device-linkage?businessId=I')
  assert.equal(card.badgeLabel, '已停机')
  assert.equal(card.fields.find(f => f.label === '物理设备 ID').value, 'F')
  const snapshot = await f.api(base + '/module-snapshot?metaModelId=1')
  assert.equal(snapshot.published.sha256, 'published')
  await f.core.dispose()
  assert.equal(shell.hasPage('/twin/device-linkage'), false)
  assert.equal(f.routes.has('/twin/device-linkage'), false)
  assert.deepEqual(await f.api('/twin/api/business-detail-contributions?businessId=I'), [])
  assert.ok(f.routes.has('/twin/device-gateway/assets/config-panel.js'))
})

test('独立插件、SSE 水位、执行回执、切源保护、模块继承和装配漂移', { timeout: 15000 }, async (t) => {
  const f = await fixture(t)
  await f.seed()
  const { api, ctx } = f,
    initial = await f.detail()
  assert.equal(initial.state, 'stopped')
  assert.deepEqual(initial.plan.rule.meshPaths, ['Fan/Rotor'])
  const detailRegistry = ctx.get('tunnelBusinessDetailContributions')
  assert.equal((await detailRegistry.snapshot('I'))[0].sourceMode, 'simulator')
  assert.deepEqual(await detailRegistry.snapshot('unknown'), [])
  assert.deepEqual(await api('/twin/api/business-detail-contributions'), [
    { key: 'device-linkage', title: '物理实时状态' },
  ])
  assert.equal((await api('/twin/api/business-detail-contributions?businessId=I'))[0].badge, 'stopped')
  f.instance.status = { text: '例行检修中' }
  f.notify()
  assert.equal((await f.detail()).fingerprint, initial.fingerprint)
  const contributor = ctx.get('tunnelSceneSlotContributors').list()[0]
  const { byContainer } = await contributor.resolveForLayout(['c'], {
    layoutId: 'l',
    containers: new Map(),
    placementIds: async () => new Set([7]),
  })
  assert.equal(byContainer.c.data.streamUrl, base + '/stream?view=scene&layoutId=l')
  await api(base + '/snapshot?view=scene&containerId=c&generation=old', 'GET', undefined, 409)
  const stream = await events(f.origin + base + '/stream?view=scene&containerId=c&generation=g1')
  t.after(stream.close)
  const snap = await stream.next('snapshot')
  const cmd = { bindingId: 'B', clientRequestId: 'one', fingerprint: initial.fingerprint, action: 'reverse', rpm: 120 }
  const sent = await api(base + '/commands', 'POST', cmd, 202)
  assert.equal((await api(base + '/commands', 'POST', cmd, 202)).commandId, sent.commandId)
  await api(base + '/commands', 'POST', { ...cmd, action: 'stop' }, 409)
  const patch = await stream.next('patch')
  assert.equal(patch.bootId, snap.bootId)
  assert.ok(patch.seq > snap.seq)
  assert.ok(patch.states[0].visual.radPerSec < 0)
  await until(
    () => api(sent.queryUrl),
    (row) => row.status === 'executed',
  )
  const plan = await api(base + '/role-maps/confirm', 'POST', {
    id: 'R',
    expectRevision: 1,
    sha256: 'published',
    moduleRevision: 1,
  })
  assert.equal(plan.revision, 2)
  await api(base + '/role-maps/confirm', 'POST', { id: 'R', expectRevision: 2, sha256: 'old', moduleRevision: 1 }, 409)
  await stream.next('reset')
  stream.close()
  const s2 = await events(f.origin + base + '/stream?view=summary')
  t.after(s2.close)
  await s2.next('snapshot')
  f.instance.binding.object.id = 8
  f.notify()
  assert.equal((await s2.next('removed')).states[0].placementId, 7)
  const drift = await until(f.detail, (r) => r.diagnostic === 'placement-drift')
  assert.equal(drift.placementId, null)
  await api(base + '/commands', 'POST', { ...cmd, clientRequestId: 'drift', fingerprint: drift.fingerprint }, 409)
  assert.deepEqual(await detailRegistry.snapshot('I'), [])
  await f.core.dispose()
  assert.equal(detailRegistry.discover().length, 0)
  assert.deepEqual(await api('/twin/api/business-detail-contributions?businessId=I'), [])
  assert.equal(ctx.get('tunnelSceneSlotContributors').list().length, 0)
  for (const id of ['device-gateway', 'device-simulator']) assert.ok(ctx.get('tunnelPluginDetails').get(id))
})
test('业务域离线时保留配置，源插件可先装后卸，诊断支持清空', async (t) => {
  const f = await fixture(t, { bare: true })
  await f.seed()
  assert.equal((await f.detail()).diagnostic, 'business-unavailable')
  assert.equal((await f.detail()).formalScene, 'formal-scene-unavailable')
  const dp = f.ctx.get('tunnelPluginDetails').get('device-simulator')
  assert.equal((await dp.runtimeConfig()).values.sources[0].scenario.devices[0].id, 'F')
  assert.ok(dp.diagnostics().events.length)
  dp.clearDiagnostics()
  assert.equal(dp.diagnostics().events.length, 0)
  await f.sources.dispose()
  assert.ok(!f.routes.has(sim))
})
test('独立 TTL、模拟丢回执与晚到执行、网关受理拒绝', async (t) => {
  const f = await fixture(t, { ttl: 45, timeout: 80 })
  await f.seed()
  const send = async (key) =>
    f.api(
      base + '/commands',
      'POST',
      { clientRequestId: key, bindingId: 'B', action: 'forward', fingerprint: (await f.detail()).fingerprint },
      202,
    )
  const stale = await until(f.detail, (row) => row.state === 'stale')
  assert.equal(stale.quality, 'stale')
  for (const [i, receipt] of ['drop', 'late', 'failure', 'success'].entries()) {
    await f.api(sim + '/sources', 'PUT', {
      ...f.source,
      expectRevision: i + 1,
      scenario: { ...f.source.scenario, receipt, delayMs: 5, gatewayAcceptance: i !== 3 },
    })
    const sent = await send(receipt)
    const expected = ['outcome-unknown', 'outcome-unknown', 'execution-failed', 'rejected-before-execution'][i]
    await until(
      () => f.api(sent.queryUrl),
      (r) => r.status === expected,
    )
    if (receipt === 'late')
      await until(
        () => f.api(sent.queryUrl),
        (r) => r.status === 'late-executed',
      )
  }
})
test('模型角色匹配校验版本、摘要、三元组重叠与单台稀疏轴覆盖', () => {
  const resolved = resolvePlan('jet_fan', model, [{ ...mapping, revision: 1 }], { rotor: { axis: [1, 0, 0] } })
  assert.deepEqual(resolved.rule.axis, [1, 0, 0])
  assert.equal(resolved.frozen, false)
  assert.equal(resolvePlan('jet_fan', model, [{ ...mapping, confirmedModelSha: 'old' }], {}).frozen, true)
  const roles = ['Front_Arrow', 'Front_Cross', 'Back_Arrow', 'Back_Cross']
  const lane = {
    ...model,
    published: {
      ...model.published,
      primitives: roles.map((role, i) => ({ meshPath: role, gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: i })),
    },
  }
  assert.equal(resolvePlan('lane_indicator', lane, [], {}).frozen, false)
  lane.published.primitives[1].primitiveIndex = 0
  assert.equal(resolvePlan('lane_indicator', lane, [], {}).diagnostics.Front_Arrow, '动作角色重叠')
})
test('SSE 先登记监听后捕获快照，写背压立即断流并释放监听', async () => {
  let listener,
    removed = 0,
    seq = 1,
    unblock
  const waiting = new Promise((ok) => {
    unblock = ok
  })
  const runtime = {
    bootId: 'boot',
    get seq() {
      return seq
    },
    snapshot: () => [],
    subscribe(fn) {
      listener = fn
      return () => {
        removed++
      }
    },
  }
  const streams = createStreams({ get: () => ({ readMembers: () => waiting }) }, runtime)
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(frame) {
      this.frame = frame
      return false
    },
    destroy() {
      this.destroyed = true
      this.emit('close')
    },
  })
  const run = streams.open(res, new URLSearchParams('view=scene&layoutId=a'))
  listener({ type: 'patch', states: [], seq: ++seq })
  unblock(scene)
  await run
  assert.equal(res.destroyed, true)
  assert.match(res.frame, /"seq":2/)
  assert.equal(removed, 1)
  assert.equal(streams.count, 0)
})
for (const backend of ['SQLite', 'PostgreSQL'])
  test(
    backend + ' 六域行修订并发、唯一约束与存储隔离',
    { skip: backend === 'PostgreSQL' && !databaseUrl },
    async (t) => {
      let config, pg
      if (backend === 'PostgreSQL') {
        pg = await postgresFixture(t)
        config = pg.config
      } else {
        const dir = await mkdtemp(join(tmpdir(), 'linkage-cas-'))
        config = { stateFile: join(dir, 'domains.sqlite') }
        t.after(() => rm(dir, { recursive: true, force: true }))
      }
      const f = await fixture(t, { storage: config })
      const other = await fixture(t, { storage: pg ? await pg.runtimeConfig() : config })
      if (pg) pg.stores.push(...[f, other].map((x) => ({ close: () => x.ctx.fiber.dispose() })))
      const g = {
        id: 'G',
        name: '平台',
        enabled: false,
        baseUrl: 'https://gateway.invalid',
        secretRef: 'test-ref',
        expectRevision: 0,
      }
      for (const [path, row] of [
        [sim + '/sources', f.source],
        [gw + '/sources', g],
        [base + '/devices', device],
        [base + '/endpoints', endpoint],
        [base + '/bindings', binding],
        [base + '/role-maps', mapping],
      ]) {
        const saved = await f.api(path, 'PUT', row)
        assert.equal(saved.revision, 1)
        const update = { ...row, expectRevision: 1 }
        const race = await Promise.all(
          [f, other].map((client) =>
            fetch(client.origin + path, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(update),
            }),
          ),
        )
        assert.deepEqual(race.map((r) => r.status).sort(), [200, 409])
        assert.equal((await f.api(path))[0].revision, 2)
      }
      await f.api(base + '/devices', 'PUT', { ...device, id: 'D2' })
      await f.api(base + '/bindings', 'PUT', { ...binding, id: 'duplicate', deviceId: 'D2' }, 409)
      await f.api(base + '/bindings', 'PUT', { ...binding, id: 'duplicate' }, 409)
      await f.api(base + '/devices', 'DELETE', { id: 'D', expectRevision: 2 }, 409)
      const names = ['dg_sources', 'dl_bindings', 'dl_devices', 'dl_endpoints', 'dl_role_maps', 'ds_sources']
      if (pg)
        assert.deepEqual(
          (
            await pg.database.query("SELECT tablename FROM pg_tables WHERE schemaname='tunnel_view' ORDER BY tablename")
          ).rows.map((r) => r.tablename),
          names,
        )
      else {
        const db = new DatabaseSync(config.stateFile, { readOnly: true })
        try {
          assert.deepEqual(
            db
              .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
              .all()
              .map((r) => r.name),
            names,
          )
        } finally {
          db.close()
        }
      }
      for (const [path, id] of [
        [base + '/bindings', 'B'],
        [base + '/endpoints', 'E'],
        [base + '/devices', 'D'],
        [base + '/role-maps', 'R'],
        [gw + '/sources', 'G'],
        [sim + '/sources', 'S'],
      ]) {
        await f.api(path, 'DELETE', { id, expectRevision: 1 }, 409)
        await f.api(path, 'DELETE', { id, expectRevision: 2 })
      }
    },
  )
test('平台网关真实 HTTP/SSE 桩：鉴权、关联、断线、晚到、切源与零重发', { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { timeout: 1200 }),
    connections = [],
    posts = []
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test-token') return res.writeHead(401).end()
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': connected\n\n')
      const tag = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
      connections.push({
        res,
        tag,
        emit(body) {
          res.write('data: ' + JSON.stringify({ ...tag, ...body }) + '\n\n')
        },
      })
    } else {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const command = JSON.parse(Buffer.concat(chunks).toString())
      posts.push(command)
      res
        .writeHead(202, { 'content-type': 'application/json' })
        .end(JSON.stringify({ gatewayAcceptance: true, commandId: command.commandId }))
    }
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await f.seed()
  const g = {
    id: 'G',
    name: '网关',
    enabled: true,
    expectRevision: 0,
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    secretRef: 'secret-id',
  }
  const saved = await f.api(gw + '/sources', 'PUT', g)
  assert.equal(saved.secretRef, '••••')
  assert.doesNotMatch(JSON.stringify(await f.api(gw + '/sources')), /secret-id|test-token/)
  const gatewayDetails = await f.ctx.get('tunnelPluginDetails').get('device-gateway').runtimeConfig()
  assert.equal(gatewayDetails.values.sources[0].secretRef, '••••')
  assert.doesNotMatch(JSON.stringify(gatewayDetails), /secret-id|test-token/)
  await f.api(base + '/endpoints', 'PUT', { ...endpoint, id: 'GE', driverKind: 'gateway', sourceInstanceId: 'G' })
  const switched = await f.api(base + '/bindings', 'PUT', { ...binding, activeEndpointId: 'GE', expectRevision: 1 })
  assert.equal(switched.revision, 2)
  assert.equal((await f.detail()).sampleAt, null)
  const old = await until(() => connections.at(-1), Boolean)
  const stamp = Date.now()
  const sample = {
    type: 'points',
    seq: 1,
    ts: stamp,
    online: true,
    points: Object.fromEntries(
      Object.entries({ running: false, direction: 'forward', rpm: 0, fault: false }).map(([k, value]) => [
        k,
        { value, quality: 'good', ts: stamp },
      ]),
    ),
  }
  old.emit(sample)
  await until(f.detail, (r) => r.state === 'stopped')
  const send = async (key) =>
    f.api(
      base + '/commands',
      'POST',
      { bindingId: 'B', action: 'forward', fingerprint: (await f.detail()).fingerprint, clientRequestId: key },
      202,
    )
  const first = await send('g1')
  await until(
    () => f.api(first.queryUrl),
    (r) => r.status === 'awaiting-execution' && r.gatewayAcceptedAt,
  )
  await f.api(
    base + '/commands',
    'POST',
    { bindingId: 'B', action: 'stop', clientRequestId: 'busy', fingerprint: (await f.detail()).fingerprint },
    409,
  )
  old.emit({ ...sample, seq: 2 })
  old.emit({ type: 'deviceExecutionReceipt', sessionEpoch: 'wrong', commandId: first.commandId, success: true })
  assert.equal((await f.api(first.queryUrl)).status, 'awaiting-execution')
  await f.api(base + '/bindings', 'PUT', { ...binding, expectRevision: 2 }, 409)
  old.res.end()
  await until(
    () => f.api(first.queryUrl),
    (r) => r.status === 'outcome-unknown',
  )
  const reconnect = await until(
    () => connections.at(-1),
    (c) => c !== old,
  )
  reconnect.emit({ type: 'deviceExecutionReceipt', commandId: first.commandId, success: false })
  await until(
    () => f.api(first.queryUrl),
    (r) => r.status === 'late-failed',
  )
  const second = await send('g2')
  await until(
    () => f.api(second.queryUrl),
    (r) => r.status === 'awaiting-execution',
  )
  reconnect.emit({ type: 'deviceExecutionReceipt', commandId: second.commandId, success: true })
  await until(
    () => f.api(second.queryUrl),
    (r) => r.status === 'executed',
  )
  const third = await send('g3')
  await until(
    () => f.api(third.queryUrl),
    (r) => r.status === 'outcome-unknown',
  )
  await f.api(base + '/bindings', 'PUT', { ...binding, expectRevision: 2 })
  reconnect.emit({ ...sample, seq: 5, online: false })
  assert.equal((await f.detail()).sourceMode, 'simulator')
  assert.deepEqual(
    posts.map((c) => c.commandId),
    [first.commandId, second.commandId, third.commandId],
  )
  await f.api(base + '/commands', 'POST', { bindingId: 'B' }, 403, { origin: 'https://other.example' })
})
test('切源换代清空热态，旧会话、心跳和设备时间不能延长测点寿命', async (t) => {
  const f = await fixture(t, { ttl: 80 })
  await f.seed()
  await f.sources.dispose()
  const sessions = []
  const off = f.ctx.get('tunnelDeviceDrivers').register('simulator', {
    open(address, emit) {
      const tag = { externalDeviceKey: address.externalDeviceKey, sessionEpoch: address.sessionEpoch }
      sessions.push({ event: (body) => emit({ ...tag, ...body }), epoch: tag.sessionEpoch })
      return { close() {}, send: async () => ({ accepted: false }) }
    },
  })
  t.after(off)
  const old = sessions[0]
  const ts = Date.now() + 86400000
  const points = Object.fromEntries(
    Object.entries({ running: true, direction: 'reverse', rpm: 60, fault: false }).map(([key, value]) => [
      key,
      { value, quality: 'good', ts },
    ]),
  )
  old.event({ type: 'points', online: true, seq: 1, ts, points })
  const original = await f.detail()
  assert.equal(original.visual.radPerSec, -2 * Math.PI)
  old.event({ type: 'points', online: true, seq: 2, ts, points: {} })
  await until(f.detail, (r) => r.state === 'stale')
  await f.api(base + '/endpoints', 'PUT', { ...endpoint, id: 'other', externalDeviceKey: 'F2' })
  await f.api(base + '/bindings', 'PUT', { ...binding, expectRevision: 1, activeEndpointId: 'other' })
  const active = sessions.at(-1)
  assert.notEqual(active.epoch, old.epoch)
  old.event({ type: 'points', online: true, seq: 3, ts, points })
  assert.deepEqual((await f.detail()).points, {})
  active.event({ type: 'points', online: true, seq: 1, ts, points })
  assert.equal((await f.detail()).state, 'running_reverse')
  const restarted = await f.api(
    base + '/commands/12345678-1234-1234-1234-123456789abc.12345678-1234-1234-1234-123456789abc',
  )
  assert.equal(restarted.status, 'outcome-unknown')
})
