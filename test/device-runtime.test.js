import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
import { registerBusinessDetails } from '../dist/business-detail-registry.js'
import { resolvePlan } from '../dist/device-linkage/scene/plan.js'
import { isBusinessCard } from '../dist/business-detail-contract.js'
import { inventoryLookup, listInventoryEntries } from '../frontend/src/admin/domains/device-linkage/inventory.ts'
import { commandBook } from '../dist/device-linkage/commands.js'
import { createStreams } from '../dist/device-linkage/stream.js'
import { EventEmitter } from 'node:events'
import { SimulatedDeviceAdapter } from '../dist/device-simulator-engine.js'
import { simulatorDefinitions, templatePoints } from '../dist/device-simulator-definitions.js'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/device-linkage'
import * as dataSources from 'dsh-tunnel-view/data-sources'
import * as simulator from 'dsh-tunnel-view/device-simulator'
import * as gateway from 'dsh-tunnel-view/device-gateway'
import * as dictionaries from 'dsh-tunnel-view/dictionaries'
import {
  builtinPhysicalDictionaries, dictionariesPath, dictionariesService, physicalDictionariesResource,
} from 'dsh-tunnel-view/dictionaries-contract'
import { reduceDevice } from 'dsh-tunnel-view/device-runtime-contract'

test('模拟模板使用中文点位名称，车道指示器兼容旧种子和指令', async () => {
  const names = (template) => Object.fromEntries(templatePoints(template).map(({ pointKey, name }) => [pointKey, name]))
  assert.deepEqual(names('jet_fan'), {
    running: '运行状态', direction: '运转方向', rpm: '风机转速', fault: '故障报警',
  })
  assert.deepEqual(names('lane_indicator'), { mode: '指示模式', fault: '故障报警' })
  assert.deepEqual(names('co_sensor'), { coPpm: 'CO 浓度' })
  const points = templatePoints('lane_indicator')
  const mode = (defs) => defs.find((p) => p.pointKey === 'mode')
  assert.deepEqual(mode(points).enumValues, ['forward', 'prohibited', 'reverse', 'off'])
  for (const value of ['green_arrow', 'red_cross']) {
    const def = mode(templatePoints('lane_indicator', { mode: { value, quality: 'good' } }))
    assert.equal(def.initialValue, value)
    assert.ok(def.enumValues.includes(value))
  }
  const engine = new SimulatedDeviceAdapter()
  engine.configure({ externalDeviceKey: 'L', profileKey: 'lane_indicator', name: '车道指示器', points }, true)
  for (const [action, expected] of [['green_arrow', 'forward'], ['red_cross', 'prohibited']]) {
    await engine.command('L', { action })
    assert.equal(engine.list()[0].points.mode.value, expected)
  }
})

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
  sourceApi = '/twin/api/data-sources',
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
  const bridge = !options.simulatorOnly && await install(gateway, {
    resolveSecret: (ref) => (ref === 'secret-id' ? 'test-token' : undefined),
    baseDelayMs: 20,
  })
  const sourceCore = !options.simulatorOnly && await install(dataSources, options.ledgerFile ? { stateFile: options.ledgerFile } : {})
  const core = !options.simulatorOnly && await install(plugin, { staleMs: options.ttl ?? 10000, commandTimeoutMs: options.timeout ?? 1000 })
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
    install,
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
    sourceCore,
    bridge,
    sources,
    routes,
  }
}

test('三个物理工作台共用点位词表，字典或工作台卸载时仍可安全读取', async t => {
  const { api, ctx, install, routes, core, sources, sourceCore } = await fixture(t, { bare: true })
  const snapshot = () => api('/twin/api' + physicalDictionariesResource)
  assert.equal(routes.has(dictionariesPath), false)
  assert.deepEqual(await snapshot(), builtinPhysicalDictionaries)

  const fiber = await install(dictionaries, { stateFile: ':memory:' })
  const qualityPath = dictionariesPath + '/point_quality/items'
  const good = (await api(qualityPath)).find(row => row.key === 'good')
  await api(qualityPath + '/' + good.id, 'PUT',
    { label: '通信正常', sortOrder: 50, enabled: true, expectRevision: good.revision })
  await api(dictionariesPath + '/point_value_type/items', 'POST', { key: 'unsupported', label: '未定义类型' })
  const pointPath = dictionariesPath + '/device_point_name/items'
  await api(pointPath, 'POST', { key: 'shaft_temp', label: '轴端温度' })
  const bearing = (await api(pointPath)).find(row => row.key === 'bearing_temp')
  await api(pointPath + '/' + bearing.id, 'PUT',
    { label: '旧轴承温度', sortOrder: bearing.sortOrder, enabled: false, expectRevision: bearing.revision })
  const { source, categories } = await snapshot()
  assert.equal(source, 'dictionaries')
  assert.deepEqual(categories.point_quality.map(row => [row.key, row.label]), [
    ['bad', '异常'], ['stale', '过期'], ['good', '通信正常'],
  ])
  assert.deepEqual(categories.point_value_type.map(row => row.key), ['boolean', 'number', 'enum', 'string'])
  assert.deepEqual(categories.device_point_name.find(row => row.key === 'shaft_temp'),
    { key: 'shaft_temp', label: '轴端温度', fromDictionary: true })
  assert.deepEqual(categories.device_point_name.find(row => row.key === 'bearing_temp'),
    { key: 'bearing_temp', label: '轴承温度', fromDictionary: false })

  await fiber.dispose()
  assert.equal(routes.has(dictionariesPath), false)
  assert.deepEqual(await snapshot(), builtinPhysicalDictionaries)
  await ctx.plugin({ apply(scope) {
    scope.provide(dictionariesService, { async listItems() { throw new Error('storage unavailable') } })
  } }).await()
  assert.deepEqual(await snapshot(), builtinPhysicalDictionaries)
  await core.dispose()
  await sources.dispose()
  await sourceCore.dispose()
  assert.deepEqual(await snapshot(), builtinPhysicalDictionaries, '工作台卸载后，已打开页面仍可读取词表')
})

test('卸载字典时，被 PostgreSQL 锁阻塞的词表请求立即降级，旧连接限时回收', { skip: !databaseUrl, timeout: 15000 }, async t => {
  const { api, ctx, install } = await fixture(t, { simulatorOnly: true })
  const { database, config } = await postgresFixture(t)
  await database.query('CREATE SCHEMA tunnel_view')
  const storage = JSON.parse(await readFile(config.storageConfigFile, 'utf8'))
  const settings = new URL(storage.databaseUrl)
  settings.searchParams.set('statement_timeout', '0')
  settings.searchParams.set('query_timeout', '60000')
  await writeFile(config.storageConfigFile, JSON.stringify({ ...storage, databaseUrl: settings.href }))
  const fiber = await install(dictionaries, config)
  const locker = await database.connect()
  try {
    await locker.query('BEGIN')
    await locker.query('LOCK TABLE tunnel_view.dictionary_items IN ACCESS EXCLUSIVE MODE')
    const service = ctx.get(dictionariesService)
    await assert.rejects(service.listItems('point_quality', { enabledOnly: true, timeoutMs: 200 }),
      { code: '57014' })
    const reading = api('/twin/api' + physicalDictionariesResource)
    const blocked = async () => (await database.query(`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
    `, [locker.processID])).rows
    const pending = await until(blocked, rows => rows.length > 0)
    const started = performance.now()
    await fiber.dispose()
    assert.equal((await reading).source, 'builtin')
    assert.ok(performance.now() - started < 1500, '只读词表应随卸载立即返回默认值')
    // 保持锁不释放，确认旧连接自身在限时内退出。
    for (let attempt = 0; attempt < 40; attempt++) {
      const { rows } = await database.query('SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])',
        [pending.map(row => row.pid)])
      if (!rows.length) return
      await delay(100)
    }
    assert.fail('旧字典连接仍在等待 PostgreSQL 锁')
  } finally {
    await locker.query('ROLLBACK')
    locker.release()
    await fiber.dispose()
  }
})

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
        if (type === undefined && name.startsWith('event: '))
          return { type: name.slice(7), data: JSON.parse(data.slice(6)) }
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
test('按绑定查询在途与结果未明的指令，供页面刷新后恢复锁定', async (t) => {
  const f = await fixture(t, { timeout: 400 })
  await f.seed()
  const active = () => f.api(base + '/commands?bindingId=B')
  await f.api(base + '/commands', 'GET', undefined, 400)
  assert.equal(await f.api(base + '/commands?bindingId=missing'), null)
  assert.equal(await active(), null)
  let revision = 1
  const configure = async (scenario) => {
    const before = await f.detail()
    await f.api(sim + '/sources', 'PUT', {
      ...f.source,
      expectRevision: revision++,
      scenario: { ...f.source.scenario, ...scenario },
    })
    await until(f.detail, (row) => row.fingerprint !== before.fingerprint && row.quality === 'good')
  }
  const send = async (key) =>
    f.api(
      base + '/commands',
      'POST',
      { clientRequestId: key, bindingId: 'B', action: 'forward', fingerprint: (await f.detail()).fingerprint },
      202,
    )
  // 执行延迟期间指令在锁上，可按绑定原样查回；终态回执不再返回。
  await configure({ delayMs: 300 })
  const running = await send('in-flight')
  assert.equal((await active()).commandId, running.commandId)
  await until(
    () => f.api(running.queryUrl),
    (row) => row.status === 'executed',
  )
  assert.equal(await active(), null)
  // 晚到回执了结结果未明后不返回。
  await configure({ receipt: 'late', delayMs: 5 })
  const late = await send('late')
  await until(
    () => f.api(late.queryUrl),
    (row) => row.status === 'late-executed',
  )
  assert.equal(await active(), null)
  // 丢回执超时后结果未明，返回最近一条未过期的记录。
  await configure({ receipt: 'drop', delayMs: 5 })
  const lost = await send('lost')
  await until(
    () => f.api(lost.queryUrl),
    (row) => row.status === 'outcome-unknown',
  )
  assert.equal((await active()).commandId, lost.commandId)
  const again = await send('again')
  await until(
    () => f.api(again.queryUrl),
    (row) => row.status === 'outcome-unknown',
  )
  assert.equal((await active()).commandId, again.commandId)
})
test('模型角色匹配校验版本、摘要、三元组重叠与单台稀疏轴覆盖', () => {
  const resolved = resolvePlan('jet_fan', model, [{ ...mapping, revision: 1 }], { rotor: { axis: [1, 0, 0] } })
  assert.deepEqual(resolved.rule.axis, [1, 0, 0])
  assert.equal(resolved.frozen, false)
  assert.equal(resolvePlan('jet_fan', model, [{ ...mapping, confirmedModelSha: 'old' }], {}).frozen, true)
  const frame = { ...model.modules[0], moduleKey: 'frame' }
  const both = { ...model, modules: [...model.modules, frame] }
  const confirmation = { moduleKey: 'frame', sha256: 'published', moduleRevision: 1 }
  const plan = (confirmation) => resolvePlan('jet_fan', both, [mapping], { rotor: { moduleKey: 'frame', confirmation } })
  assert.match(plan().diagnostics.rotor, /重新确认/)
  assert.equal(plan(confirmation).frozen, false)
  for (const mismatch of [{ moduleKey: 'blades' }, { sha256: 'old' }, { moduleRevision: 2 }])
    assert.equal(plan({ ...confirmation, ...mismatch }).frozen, true)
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
function fakeResponse() {
  return Object.assign(new EventEmitter(), {
    frames: [], writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true },
    write(frame) { this.frames.push(frame); return Buffer.byteLength(frame) < 65536 },
    end(frame) { if (frame) this.frames.push(frame); this.writableEnded = true; this.emit('close') },
    destroy() { this.destroyed = true; this.emit('close') },
  })
}
test('SSE 大快照等待 drain 后按序发增量，积压超过上限后释放监听', async () => {
  const rows = Array.from({ length: 240 }, (_, id) => ({ id, diagnostic: 'x'.repeat(400) }))
  const events = new EventEmitter()
  const streams = createStreams({}, {
    bootId: 'boot', seq: 1, snapshot: () => rows,
    subscribe(fn) { events.on('change', fn); return () => events.off('change', fn) },
  })
  const res = fakeResponse()
  await streams.open(res, new URLSearchParams('view=summary'))
  assert.equal(res.destroyed, false)
  assert.equal(JSON.parse(res.frames[0].split('data: ')[1]).states.length, 240)
  const patch = { type: 'patch', seq: 2, states: [rows[0]] }
  events.emit('change', patch)
  assert.equal(res.frames.length, 1)
  res.emit('drain')
  assert.match(res.frames[1], /"seq":2/)
  for (let n = 0; n < 20; n++) events.emit('change', { ...patch, states: rows })
  assert.equal(res.destroyed, true)
  assert.equal(streams.count, 0)
  assert.equal(events.listenerCount('change'), 0)
})
test('停用插件立即结束等待成员查询的响应并撤销订阅', async () => {
  const members = Promise.withResolvers()
  let subscribed = 0
  const streams = createStreams({ get: () => ({ readMembers: () => members.promise }) }, {
    subscribe() { subscribed++; return () => subscribed-- },
    snapshot() { assert.fail('停用后不能生成首帧') },
  })
  const res = fakeResponse()
  const opening = streams.open(res, new URLSearchParams('view=scene&layoutId=a'))
  assert.equal(streams.count, 1)
  streams.close()
  assert.equal(streams.count, 0)
  assert.equal(subscribed, 0)
  assert.equal(res.writableEnded, true)
  members.resolve(scene)
  await opening
  assert.equal(res.frames.length, 0)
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
      // These hosts share the database but have separate source caches.
      const maskedId = 'masked'
      const sourcePath = gw + '/sources'
      const masked = { ...g, id: maskedId, baseUrl: g.baseUrl + '/new-path', secretRef: '••••', expectRevision: 1 }
      await f.api(sourcePath, 'PUT', { ...g, id: maskedId })
      assert.equal((await other.api(sourcePath, 'PUT', masked)).revision, 2)
      await f.api(sourcePath, 'PUT', masked, 409)
      await f.api(sourcePath, 'PUT', { ...masked, baseUrl: 'https://different.invalid' }, 409)
      await f.api(sourcePath, 'PUT', { ...masked, expectRevision: 2, baseUrl: 'https://different.invalid' }, 400)
      await other.api(sourcePath, 'PUT', { ...masked, expectRevision: 2, secretRef: 'rotated' })
      assert.equal((await f.api(sourcePath, 'PUT', { ...masked, expectRevision: 3 })).revision, 4)
      if (pg) {
        const { rows } = await pg.database.query('SELECT secret_ref FROM tunnel_view.src_instances WHERE source_id=$1', [maskedId])
        assert.equal(rows[0].secret_ref, 'rotated')
      } else {
        const db = new DatabaseSync(config.stateFile, { readOnly: true })
        try { assert.equal(db.prepare('SELECT secret_ref FROM src_instances WHERE source_id=?').get(maskedId).secret_ref, 'rotated') }
        finally { db.close() }
      }
      await f.api(sourcePath, 'DELETE', { id: maskedId, expectRevision: 4 })
      await f.api(base + '/devices', 'PUT', { ...device, id: 'D2' })
      await f.api(base + '/bindings', 'PUT', { ...binding, id: 'duplicate', deviceId: 'D2' }, 409)
      await f.api(base + '/bindings', 'PUT', { ...binding, id: 'duplicate' }, 409)
      await f.api(base + '/devices', 'DELETE', { id: 'D', expectRevision: 2 }, 409)
      const names = ['dg_sources', 'dl_bindings', 'dl_devices', 'dl_endpoints', 'dl_role_maps', 'ds_sources','sim_devices','sim_points','sim_seed_imports','src_devices','src_instances','src_points']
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
      if (posts.length === 3) {
        // A healthy JSON prefix with a never-ending oversized body must be cancelled immediately.
        res.writeHead(202).write(JSON.stringify({ gatewayAcceptance: true, commandId: command.commandId }) + ' '.repeat(65536))
        res.on('close', () => { command.cancelled = true })
        return
      }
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
  const initialFingerprint = (await f.detail()).fingerprint
  const change = { ...g, expectRevision: 1, secretRef: '••••' }
  await f.api(gw + '/sources', 'PUT', { ...change, baseUrl: 'https://elsewhere.invalid' }, 400)
  const first = await send('g1')
  await f.api(gw + '/sources', 'PUT', { ...change, enabled: false }, 409)
  await f.api(gw + '/sources', 'PUT', { ...change, baseUrl: g.baseUrl + '/v2' }, 409)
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
  await f.api(gw + '/sources', 'PUT', { ...change, baseUrl: g.baseUrl + '/v2' })
  await until(() => connections.at(-1), c => c !== reconnect)
  assert.notEqual((await f.detail()).fingerprint, initialFingerprint)
  await f.api(base + '/commands', 'POST', {
    bindingId: 'B', action: 'stop', clientRequestId: 'stale-source', fingerprint: initialFingerprint,
  }, 409)
  const third = await send('g3')
  await until(
    () => f.api(third.queryUrl),
    (r) => r.status === 'outcome-unknown',
  )
  await until(() => posts[2], command => command.cancelled)
  assert.equal((await f.api(third.queryUrl)).gatewayAcceptedAt, undefined)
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
  for (let seq = 2; seq <= 4; seq++) {
    const extra = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [seq + '-' + i, points.rpm]))
    active.event({ type: 'points', online: true, seq, ts, points: extra })
  }
  assert.deepEqual(Object.keys((await f.detail()).points).sort(), Object.keys(points).sort())
  const restarted = await f.api(
    base + '/commands/12345678-1234-1234-1234-123456789abc.12345678-1234-1234-1234-123456789abc',
  )
  assert.equal(restarted.status, 'outcome-unknown')
})

test('模拟源修改与命令提交互斥，旧快照不能向新源发送', async t => {
  const f = await fixture(t, { timeout: 5000 })
  await f.seed()
  const before = (await f.detail()).fingerprint
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const changing = f.ctx.get('tunnelDeviceDrivers').changeSource('simulator', 'S', async () => {
    started.resolve()
    await release.promise
  })
  await started.promise
  try {
    await f.api(base + '/commands', 'POST', { bindingId: 'B', action: 'stop', clientRequestId: 'racing', fingerprint: before }, 409)
  } finally {
    release.resolve()
    await changing
  }
  const change = { ...f.source, expectRevision: 1, scenario: { ...f.source.scenario, receipt: 'drop' } }
  await f.api(sim + '/sources', 'PUT', change)
  const spare = { ...f.source, id: 'spare' }
  await f.api(sim + '/sources', 'PUT', spare)
  await f.api(base + '/endpoints', 'PUT', { ...endpoint, id: 'backup', sourceInstanceId: spare.id })
  await f.api(base + '/bindings', 'PUT', { ...binding, id: 'inactive', enabled: false, activeEndpointId: 'backup' })
  const cmd = { bindingId: 'B', clientRequestId: 'dropped', action: 'stop', fingerprint: (await f.detail()).fingerprint }
  const sent = await f.api(base + '/commands', 'POST', cmd, 202)
  await until(() => f.api(sent.queryUrl), c => c.status === 'awaiting-execution')
  assert.equal((await f.api(sim + '/sources', 'PUT', { ...spare, enabled: false, expectRevision: 1 })).revision, 2)
  assert.equal((await f.api(sent.queryUrl)).status, 'awaiting-execution')
  await f.api(sim + '/sources', 'PUT', { ...change, expectRevision: 2, enabled: false }, 409)
  await f.api(sim + '/sources', 'DELETE', { id: f.source.id, expectRevision: 2 }, 409)
  assert.equal((await f.detail()).fingerprint, cmd.fingerprint)
})

test('删除仍被端点引用的数据源返回 409，更换数据源或删除端点后放行', async t => {
  const f = await fixture(t)
  await f.seed()
  const drivers = f.ctx.get('tunnelDeviceDrivers')
  const remove = (path, id, revision = 1) =>
    fetch(f.origin + path, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, expectRevision: revision }),
    })
  const guard = '请先解绑或更换端点数据源。'
  assert.deepEqual((await drivers.referencingEndpoints('simulator', 'S')).map((row) => row.id), ['E'])
  assert.deepEqual(await drivers.referencingEndpoints('gateway', 'S'), [])

  await f.api(base + '/endpoints', 'PUT', { ...endpoint, id: 'E2', externalDeviceKey: 'F2' })
  const refused = await remove(sim + '/sources', 'S')
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).message, '该数据源仍被端点引用：E、E2，' + guard)

  const g = { id: 'G', name: '平台', enabled: true, baseUrl: 'https://gateway.invalid', secretRef: 'secret-id', expectRevision: 0 }
  await f.api(gw + '/sources', 'PUT', g)
  await f.api(sim + '/sources', 'PUT', { ...f.source, id: 'S2' })
  await f.api(base + '/endpoints', 'PUT', {
    ...endpoint, id: 'E3', driverKind: 'gateway', sourceInstanceId: 'G', externalDeviceKey: 'F3',
  })
  assert.equal((await remove(gw + '/sources', 'G')).status, 409)
  // 端点改指其他数据源后，原数据源不再计入引用。
  await f.api(base + '/endpoints', 'PUT', { ...endpoint, id: 'E2', sourceInstanceId: 'S2', expectRevision: 1 })
  const rest = await remove(sim + '/sources', 'S')
  assert.equal(rest.status, 409)
  assert.equal((await rest.json()).message, '该数据源仍被端点引用：E，' + guard)
  assert.deepEqual((await f.api(sim + '/sources')).map((row) => row.id), ['S', 'S2'])

  // 解绑并删除仍在引用的端点后，两个数据源均可删除。
  await f.api(base + '/bindings', 'DELETE', { id: 'B', expectRevision: 1 })
  for (const id of ['E', 'E3']) await f.api(base + '/endpoints', 'DELETE', { id, expectRevision: 1 })
  await f.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 1 })
  await f.api(gw + '/sources', 'DELETE', { id: 'G', expectRevision: 1 })
  assert.deepEqual((await f.api(sim + '/sources')).map((row) => row.id), ['S2'])
  assert.deepEqual((await f.api(gw + '/sources')).map((row) => row.id), [])
})

test('跨设备流量达硬上限时保留幂等窗口，过期后释放容量并保留在途锁', async t => {
  let clock = 0
  const sends = new Map()
  const book = commandBook('boot', 30000, () => {}, { retentionMs: 50, now: () => clock })
  t.after(() => book.dispose())
  const resolve = id => ({
    fingerprint: 'fp', diagnostic: 'bound', bindingId: id, deviceId: id, profileKey: 'jet_fan',
    commandMap: {}, sessionEpoch: id, externalDeviceKey: id, sourceMode: 'gateway', sourceInstanceId: id,
    session: { async send() { sends.set(id, (sends.get(id) ?? 0) + 1); return { accepted: true } } },
  })
  const post = (id, key) => book.submit({ bindingId: id, action: 'stop', fingerprint: 'fp', clientRequestId: key }, resolve)
  async function complete(id, key) {
    const row = post(id, key)
    await Promise.resolve()
    book.receipt(row.commandId, id, id, true)
    return row.commandId
  }
  const live = post('busy', 'hold')
  const first = await complete('A', 'retry')
  clock = 49
  for (let i = 0; i < 1022; i++) await complete('B', String(i))
  assert.throws(() => post('B', 'overflow'), { status: 503 })
  assert.equal(post('A', 'retry').commandId, first)
  await Promise.resolve()
  assert.equal(sends.get('A'), 1)
  assert.equal(book.get(first).status, 'executed')

  clock = 50
  await complete('B', 'overflow')
  assert.throws(() => book.get(first), { status: 404 })
  assert.throws(() => post('A', 'retry'), { status: 503 })
  clock = 99
  assert.notEqual(await complete('A', 'retry'), first)
  assert.equal(sends.get('A'), 2)
  assert.equal(post('busy', 'hold').commandId, live.commandId)
  assert.equal(book.busy('busy'), true)
  assert.equal(book.get(live.commandId).status, 'awaiting-execution')
})

test('按绑定查询优先返回锁上的在途指令，其次为保留期内结果未明的指令', async t => {
  let clock = 0
  const book = commandBook('boot', 30000, () => {}, { retentionMs: 50, now: () => clock })
  t.after(() => book.dispose())
  const resolve = id => ({
    fingerprint: 'fp', diagnostic: 'bound', bindingId: id, deviceId: id, profileKey: 'jet_fan',
    commandMap: {}, sessionEpoch: id, externalDeviceKey: id, sourceMode: 'gateway', sourceInstanceId: id,
    session: { async send() { return { accepted: true } } },
  })
  const post = (bindingId, key) =>
    book.submit({ bindingId, action: 'stop', fingerprint: 'fp', clientRequestId: key }, resolve)
  assert.equal(book.activeForBinding('B'), null)
  const first = post('B', 'one')
  // 提交即在锁上，无需等待派发完成即可按绑定查回。
  assert.equal(book.activeForBinding('B').commandId, first.commandId)
  await Promise.resolve()
  assert.equal(book.activeForBinding('B').status, 'awaiting-execution')
  book.receipt(first.commandId, 'B', 'B', true)
  assert.equal(book.activeForBinding('B'), null)
  const lost = post('B', 'two')
  await Promise.resolve()
  book.disconnect('B')
  assert.equal(book.activeForBinding('B').status, 'outcome-unknown')
  assert.equal(book.activeForBinding('B').commandId, lost.commandId)
  const live = post('B', 'three')
  // 锁已随结果未明释放：新的在途指令优先于结果未明的旧指令。
  assert.equal(book.activeForBinding('B').commandId, live.commandId)
  book.receipt(live.commandId, 'B', 'B', true)
  assert.equal(book.activeForBinding('B').commandId, lost.commandId)
  book.receipt(lost.commandId, 'B', 'B', false)
  assert.equal(book.activeForBinding('B'), null)
  clock = 51
  const other = post('C', 'four')
  await Promise.resolve()
  assert.equal(book.activeForBinding('B'), null)
  assert.equal(book.activeForBinding('C').commandId, other.commandId)
})

test('台账实时投影始终关联启用的绑定 ID', () => {
  const active = { id: 'A', businessId: 'I', enabled: true }, disabled = { ...active, id: 'Z', enabled: false }
  for (const bindings of [[active, disabled], [disabled, active]]) {
    for (const states of [[active, disabled], [disabled, active]]) {
      const lookup = inventoryLookup(bindings, states.map(row => ({ id: row.id, businessInstanceId: 'I' })))
      assert.equal(lookup('I').live.id, lookup('I').binding.id)
      assert.equal(lookup('I').binding.id, 'A')
    }
  }
})

test('详情卡逐卡排除无效字段和日期，保留同批正常卡', () => {
  const good = { title: '状态', badge: 'OK', href: '/twin/device-linkage', fields: [{ label: '状态', value: '好' }], asOf: 0 }
  const cards = [null, {}, ...[null, {}, [null], [{ label: '状态', value: {} }]].map(fields => ({ ...good, fields })),
    ...['bad', NaN, Infinity, 1e20].map(asOf => ({ ...good, asOf })), good]
  assert.deepEqual(cards.filter(isBusinessCard), [good])
})

test('异常装配保留台账行，重复刷新只查询仍绑定的摆放', async () => {
  const rows = ['invalid', 'bound'].map((status, id) => ({ id: String(id),
    binding: { status, objectName: '摆放' + id, object: { kind: 'placement', id } },
  }))
  const reads = []
  for (let refresh = 0; refresh < 2; refresh++) {
    const entries = await listInventoryEntries(rows, new AbortController().signal, async id => {
      reads.push(id)
      return { object: { name: '有效摆放' }, ancestors: [] }
    })
    assert.deepEqual(entries.map(row => row.path), ['摆放0', '有效摆放'])
  }
  assert.deepEqual(reads, [1, 1])
})

test('统一源目录、四类现场 I/O、绑定引用与用户自定义监测动作', async (t) => {
  const f = await fixture(t)
  const source = { driverKind: 'simulator', sourceId: 'S', name: '物理模拟', enabled: true, expectRevision: 0 }
  await f.api(sourceApi + '/sources', 'PUT', source)
  await f.api(sim + '/devices', 'PUT', { sourceId: 'S', deviceId: 'F', name: '空白 PLC', expectRevision: 0 })
  const address = { driverKind: 'simulator', sourceId: 'S', externalDeviceKey: 'F' }
  const defs = [
    { pointKey: 'co', type: 'number', initialValue: 10, unit: 'ppm', fluctuation: { min: 0, max: 20, step: 1 } },
    { pointKey: 'alarm', type: 'boolean', initialValue: false },
    { pointKey: 'mode', type: 'enum', enumValues: ['on', 'off'], initialValue: 'off' },
    { pointKey: 'note', type: 'string', initialValue: '检修', access: 'rw' },
  ]
  for (const p of defs) await f.api(sim + '/point-definitions', 'PUT', { ...address, ...p, expectRevision: 0 })
  const service = f.ctx.get('tunnelDataSources')
  const catalog = () => f.api(sourceApi + '/points?' + new URLSearchParams(address))
  assert.equal((await catalog()).length, 4)
  assert.equal(service.snapshot().length, 1)
  await assert.rejects(service.writePoint({ ...address, pointKey: 'co' }, 11), { status: 403 })
  await service.writePoint({ ...address, pointKey: 'note' }, '巡检')
  await f.api(sim + '/points', 'POST', { ...address, pointKey: 'co', value: 21 })
  const pointBindings = [
    {
      key: 'coPpm',
      label: '浓度',
      unit: 'ppm',
      type: 'number',
      physicalKey: 'co',
      map: { kind: 'scale', factor: 2, offset: 1 },
    },
    { key: 'alarm', type: 'boolean', physicalKey: 'alarm' },
  ]
  for (const [route, row] of [
    ['devices', { ...device, profileKey: '' }],
    ['endpoints', endpoint],
    ['bindings', { ...binding, pointBindings, actionBindings: [] }],
  ])
    await f.api(base + '/' + route, 'PUT', row)
  const state = await f.detail()
  assert.equal(state.state, 'online')
  assert.deepEqual(state.actions, [])
  assert.equal(state.fields[0].value, 43)
  await f.api(base+'/endpoints','PUT',{...endpoint,expectRevision:1,externalDeviceKey:'unknown'},400)
  assert.equal((await f.api(base+'/endpoints'))[0].revision,1)
  const card = (await f.api('/twin/api/business-detail-contributions?businessId=I'))[0]
  assert.equal(card.fields.find((p) => p.label === '浓度').value, '43 ppm')
  const [reference] = (await catalog()).find((p) => p.pointKey === 'co').references
  assert.equal(reference.businessId, 'I')
  assert.equal(reference.businessName, device.name)
  const stream = await events(f.origin + base + '/stream?view=detail&bindingId=B')
  t.after(stream.close)
  await stream.next('snapshot')
  await f.api(sim + '/points', 'POST', { ...address, points: { co: 31, alarm: true } })
  assert.equal((await stream.next('patch')).states[0].fields[0].value, 63)
  stream.close()
  await f.api(sim + '/point-definitions', 'DELETE', { ...address, pointKey: 'co', expectRevision: 1 }, 409)
  await f.api(sourceApi + '/sources', 'DELETE', { ...source, expectRevision: 1 }, 409)
  for (const mode of ['emergency_smoke', 'batch_fault', 'batch_offline', 'normal']) {
    const [sample] = await f.api(sim + '/scenarios', 'POST', { sourceId: 'S', mode })
    if (mode === 'batch_fault') assert.equal(sample.points.co.quality, 'bad')
    if (mode === 'batch_offline') assert.equal(sample.online, false)
    if (mode === 'emergency_smoke') assert.equal(sample.points.co.value, 150)
    if (mode === 'normal') assert.equal(sample.points.co.value, 10)
  }
  await f.core.dispose()
  assert.equal((await catalog())[0].referencesAvailable, false)
  assert.equal(service.snapshot().length, 1)
  await f.api(sim + '/devices', 'DELETE', { ...address, expectRevision: 1 }, 409)
  await f.sources.dispose()
  assert.deepEqual(
    service.listDrivers().map((d) => d.kind),
    ['gateway'],
  )
  assert.equal((await catalog()).length, 4)
  await f.api(sourceApi + '/sources', 'PUT', { ...source, expectRevision: 1 }, 503)
})

for (const backend of ['SQLite', 'PostgreSQL'])
  test(backend + ' 模拟设备和点位 CAS 编辑立即投影到统一目录并保留采集会话', {
    skip: backend === 'PostgreSQL' && !databaseUrl,
    timeout: 15000,
  }, async (t) => {
    const pg = backend === 'PostgreSQL' ? await postgresFixture(t) : undefined
    const f = await fixture(t, { storage: pg?.config })
    if (pg) pg.stores.push({ close: () => f.ctx.fiber.dispose() })
    await f.seed()
    const address = { sourceId: 'S', externalDeviceKey: 'F' }
    const sourceQuery = new URLSearchParams({ sourceId: 'S', driverKind: 'simulator' })
    const pointQuery = new URLSearchParams({ ...address, driverKind: 'simulator' })
    const stream = await events(f.origin + sourceApi + '/stream?' + sourceQuery)
    t.after(stream.close)
    await stream.next('snapshot')
    const watchEvents = []
    const watch = f.ctx.get('tunnelDataSources').watch('simulator', {
      sourceInstanceId: 'S', externalDeviceKey: 'F', profileKey: 'jet_fan', sessionEpoch: 'test-watch',
    }, (e) => watchEvents.push(e))
    t.after(() => watch.close())
    const raw = async () => (await f.api(sourceApi + '/snapshot?' + sourceQuery))[0]
    const fingerprint = (await f.detail()).fingerprint
    const epoch = (await raw()).sessionEpoch
    const [before] = await f.api(sim + '/devices?sourceId=S')
    await f.api(sim + '/points', 'POST', { ...address, online: false, points: { rpm: 601 } })
    await stream.next('sample')
    const rename = { ...address, name: '左洞轴流风机', expectRevision: before.revision }
    await f.api(sim + '/devices', 'PUT', rename)
    const renamed = await stream.next()
    assert.equal(renamed.type, 'directory')
    assert.equal(renamed.data.sourceId, 'S')
    assert.equal((await raw()).sessionEpoch, epoch)
    assert.equal((await f.detail()).fingerprint, fingerprint)
    const [catalogDevice] = await f.api(sourceApi + '/devices?' + sourceQuery)
    assert.equal(catalogDevice.name, rename.name)
    assert.equal(catalogDevice.profileKey, 'jet_fan')
    assert.equal(catalogDevice.references[0].businessName, device.name)
    const [after] = await f.api(sim + '/devices?sourceId=S')
    assert.equal(after.online, false)
    assert.equal(after.points.rpm.value, 601)
    assert.equal((await raw()).points.rpm.value, 601)
    assert.equal(after.revision, before.revision + 1)
    await f.api(sim + '/devices', 'PUT', { ...rename, name: '过期编辑' }, 409)

    const defs = await f.api(sim + '/point-definitions?' + new URLSearchParams(address))
    const rpm = defs.find((p) => p.pointKey === 'rpm')
    assert.equal(rpm.name, '风机转速')
    const fluctuation = { min: 0, max: 1200, step: 20, enabled: false }
    const edited = { ...address, ...rpm, name: '电机转速', unit: '转/分', access: 'rw', fluctuation, expectRevision: rpm.revision }
    await f.api(sim + '/point-definitions', 'PUT', edited)
    assert.equal((await stream.next()).type, 'directory')
    assert.equal((await raw()).sessionEpoch, epoch)
    assert.equal((await f.detail()).fingerprint, fingerprint)
    await f.api(sim + '/point-definitions', 'PUT', { ...edited, name: '过期编辑' }, 409)
    const points = await f.api(sourceApi + '/points?' + pointQuery)
    const projected = points.find((p) => p.pointKey === 'rpm')
    assert.equal(projected.name, edited.name)
    assert.equal(projected.unit, edited.unit)
    assert.equal(projected.access, 'rw')
    assert.deepEqual(projected.fluctuation, fluctuation)
    assert.equal(projected.references[0].businessName, device.name)
    const direction = defs.find((p) => p.pointKey === 'direction')
    const enumValues = ['forward', 'reverse', 'maintenance']
    await f.api(sim + '/point-definitions', 'PUT', { ...address, ...direction, enumValues, expectRevision: direction.revision })
    assert.deepEqual((await f.api(sourceApi + '/points?' + pointQuery)).find((p) => p.pointKey === 'direction').enumValues, enumValues)
    assert.equal((await stream.next()).type, 'directory')
    await f.api(sim + '/points', 'POST', { ...address, points: { rpm: 602 } })
    assert.equal((await stream.next()).data.message.points.rpm.value, 602)
    assert.equal(watchEvents.at(-1).points.rpm.value, 602)
    assert.equal(watchEvents.at(-1).sessionEpoch, 'test-watch')
    stream.close()
  })

test('模拟台拒绝移除正在输出的枚举值，保留原现场值和质量', async (t) => {
  const f = await fixture(t)
  await f.api(sim + '/sources', 'PUT', f.source)
  const address = { sourceId: 'S', externalDeviceKey: 'F' }
  const pointPath = sim + '/point-definitions?' + new URLSearchParams(address)
  const readDefinition = async () => (await f.api(pointPath)).find((p) => p.pointKey === 'direction')
  const before = await readDefinition()
  await f.api(sim + '/points', 'POST', { ...address, pointKey: 'direction', value: 'reverse', quality: 'bad' })
  const readPoint = async () => (await f.api(sim + '/devices?sourceId=S'))[0].points.direction
  const original = await readPoint()
  const edit = { ...address, ...before, expectRevision: before.revision }
  const refused = await fetch(f.origin + sim + '/point-definitions', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...edit, enumValues: ['forward', 'maintenance'] }),
  })
  assert.equal(refused.status, 400)
  assert.match((await refused.json()).message, /当前实时值「reverse」不在新枚举集中/)
  assert.deepEqual(await readDefinition(), before)
  assert.deepEqual(await readPoint(), original)
  const valid = { ...edit, enumValues: ['forward', 'reverse', 'maintenance'] }
  await f.api(sim + '/point-definitions', 'PUT', { ...valid, access: ['rw'] }, 400)
  assert.deepEqual(await readDefinition(), before)
  await f.api(sim + '/point-definitions', 'PUT', valid)
  assert.deepEqual((await readDefinition()).enumValues, valid.enumValues)
  assert.deepEqual(await readPoint(), original)
})

test('旧车道指示种子以 off 或缺省初值导入后，现场写点仍兼容旧枚举', async (t) => {
  const f = await fixture(t)
  await f.api(sim + '/sources', 'PUT', {
    ...f.source,
    scenario: { devices: [
      { id: 'off', profileKey: 'lane_indicator', points: { mode: 'off' } },
      { id: 'default', profileKey: 'lane_indicator' },
      { id: 'legacy', profileKey: 'lane_indicator', points: { mode: 'green_arrow' } },
    ] },
  })
  for (const externalDeviceKey of ['off', 'default', 'legacy']) {
    const address = { sourceId: 'S', externalDeviceKey }
    const defs = await f.api(sim + '/point-definitions?' + new URLSearchParams(address))
    if (externalDeviceKey !== 'legacy')
      assert.deepEqual(defs.find((p) => p.pointKey === 'mode').enumValues, ['forward', 'prohibited', 'reverse', 'off'])
    for (const [legacy, canonical] of [['green_arrow', 'forward'], ['red_cross', 'prohibited']]) {
      await f.api(sim + '/points', 'POST', { ...address, pointKey: 'mode', value: legacy, quality: 'bad' })
      const row = (await f.api(sim + '/devices?sourceId=S')).find((d) => d.externalDeviceKey === externalDeviceKey)
      assert.equal(row.points.mode.value, externalDeviceKey === 'legacy' ? legacy : canonical)
      assert.equal(row.points.mode.quality, 'bad')
    }
  }
})

test('生产网关配置及原始采集独立于模拟器与联动生命周期', async (t) => {
  const f = await fixture(t, { bare: true })
  await f.sources.dispose()
  await f.core.dispose()
  const core = f.ctx.get('tunnelDataSources')
  assert.deepEqual(
    core.listDrivers().map((d) => d.kind),
    ['gateway'],
  )
  const g = await f.api('/twin/api/data-sources/sources', 'PUT', {
    driverKind: 'gateway',
    sourceId: 'physical',
    name: '现场',
    enabled: true,
    expectRevision: 0,
    driverConfig: {
      baseUrl: 'https://test.invalid',
      devices: [
        {
          externalDeviceKey: 'PLC',
          name: '现场设备',
          points: [{ pointKey: 'V', type: 'number', access: 'ro', unit: 'V' }],
        },
      ],
    },
    secretRef: 'unused',
  })
  assert.equal(g.secretRef, '••••')
  assert.equal(core.snapshot().length, 1)
  assert.equal((await core.listDevices('gateway', 'physical'))[0].referencesAvailable, false)
  assert.equal(
    (await core.listPoints({ driverKind: 'gateway', sourceId: 'physical', externalDeviceKey: 'PLC' }))[0].unit,
    'V',
  )
  assert.throws(() => core.register('gateway', { open: () => assert.fail('重复采集') }))
  assert.equal(core.snapshot().length, 1)
  await f.bridge.dispose()
  assert.equal(core.snapshot().length, 0)
  assert.equal((await core.listDevices('gateway', 'physical'))[0].driverAvailable, false)
})

test('现场数值波动、读写类型约束与延迟回执日志', async (t) => {
  let clock = 0
  const engine = new SimulatedDeviceAdapter(() => clock)
  engine.configure(
    {
      externalDeviceKey: 'PLC',
      name: 'PLC',
      points: [
        {
          pointKey: 'co',
          type: 'number',
          initialValue: 0,
          access: 'ro',
          unit: 'ppm',
          fluctuation: { min: 0, max: 2, step: 1 },
        },
      ],
    },
    true,
  )
  for (const value of [1, 2, 0]) {
    clock++
    engine.tick()
    assert.equal(engine.list()[0].points.co.value, value)
  }
  const f = await fixture(t)
  await f.seed()
  await f.api(sim + '/sources', 'PUT', {
    ...f.source,
    expectRevision: 1,
    scenario: { ...f.source.scenario, receipt: 'delayed', delayMs: 100 },
  })
  const sent = await f.api(
    base + '/commands',
    'POST',
    { bindingId: 'B', clientRequestId: 'delayed', fingerprint: (await f.detail()).fingerprint, action: 'stop' },
    202,
  )
  await until(
    () => f.api(sent.queryUrl),
    (row) => row.status === 'executed',
  )
  const logs = await f.api(sim + '/command-log?sourceId=S')
  assert.deepEqual(
    logs.filter((r) => r.commandId === sent.commandId).map((r) => r.phase),
    ['received', 'accepted', 'success'],
  )
  const redirect = await fetch(f.origin + '/twin/device-runtime?businessId=I', { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), '/twin/device-linkage?businessId=I')
  await f.sourceCore.dispose()
  assert.equal((await f.detail()).state, 'offline')
  await f.api(sim + '/points', 'POST', { sourceId: 'S', deviceId: 'F', points: { rpm: 90 } })
  await f.api(
    base + '/commands',
    'POST',
    { bindingId: 'B', clientRequestId: 'offline', fingerprint: (await f.detail()).fingerprint, action: 'stop' },
    409,
  )
})

test('SQLite 旧绑定原位转换一次并保留端点、角色和行修订', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'binding-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'domains.db') }
  const original = await fixture(t, { storage })
  await original.seed()
  await original.ctx.fiber.dispose()
  const db = new DatabaseSync(storage.stateFile)
  try {
    db.exec('ALTER TABLE dl_bindings DROP COLUMN pairing_json')
  } finally {
    db.close()
  }
  let first
  for (let pass = 0; pass < 2; pass++) {
    const next = await fixture(t, { storage })
    const [row] = await next.api(base + '/bindings')
    assert.equal(row.revision, 1)
    assert.equal(row.activeEndpointId, 'E')
    assert.ok(row.pointBindings.some((p) => p.key === 'rpm' && p.requiredForState))
    assert.ok(row.actionBindings.some((a) => a.action === 'rotate'))
    assert.equal((await next.api(base + '/role-maps'))[0].revision, 1)
    if (pass) assert.deepEqual(row, first)
    first = row
    await next.ctx.fiber.dispose()
  }
})

test(
  'ADR 0005 旧库经管理员幂等预配后由 DML 账号首次迁移，保留种子质量且全程零 DDL',
  { skip: !databaseUrl },
  async (t) => {
    const pg = await postgresFixture(t)
    // These are the six deployed ADR 0005 tables, prior to any source or simulator schema.
    await pg.database.query(`
    CREATE SCHEMA tunnel_view;
    SET search_path=tunnel_view;
    CREATE TABLE dg_sources (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL,base_url TEXT NOT NULL,secret_ref TEXT NOT NULL);
    CREATE TABLE ds_sources (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL,scenario_json TEXT NOT NULL);
    CREATE TABLE dl_devices (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,name TEXT NOT NULL,profile_key TEXT NOT NULL,enabled INTEGER NOT NULL);
    CREATE TABLE dl_endpoints (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,device_id TEXT NOT NULL REFERENCES dl_devices(id),driver_kind TEXT NOT NULL,source_instance_id TEXT NOT NULL,external_device_key TEXT NOT NULL,point_map_json TEXT NOT NULL,command_map_json TEXT NOT NULL,UNIQUE(id,device_id),UNIQUE(driver_kind,source_instance_id,external_device_key));
    CREATE TABLE dl_bindings (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,business_id TEXT NOT NULL,expected_placement_id INTEGER NOT NULL,expected_type_key TEXT NOT NULL,device_id TEXT NOT NULL,active_endpoint_id TEXT NOT NULL,role_overrides_json TEXT NOT NULL,enabled INTEGER NOT NULL,FOREIGN KEY(active_endpoint_id,device_id) REFERENCES dl_endpoints(id,device_id));
    CREATE UNIQUE INDEX dl_binding_business ON dl_bindings(business_id) WHERE enabled=1;
    CREATE UNIQUE INDEX dl_binding_device ON dl_bindings(device_id) WHERE enabled=1;
    CREATE TABLE dl_role_maps (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,meta_model_id INTEGER NOT NULL,action_preset TEXT NOT NULL,role_key TEXT NOT NULL,module_key TEXT NOT NULL,confirmed_model_sha TEXT NOT NULL,confirmed_module_revision INTEGER NOT NULL,UNIQUE(meta_model_id,action_preset,role_key));
    INSERT INTO dl_devices VALUES ('D',3,'风机','jet_fan',1);
    INSERT INTO dl_endpoints VALUES ('E',4,'D','simulator','S','F','{}','{}');
    INSERT INTO dl_bindings VALUES ('B',5,'I',7,'meta-model:1','D','E','{}',1);
    INSERT INTO dl_role_maps VALUES ('R',2,1,'jet_fan','rotor','blades','published',1);
    INSERT INTO dg_sources VALUES ('S',7,'旧网关',0,'https://gateway.invalid','secret-id');
  `)
    const points = {
      running: { value: true, quality: 'good' },
      rpm: { value: 55, quality: 'bad' },
      fault: { value: false, quality: 'stale' },
    }
    await pg.database.query('INSERT INTO tunnel_view.ds_sources VALUES ($1,8,$2,1,$3)', [
      'S',
      '旧模拟',
      JSON.stringify({ devices: [{ id: 'F', profileKey: 'jet_fan', points }] }),
    ])
    const storage = await pg.runtimeConfig()
    const role = new URL(JSON.parse(await readFile(storage.storageConfigFile)).databaseUrl).username
    const { sourceStore } = await import('../dist/data-sources/store.js')
    const { simulatorDefinitions } = await import('../dist/device-simulator-definitions.js')
    const { openRevisionTables } = await import('../dist/revision-table.js')
    const { linkageTables } = await import('../dist/device-linkage/store.js')
    for (const [open, missing] of [
      [() => sourceStore(storage), 'src_instances'],
      [() => simulatorDefinitions(storage), 'sim_seed_imports'],
      [() => openRevisionTables(storage, linkageTables), 'dl_bindings.pairing_json'],
    ])
      await assert.rejects(
        open(),
        (e) =>
          e.message.includes(missing) &&
          e.message.includes('scripts/tools/provision-device-tables.mjs') &&
          e.cause?.code === '42501',
      )
    const run = promisify(execFile)
    await pg.database.query('CREATE TABLE tunnel_view.unrelated (id INTEGER)')
    const args = [
      'scripts/tools/provision-device-tables.mjs',
      '--storage-config',
      pg.config.storageConfigFile,
      '--runtime-role',
      role,
    ]
    for (let i = 0; i < 2; i++) {
      const { stdout, stderr } = await run(process.execPath, args)
      assert.doesNotMatch(stdout + stderr, /postgres(?:ql)?:\/\//)
    }
    const rights = (
      await pg.database.query(
        "SELECT has_schema_privilege($1,'tunnel_view','CREATE') AS ddl, has_table_privilege($1,'tunnel_view.unrelated','SELECT') AS unrelated, has_table_privilege($1,'tunnel_view.sim_points','DELETE') AS dml",
        [role],
      )
    ).rows[0]
    assert.deepEqual(rights, { ddl: false, unrelated: false, dml: true })
    await pg.database
      .query(`CREATE FUNCTION public.fail_runtime_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN IF current_user = '${role}' THEN RAISE EXCEPTION 'unexpected runtime DDL'; END IF; END $$;
    CREATE EVENT TRIGGER runtime_guard ON ddl_command_start EXECUTE FUNCTION public.fail_runtime_ddl()`)
    for (let pass = 0; pass < 2; pass++) {
      const f = await fixture(t, { storage })
      const [bound] = await f.api(base + '/bindings')
      assert.equal(bound.revision, 5)
      assert.equal(bound.activeEndpointId, 'E')
      assert.ok(bound.pointBindings.some((p) => p.key === 'rpm' && p.requiredForState))
      assert.equal((await f.api(base + '/role-maps'))[0].revision, 2)
      const fan = (await f.api(sim + '/devices?sourceId=S')).find((row) => row.deviceId === 'F')
      assert.equal(fan.points.rpm.value, 55)
      for (const [k, p] of Object.entries(points)) assert.equal(fan.points[k].quality, p.quality)
      assert.equal((await f.api(gw + '/sources'))[0].revision, 7)
      if (!pass)
        await f.api(sim + '/devices', 'PUT', {
          sourceId: 'S',
          externalDeviceKey: 'new',
          name: 'new',
          expectRevision: 0,
        })
      assert.equal((await f.api(sim + '/devices?sourceId=S')).length, 2)
      await f.ctx.fiber.dispose()
    }
  },
)

test('兼容编辑器回传完整绑定修改角色时保留模板归约及风机反转投影', async t => {
  const f = await fixture(t)
  await f.seed()
  const [saved] = await f.api(base + '/bindings')
  await f.api(base + '/bindings', 'PUT', {
    ...saved, expectRevision: saved.revision, roleOverrides: { rotor: { pivot: [0, 0, 0], axis: [0, 0, 1] } },
  })
  const row = await f.detail()
  assert.equal(row.legacy, true)
  assert.equal(row.plan.frozen, false)
  const sent = await f.api(base + '/commands', 'POST', {
    bindingId: 'B', clientRequestId: 'reverse-projection', fingerprint: row.fingerprint, action: 'reverse', rpm: 36,
  }, 202)
  await until(() => f.api(sent.queryUrl), r => r.status === 'executed')
  const scene = await f.api(base + '/snapshot?view=scene&containerId=c&generation=g1')
  assert.equal(scene.states[0].state, 'running_reverse')
  assert.ok(scene.states[0].visual.radPerSec < 0)
})

test('注册导入在源锁内重读配置，后续源的并发更新、删除不会回退', async (t) => {
  const f = await fixture(t)
  const service = f.ctx.get('tunnelDataSources'),
    seen = new Map()
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const adapter = {
    normalize: () => ({ driverConfig: {}, secretRef: '' }),
    async configure(row, removed) {
      if (row.id === 'A') {
        entered.resolve()
        await resume.promise
      }
      if (removed) seen.delete(row.id)
      else seen.set(row.id, [row.revision, row.enabled])
    },
  }
  const off = service.register('racing', {
    adapter,
    open() {
      throw Error('no physical devices')
    },
  })
  t.after(off)
  const rows = ['A', 'B', 'C'].map((id) => ({ id, revision: 1, enabled: true, name: id }))
  const importing = service.importSources('racing', rows)
  await entered.promise
  try {
    await service.mutateSource('racing', { ...rows[1], enabled: false, expectRevision: 1 })
    await service.mutateSource('racing', { id: 'C', expectRevision: 1 }, true)
  } finally {
    resume.resolve()
  }
  await importing
  assert.deepEqual(seen.get('B'), [2, false])
  assert.equal(seen.has('C'), false)
  assert.deepEqual(
    (await service.listSources('racing')).map((s) => [s.id, s.revision]),
    [
      ['A', 1],
      ['B', 2],
    ],
  )
})

test('按物理设备互斥命令和写点，执行回执或写入完成后释放', async (t) => {
  const f = await fixture(t),
    service = f.ctx.get('tunnelDataSources')
  const emitters = new Map(),
    sends = [],
    writes = []
  const paused = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const off = service.register('bench', {
    adapter: { normalize: () => ({ driverConfig: {}, secretRef: '' }), configure() {} },
    directory: () =>
      ['A', 'B'].map((externalDeviceKey) => ({
        externalDeviceKey,
        name: externalDeviceKey,
        points: [{ pointKey: 'v', type: 'number', name: 'v', unit: '', access: 'rw' }],
      })),
    open(address, emit) {
      const tag = { sessionEpoch: address.sessionEpoch, externalDeviceKey: address.externalDeviceKey }
      emitters.set(address.externalDeviceKey, (id) => emit({ ...tag, type: 'receipt', commandId: id, success: true }))
      emit({ ...tag, type: 'connected' })
      return {
        async send(c) {
          sends.push(c.commandId)
          return { accepted: true }
        },
        async writePoint(k, v) {
          writes.push([address.externalDeviceKey, v])
          if (v === 3) {
            paused.resolve()
            await resume.promise
          }
        },
        close() {},
      }
    },
  })
  t.after(off)
  await service.mutateSource('bench', { id: 'src', name: 'src', enabled: true, expectRevision: 0 })
  const [a, b] = service
    .snapshot()
    .filter((s) => s.driverKind === 'bench')
    .map((s) => ({ ...s, pointKey: 'v' }))
  const command = (addr, id) => service.sendCommand(addr, { ...addr, commandId: id, action: 'go' })
  await command(a, 'cmd')
  await assert.rejects(service.writePoint(a, 1), { status: 409 })
  await service.writePoint(b, 2)
  emitters.get('A')('unrelated')
  await assert.rejects(command(a, 'again'), { status: 409 })
  emitters.get('A')('cmd')
  const writing = service.writePoint(a, 3)
  await paused.promise
  try {
    await assert.rejects(command(a, 'blocked'), { status: 409 })
    await assert.rejects(service.writePoint(a, 4), { status: 409 })
    await command(b, 'other')
  } finally {
    resume.resolve()
  }
  await writing
  await command(a, 'after')
  assert.deepEqual(writes, [
    ['B', 2],
    ['A', 3],
  ])
  assert.deepEqual(sends, ['cmd', 'other', 'after'])
})

test('显式角色没有已确认模块时冻结，名称命中网格也不投影', () => {
  const housing = { meshPath: 'HousingMesh', gltfNodeIndex: 4, gltfMeshIndex: 0, primitiveIndex: 1 }
  const published = { ...model.published, primitives: [...model.published.primitives, housing] }
  const empty = resolvePlan('', { ...model, published, modules: [] }, [], {}, ['housing'])
  assert.equal(empty.frozen, true)
  assert.match(empty.diagnostics.housing, /确认/)
  assert.deepEqual(empty.roles.housing, [])
  const mixed = resolvePlan('', { ...model, published }, [mapping], {}, ['rotor', 'housing'])
  assert.equal(mixed.diagnostics.rotor, undefined)
  assert.deepEqual(mixed.roles.rotor, ['Fan/Rotor'])
  assert.deepEqual(mixed.roles.housing, [])
})

test('删除模拟源持久清理定义和种子标记，所有按源接口与重启均无法复活', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-remove-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'devices.sqlite') }
  const f = await fixture(t, { storage })
  await f.api(sim + '/sources', 'PUT', f.source)
  await f.api(sim + '/point-definitions', 'PUT', {
    sourceId: 'S',
    deviceId: 'F',
    pointKey: 'x',
    type: 'number',
    access: 'rw',
    initialValue: 1,
    expectRevision: 0,
  })
  await f.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 1 })
  for (const [path, method] of [
    ['devices', 'GET'],
    ['devices', 'PUT'],
    ['point-definitions', 'GET'],
    ['points', 'POST'],
    ['scenarios', 'POST'],
    ['command-log', 'GET'],
    ['command-log', 'POST'],
    ['stream', 'GET'],
  ])
    await f.api(sim + '/' + path + '?sourceId=S', method, method === 'GET' ? undefined : { sourceId: 'S' }, 404)
  await f.api(sim + '/sources', 'PUT', { ...f.source, expectRevision: 1 }, 404)
  assert.deepEqual(await f.api('/twin/api/data-sources/devices?driverKind=simulator&sourceId=S'), [])
  const db = new DatabaseSync(storage.stateFile)
  try {
    for (const table of ['sim_devices', 'sim_points', 'sim_seed_imports'])
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0)
  } finally {
    db.close()
  }
  await f.ctx.fiber.dispose()
  const next = await fixture(t, { storage })
  assert.deepEqual(await next.api(sim + '/sources'), [])
  await next.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
  await next.sourceCore.dispose()
  await next.api(sim + '/devices', 'PUT', { sourceId: 'S', deviceId: 'F', expectRevision: 0 }, 404)
})

test('浏览器原始点位同 epoch 断线、全量快照与归零序号立即收敛', async () => {
  const { mergeRaw, rawSnapshot } = await import('../frontend/src/shared/physical/raw-state.ts')
  const source = { driverKind: 'gateway', sourceId: 'g' }
  const tag = { externalDeviceKey: 'a', sessionEpoch: 'epoch' }
  const sample = (seq, value, online = true) => ({
    ...tag,
    type: 'points',
    online,
    seq,
    ts: 50,
    points: { v: { value, quality: 'good', ts: 50 } },
  })
  const initial = mergeRaw({}, source, sample(10, 8))
  for (const offline of [{ ...tag, type: 'disconnected' }, sample(-1, 8, false), sample(11, 8, false)]) {
    const down = mergeRaw(initial, source, offline)
    assert.equal(down.a.seq, -1)
    const up = mergeRaw(down, source, { ...tag, type: 'connected' })
    const recovered = mergeRaw(up, source, sample(0, 27))
    assert.equal(recovered.a.points.v.value, 27)
    assert.equal(mergeRaw(recovered, source, sample(0, 12)), recovered)
  }
  assert.equal(mergeRaw(rawSnapshot([initial.a]), source, sample(0, 42)).a.points.v.value, 42)
})

test('联动已受理命令与统一写点共享物理设备锁，同源其他设备可继续写入', async (t) => {
  const f = await fixture(t)
  await f.seed()
  await f.api(sim + '/sources', 'PUT', {
    ...f.source,
    expectRevision: 1,
    scenario: { ...f.source.scenario, receipt: 'drop' },
  })
  await f.api(sim + '/devices', 'PUT', { sourceId: 'S', deviceId: 'peer', name: 'peer', expectRevision: 0 })
  const address = (id) => ({ driverKind: 'simulator', sourceId: 'S', externalDeviceKey: id, pointKey: 'value' })
  for (const id of ['F', 'peer'])
    await f.api(sim + '/point-definitions', 'PUT', {
      ...address(id),
      type: 'number',
      initialValue: 1,
      access: 'rw',
      expectRevision: 0,
    })
  const service = f.ctx.get('tunnelDataSources')
  const command = await f.api(
    base + '/commands',
    'POST',
    { bindingId: 'B', clientRequestId: 'mutex', fingerprint: (await f.detail()).fingerprint, action: 'stop' },
    202,
  )
  await until(
    () => f.api(command.queryUrl),
    (r) => r.status === 'awaiting-execution',
  )
  await assert.rejects(service.writePoint(address('F'), 3), { status: 409 })
  await service.writePoint(address('peer'), 4)
  await f.api(sim + '/command-log', 'POST', { ...address('F'), commandId: command.commandId, success: true })
  await until(
    () => f.api(command.queryUrl),
    (r) => r.status === 'executed',
  )
  await service.writePoint(address('F'), 3)
})

test('同一网关 Fiber 切换同修订台账后，采集和命令采用新地址与凭据', async (t) => {
  const f = await fixture(t, { simulatorOnly: true })
  const dir = await mkdtemp(join(tmpdir(), 'ledger-switch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { sourceStore } = await import('../dist/data-sources/store.js')
  const calls = []
  await f.install(gateway, {
    resolveSecret: (ref) => ref,
    async fetch(url, options) {
      const { origin, pathname, searchParams } = new URL(url)
      calls.push([origin, pathname, options.headers.Authorization])
      if (pathname === '/commands') {
        return Response.json(
          { gatewayAcceptance: true, commandId: JSON.parse(options.body).commandId },
          { status: 202 },
        )
      }
      assert.equal(pathname, '/events')
      const frame = {
        ...Object.fromEntries(searchParams),
        type: 'points',
        online: true,
        seq: 0,
        ts: 1,
        points: { origin: { value: origin, ts: 1, quality: 'good' } },
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
            options.signal.addEventListener('abort', () => controller.close(), { once: true })
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  for (const instance of ['a', 'b']) {
    const stateFile = join(dir, instance + '.sqlite')
    const store = await sourceStore({ stateFile })
    const origin = 'https://' + instance + '.invalid'
    const driverConfig = { baseUrl: origin, devices: [{ externalDeviceKey: 'D', name: 'D', points: [] }] }
    try {
      await store.save(
        'gateway',
        { id: 'S', name: 'S', enabled: true, expectRevision: 0 },
        { normalize: () => ({ driverConfig, secretRef: instance }) },
      )
    } finally {
      await store.close()
    }
    const ledger = await f.install(dataSources, { stateFile })
    const service = f.ctx.get('tunnelDataSources')
    const [row] = await service.listSources('gateway')
    assert.equal(row.revision, 1)
    const address = await until(
      () => service.snapshot()[0],
      (s) => s?.points.origin?.value === origin,
    )
    const ack = await service.sendCommand(address, {
      ...address,
      commandId: 'cmd-' + instance,
      action: 'forward',
    })
    assert.equal(ack.accepted, true)
    await ledger.dispose()
  }
  assert.deepEqual(
    calls,
    ['a', 'b'].flatMap((i) =>
      ['/events', '/commands'].map((path) => ['https://' + i + '.invalid', path, 'Bearer ' + i]),
    ),
  )
})

test('独立模拟台冷启动恢复持久源与空源，删除的源独立和联合启动均不可访问', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-local-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'state.sqlite') }
  const initial = await fixture(t, { storage })
  await initial.api(sim + '/sources', 'PUT', initial.source)
  await initial.api(sim + '/sources', 'PUT', { ...initial.source, id: 'empty', scenario: {} })
  await initial.api(sim + '/sources', 'PUT', { ...initial.source, id: 'disabled', enabled: false })
  await initial.api(sim + '/sources', 'PUT', { ...initial.source, id: 'gone' })
  await initial.api(sim + '/sources', 'DELETE', { id: 'gone', expectRevision: 1 })
  await initial.ctx.fiber.dispose()
  for (const simulatorOnly of [true, false]) {
    const next = await fixture(t, { storage, simulatorOnly })
    const rows = await next.api(sim + '/sources')
    assert.deepEqual(rows.map((s) => s.id).sort(), ['S', 'disabled', 'empty'])
    assert.equal(rows.find((row) => row.id === 'disabled').enabled, false)
    await next.api(sim + '/devices?sourceId=disabled', 'GET', undefined, 404)
    const s = rows.find((row) => row.id === 'S')
    assert.equal(s.name, initial.source.name)
    assert.equal(s.revision, 1)
    assert.equal(s.scenario.delayMs, initial.source.scenario.delayMs)
    if (simulatorOnly) assert.equal(s.managed, false)
    await next.api(sim + '/points', 'POST', { sourceId: 'S', deviceId: 'F', pointKey: 'rpm', value: 88 })
    const [d] = await next.api(sim + '/devices?sourceId=S')
    assert.equal(d.points.rpm.value, 88)
    assert.deepEqual(await next.api(sim + '/devices?sourceId=empty'), [])
    await next.api(sim + '/devices?sourceId=gone', 'GET', undefined, 404)
    await next.api(
      sim + '/points',
      'POST',
      { sourceId: 'gone', deviceId: 'F', pointKey: 'rpm', value: 88 },
      404,
    )
    await next.ctx.fiber.dispose()
  }
})

test('公开命令自派发起限时十秒，迟到受理不会释放新命令锁', async (t) => {
  const f = await fixture(t)
  const service = f.ctx.get('tunnelDataSources')
  const gates = []
  const off = service.register('hung', {
    adapter: { normalize: () => ({ driverConfig: {}, secretRef: '' }), configure() {} },
    directory: () => [{ externalDeviceKey: 'd', name: 'd', points: [] }],
    open() {
      return {
        close() {},
        send() {
          const gate = Promise.withResolvers()
          gates.push(gate)
          return gate.promise
        },
      }
    },
  })
  t.after(off)
  const source = { id: 's', name: 's', enabled: true, expectRevision: 0 }
  await service.mutateSource('hung', source)
  const [address] = service.snapshot()
  const send = (commandId) => service.sendCommand(address, { ...address, commandId, action: 'go' })
  const disable = () => service.mutateSource('hung', { ...source, enabled: false, expectRevision: 1 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const expired = assert.rejects(send('expired'), { status: 504 })
  await assert.rejects(disable(), { status: 409 })
  t.mock.timers.tick(10001)
  await expired
  await assert.rejects(send('expired'), { status: 409, message: /commandId/ })
  const newer = send('newer')
  gates[0].resolve({ accepted: false })
  await Promise.resolve()
  await assert.rejects(disable(), { status: 409 })
  t.mock.timers.tick(9000)
  gates[1].resolve({ accepted: true })
  assert.deepEqual(await newer, { accepted: true })
  await assert.rejects(disable(), { status: 409 })
  t.mock.timers.tick(1001)
  const finalTimeout = assert.rejects(send('final'), { status: 504 })
  t.mock.timers.tick(10001)
  await finalTimeout
  const saved = await disable()
  assert.equal(saved.enabled, false)
})

test('预配工具拒绝命令行连接串且错误不回显参数', async () => {
  const fixtureUrl = 'postgresql://example:private-argv-value@example.invalid/example'
  for (const args of [['--connection-string', fixtureUrl], ['--connection-string=' + fixtureUrl]]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, ['scripts/tools/provision-device-tables.mjs', ...args]),
      (error) => {
        const output = error.stdout + error.stderr
        assert.match(output, /--storage-config/)
        assert.doesNotMatch(output, /private-argv-value|postgresql:\/\//)
        return error.code === 1
      },
    )
  }
})

test('schema 所有者无数据库 CREATE 仍可预配及修复两个缺失部分唯一索引', { skip: !databaseUrl }, async (t) => {
  const pg = await postgresFixture(t)
  const owner = pg.name + '_owner'
  const password = randomBytes(16).toString('hex')
  await pg.admin.query('CREATE ROLE ' + owner + " LOGIN PASSWORD '" + password + "'")
  try {
    await pg.database.query('CREATE SCHEMA tunnel_view AUTHORIZATION ' + owner)
    const storage = await pg.runtimeConfig()
    const runtime = new URL(JSON.parse(await readFile(storage.storageConfigFile)).databaseUrl).username
    const url = new URL(JSON.parse(await readFile(pg.config.storageConfigFile)).databaseUrl)
    url.username = owner
    url.password = password
    const env = { ...process.env, PG_CONNECTION_STRING: url.href }
    delete env.DATABASE_URL
    delete env.DSH_TUNNEL_STORAGE_CONFIG
    const provision = () =>
      promisify(execFile)(
        process.execPath,
        ['scripts/tools/provision-device-tables.mjs', '--runtime-role', runtime],
        { env },
      )
    const sql = (query, params) => pg.database.query(query, params)
    assert.equal(
      (await sql("SELECT has_database_privilege($1,current_database(),'CREATE') AS allowed", [owner])).rows[0]
        .allowed,
      false,
    )
    await provision()
    const indexes = ['dl_binding_business', 'dl_binding_device']
    assert.equal(
      (await sql("SELECT has_table_privilege($1,'tunnel_view.dl_bindings','INSERT') AS granted", [runtime]))
        .rows[0].granted,
      true,
    )
    await sql('DROP INDEX tunnel_view.dl_binding_business, tunnel_view.dl_binding_device')
    const { openRevisionTables } = await import('../dist/revision-table.js')
    const { linkageTables } = await import('../dist/device-linkage/store.js')
    await assert.rejects(
      openRevisionTables(storage, linkageTables),
      (error) =>
        indexes.every((i) => error.message.includes(i)) &&
        error.message.includes('provision-device-tables.mjs') &&
        error.cause?.code === '42501',
    )
    await provision()
    const result = await sql(
      "SELECT indexname FROM pg_indexes WHERE schemaname='tunnel_view' AND indexname=ANY($1) ORDER BY indexname",
      [indexes],
    )
    assert.deepEqual(
      result.rows.map((i) => i.indexname),
      indexes,
    )
    const db = await openRevisionTables(storage, linkageTables)
    try {
      for (const suffix of ['1', '2']) {
        await db.mutate('devices', { ...device, id: 'D' + suffix })
        await db.mutate('endpoints', {
          ...endpoint,
          id: 'E' + suffix,
          deviceId: 'D' + suffix,
          externalDeviceKey: 'F' + suffix,
        })
      }
      const insert = (id, businessId, n, enabled) =>
        sql(
          "INSERT INTO tunnel_view.dl_bindings(id,revision,business_id,expected_placement_id,expected_type_key,device_id,active_endpoint_id,role_overrides_json,enabled) VALUES ($1,1,$2,7,'meta-model:1',$3,$4,'{}',$5)",
          [id, businessId, 'D' + n, 'E' + n, enabled],
        )
      await insert('B1', 'I', '1', 1)
      await assert.rejects(insert('B2', 'I', '2', 1), { code: '23505', constraint: indexes[0] })
      await assert.rejects(insert('B3', 'J', '1', 1), { code: '23505', constraint: indexes[1] })
      await insert('B4', 'I', '1', 0)
    } finally {
      await db.close()
    }
  } finally {
    await pg.database.query('REASSIGN OWNED BY ' + owner + ' TO CURRENT_USER')
    await pg.database.query('DROP OWNED BY ' + owner)
    await pg.admin.query('DROP ROLE ' + owner)
  }
})

test('模拟源外部停用及恢复保持编辑中延迟，策略同时被修改时继续保留冲突', async () => {
  const { reconcilePolicy } = await import('../frontend/src/admin/domains/device-simulator/policy-draft.ts')
  const base = { receipt: 'success', delayMs: 50, acceptanceDelayMs: 0 }
  const draft = { ...base, delayMs: 333 }
  const paused = reconcilePolicy(
    { revision: 1, base, draft },
    { revision: 2, enabled: false, scenario: base },
  )
  assert.equal(paused.revision, 1)
  assert.equal(paused.draft, draft)
  const resumed = reconcilePolicy(paused, { revision: 3, enabled: true, scenario: base })
  assert.equal(resumed.revision, 3)
  assert.equal(resumed.draft, draft)
  assert.equal(reconcilePolicy(paused, {
    revision: 3, enabled: true, scenario: { ...base, gatewayAcceptance: false },
  }).revision, 1)
  const conflict = reconcilePolicy(paused, { revision: 4, enabled: true, scenario: { ...base, delayMs: 99 } })
  assert.equal(conflict.revision, 1)
  assert.equal(conflict.draft, draft)
})

test('删除事务中断：旧墓碑优先于存留种子和旧台账，独立模拟台重试清理', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-tombstone-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'shared.sqlite') }
  const f = await fixture(t, { storage })
  await f.api(sim + '/sources', 'PUT', f.source)
  const db = new DatabaseSync(storage.stateFile)
  try {
    db.exec(
      "CREATE TRIGGER fail_purge BEFORE DELETE ON sim_devices BEGIN SELECT RAISE(ABORT, 'purge interrupted'); END",
    )
    // A same-database delete is atomic, including the physical definitions.
    await f.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 1 }, 500)
    assert.equal((await f.api(sim + '/devices?sourceId=S')).length, 1)
    assert.deepEqual(
      { ...db.prepare("SELECT removed,revision FROM src_instances WHERE source_id='S'").get() },
      { removed: 0, revision: 1 },
    )
    await f.ctx.fiber.dispose()
    // An old deployment could already have committed the ledger tombstone but left local rows.
    db.exec("UPDATE src_instances SET removed=1,revision=2 WHERE source_id='S'")
    db.exec("UPDATE sim_seed_imports SET source_json='null'")
    db.prepare('INSERT INTO ds_sources (id,name,enabled,revision,scenario_json) VALUES (?,?,1,1,?)').run(
      'S',
      '已被墓碑取代的旧源',
      'obsolete scenario',
    )
    for (const blocked of [true, false]) {
      if (!blocked) db.exec('DROP TRIGGER fail_purge')
      const simOnly = await fixture(t, { storage, simulatorOnly: true })
      assert.deepEqual(await simOnly.api(sim + '/sources'), [])
      for (const path of ['devices', 'point-definitions', 'command-log', 'stream'])
        await simOnly.api(sim + '/' + path + '?sourceId=S', 'GET', undefined, 404)
      await simOnly.api(
        sim + '/points',
        'POST',
        { sourceId: 'S', deviceId: 'F', pointKey: 'rpm', value: 7 },
        404,
      )
      await simOnly.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 2 }, 404)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sim_devices').get().n, blocked ? 1 : 0)
      const pointCount = db.prepare('SELECT COUNT(*) AS n FROM sim_points').get().n
      assert.equal(pointCount > 0, blocked)
      await simOnly.ctx.fiber.dispose()
    }
    const combined = await fixture(t, { storage })
    assert.deepEqual(await combined.api(sim + '/sources'), [])
    await combined.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
    await combined.ctx.fiber.dispose()
  } finally {
    db.close()
  }
})

test('旧版无 source_json 的种子从同一 SQLite 数据库的统一台账恢复真实停用态', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-disabled-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'device-simulator.sqlite') }
  const f = await fixture(t, { storage, simulatorOnly: true })
  const ledger = await f.install(dataSources, storage)
  await f.api(sim + '/sources', 'PUT', f.source)
  await ledger.dispose()
  await f.ctx.fiber.dispose()
  const local = new DatabaseSync(storage.stateFile)
  try {
    local.exec('ALTER TABLE sim_seed_imports DROP COLUMN source_json')
  } finally {
    local.close()
  }
  const author = new DatabaseSync(storage.stateFile)
  try {
    author.exec("UPDATE src_instances SET enabled=0,revision=2 WHERE source_id='S'")
  } finally {
    author.close()
  }
  const solo = await fixture(t, { storage, simulatorOnly: true })
  const [row] = await solo.api(sim + '/sources')
  assert.equal(row.enabled, false)
  assert.equal(row.revision, 2)
  assert.equal(row.name, f.source.name)
  await solo.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
  await solo.api(sim + '/points', 'POST', { sourceId: 'S', deviceId: 'F', pointKey: 'rpm', value: 9 }, 404)
})

test('仅有 ADR 0005 ds_sources 的库独立冷启恢复旧种子及停用源，两次冷启零重复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-legacy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'legacy.sqlite') }
  const db = new DatabaseSync(storage.stateFile)
  try {
    db.exec(
      'CREATE TABLE ds_sources (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, scenario_json TEXT NOT NULL)',
    )
    const insert = db.prepare('INSERT INTO ds_sources VALUES (?,4,?,?,?)')
    const seeds = JSON.stringify({
      devices: [{ id: 'fan', profileKey: 'jet_fan', points: { rpm: { value: 55, quality: 'bad' } } }],
    })
    insert.run('active', '老风机', 1, seeds)
    insert.run('off', '停用', 0, seeds)
    for (let pass = 0; pass < 2; pass++) {
      const f = await fixture(t, { storage, simulatorOnly: true })
      const rows = await f.api(sim + '/sources')
      assert.deepEqual(rows.map((s) => [s.id, s.enabled, s.revision]).sort(), [
        ['active', true, 4],
        ['off', false, 4],
      ])
      const [device] = await f.api(sim + '/devices?sourceId=active')
      assert.equal(device.points.rpm.value, 55)
      assert.equal(device.points.rpm.quality, 'bad')
      await f.api(sim + '/devices?sourceId=off', 'GET', undefined, 404)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sim_devices').get().n, 2)
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='src_instances'").get().n,
        0,
      )
      await f.ctx.fiber.dispose()
      if (!pass) {
        db.exec('ALTER TABLE ds_sources ADD COLUMN removed INTEGER NOT NULL DEFAULT 0')
        db.prepare('INSERT INTO ds_sources VALUES (?,1,?,1,?,1)').run('deleted', '历史删除', seeds)
      }
    }
  } finally {
    db.close()
  }
})

test('过期物理派发的迟到回执不能释放新命令锁或进入公共订阅', async (t) => {
  const f = await fixture(t)
  const service = f.ctx.get('tunnelDataSources')
  let receipt
  const sent = []
  const off = service.register('epoch', {
    adapter: { normalize: () => ({ driverConfig: {}, secretRef: '' }), configure() {} },
    directory: () => [{ externalDeviceKey: 'd', name: 'd', points: [] }],
    open(address, emit) {
      receipt = (commandId) => emit({ ...address, type: 'receipt', commandId, success: true })
      return {
        close() {},
        send(c) {
          sent.push(c.commandId)
          return c.commandId === 'C' ? new Promise(() => {}) : Promise.resolve({ accepted: true })
        },
      }
    },
  })
  t.after(off)
  const source = { id: 's', name: 's', enabled: true, expectRevision: 0 }
  await service.mutateSource('epoch', source)
  const [a] = service.snapshot()
  const send = (commandId) => service.sendCommand(a, { ...a, commandId, action: 'go' })
  const observations = []
  t.after(
    service.subscribe((e) => {
      if (e.message?.type === 'receipt') observations.push(e.message.commandId)
    }),
  )
  const disable = () => service.mutateSource('epoch', { ...source, enabled: false, expectRevision: 1 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const expired = assert.rejects(send('C'), { status: 504 })
  t.mock.timers.tick(10001)
  await expired
  await assert.rejects(send('C'), { status: 409, message: /commandId/ })
  assert.deepEqual(await send('D'), { accepted: true })
  receipt('C')
  assert.deepEqual(observations, [])
  assert.deepEqual(sent, ['C', 'D'])
  await assert.rejects(disable(), { status: 409 })
  receipt('D')
  assert.deepEqual(observations, ['D'])
  assert.equal((await disable()).enabled, false)
})

test('PG 预配及运行期拒绝同名异表、非唯一、异列或异谓词索引', { skip: !databaseUrl }, async (t) => {
  const pg = await postgresFixture(t)
  const provision = () =>
    promisify(execFile)(process.execPath, [
      'scripts/tools/provision-device-tables.mjs',
      '--storage-config',
      pg.config.storageConfigFile,
    ])
  await provision()
  const storage = await pg.runtimeConfig()
  const { openRevisionTables } = await import('../dist/revision-table.js')
  const { linkageTables } = await import('../dist/device-linkage/store.js')
  await pg.database.query('CREATE TABLE tunnel_view.old_links (business_id TEXT, enabled INTEGER)')
  for (const [ddl, owner, reason] of [
    [
      'INDEX dl_binding_business ON tunnel_view.dl_bindings(business_id) WHERE enabled=1',
      'dl_bindings',
      '唯一',
    ],
    [
      'UNIQUE INDEX dl_binding_business ON tunnel_view.old_links(business_id) WHERE enabled=1',
      'old_links',
      '归属其他表',
    ],
    [
      'UNIQUE INDEX dl_binding_business ON tunnel_view.dl_bindings(device_id) WHERE enabled=1',
      'dl_bindings',
      'business_id',
    ],
    [
      'UNIQUE INDEX dl_binding_business ON tunnel_view.dl_bindings(business_id) WHERE enabled=0',
      'dl_bindings',
      'WHERE enabled = 1',
    ],
    ['UNIQUE INDEX dl_binding_business ON tunnel_view.dl_bindings(business_id)', 'dl_bindings', '部分索引'],
  ]) {
    await pg.database.query('DROP INDEX tunnel_view.dl_binding_business')
    await pg.database.query('CREATE ' + ddl)
    const diagnostic = (text) =>
      text.includes('dl_binding_business') && text.includes('tunnel_view.' + owner) && text.includes(reason)
    await assert.rejects(
      provision(),
      (e) => e.code === 1 && diagnostic(e.stderr) && !e.stderr.includes('postgresql://'),
    )
    await assert.rejects(openRevisionTables(storage, linkageTables), (e) => diagnostic(e.message))
  }
  await pg.database.query('DROP INDEX tunnel_view.dl_binding_business')
  await provision()
  const db = await openRevisionTables(storage, linkageTables)
  await db.close()
})

test('策略草稿错过停用快照时直接变基到 r3，真实冲突按最新 CAS 覆盖', async (t) => {
  const f = await fixture(t)
  const { reconcilePolicy, policySaveRevision } =
    await import('../frontend/src/admin/domains/device-simulator/policy-draft.ts')
  const put = (source, patch, expectRevision = source.revision) =>
    f.api(sim + '/sources', 'PUT', {
      id: source.id,
      name: source.name,
      enabled: source.enabled,
      scenario: source.scenario,
      ...patch,
      expectRevision,
    })
  const first = await f.api(sim + '/sources', 'PUT', f.source)
  const draft = { ...first.scenario, delayMs: 123 }
  const edit = { revision: 1, base: first.scenario, draft }
  const paused = await put(first, { enabled: false })
  const latest = await put(paused, { enabled: true })
  const rebased = reconcilePolicy(edit, latest)
  assert.equal(rebased.draft, draft)
  assert.equal(policySaveRevision(rebased, latest), 3)
  const saved = await put(latest, { scenario: draft }, policySaveRevision(rebased, latest))
  assert.equal(saved.scenario.delayMs, 123)
  const remote = await put(saved, { scenario: { ...saved.scenario, delayMs: 19 } })
  const conflicting = reconcilePolicy(edit, remote)
  assert.equal(conflicting.draft, draft)
  assert.equal(policySaveRevision(conflicting, remote), null)
  assert.equal(policySaveRevision(null, remote), remote.revision)
  const overwritten = await put(remote, { scenario: draft }, policySaveRevision(conflicting, remote, true))
  assert.equal(overwritten.scenario.delayMs, 123)
})

test('模拟台仅读自身数据库，邻库墓碑无法清除自定义台账的手工设备', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-decoy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = {
    storage: { stateFile: join(dir, 'console.sqlite') },
    ledgerFile: join(dir, 'configured.sqlite'),
  }
  const first = await fixture(t, options)
  await first.api(sim + '/sources', 'PUT', { ...first.source, scenario: {} })
  await first.api(sim + '/devices', 'PUT', {
    sourceId: 'S',
    deviceId: 'manual',
    name: '手工设备',
    expectRevision: 0,
  })
  await first.ctx.fiber.dispose()
  const decoy = new DatabaseSync(join(dir, 'data-sources.sqlite'))
  try {
    decoy.exec(
      'CREATE TABLE src_instances(driver_kind, source_id, name, enabled, removed, revision, driver_config)',
    )
    decoy.exec("INSERT INTO src_instances VALUES ('simulator','S','废弃台账',0,1,9,'{}')")
  } finally {
    decoy.close()
  }
  const f = await fixture(t, options)
  assert.equal((await f.api(sim + '/sources'))[0].enabled, true)
  const devices = await f.api(sim + '/devices?sourceId=S')
  assert.deepEqual(
    devices.map((row) => row.name),
    ['手工设备'],
  )
  const db = new DatabaseSync(options.storage.stateFile)
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sim_devices WHERE source_id='S'").get().n, 1)
  } finally {
    db.close()
  }
})

test('分库删除先通过本地标记与清理，共享台账提交失败按原修订恢复手工点位', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-compensate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'console.sqlite') }
  const ledgerFile = join(dir, 'configured.sqlite')
  const f = await fixture(t, { storage, ledgerFile })
  await f.api(sim + '/sources', 'PUT', { ...f.source, scenario: {} })
  const dev = { sourceId: 'S', deviceId: 'manual', name: '手工', expectRevision: 0 }
  await f.api(sim + '/devices', 'PUT', dev)
  await f.api(sim + '/devices', 'PUT', { ...dev, name: '修订二', expectRevision: 1 })
  const point = { ...dev, pointKey: 'temp', type: 'number', access: 'rw', initialValue: 31 }
  await f.api(sim + '/point-definitions', 'PUT', point)
  await f.api(sim + '/point-definitions', 'PUT', { ...point, initialValue: 32, expectRevision: 1 })
  const local = new DatabaseSync(storage.stateFile),
    ledger = new DatabaseSync(ledgerFile)
  const rows = () =>
    ['sim_seed_imports', 'sim_devices', 'sim_points'].map((t) =>
      local.prepare('SELECT * FROM ' + t + ' ORDER BY id').all(),
    )
  const state = () => ({
    ...ledger.prepare("SELECT removed,revision FROM src_instances WHERE source_id='S'").get(),
  })
  const before = rows()
  try {
    for (const [db, operation] of [
      [local, 'INSERT ON sim_seed_imports'],
      [local, 'UPDATE OF source_json ON sim_seed_imports'],
      [local, 'DELETE ON sim_seed_imports'],
      [local, 'DELETE ON sim_devices'],
      [ledger, 'UPDATE OF removed ON src_instances'],
    ]) {
      db.exec('CREATE TRIGGER injected BEFORE ' + operation + " BEGIN SELECT RAISE(ABORT,'failure'); END")
      await f.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 1 }, 500)
      assert.deepEqual(state(), { removed: 0, revision: 1 })
      assert.deepEqual(rows(), before)
      assert.equal((await f.api(sim + '/devices?sourceId=S'))[0].name, '修订二')
      db.exec('DROP TRIGGER injected')
    }
    await f.ctx.fiber.dispose()
    const solo = await fixture(t, { storage, simulatorOnly: true })
    assert.equal((await solo.api(sim + '/devices?sourceId=S'))[0].points.temp.value, 32)
    await solo.ctx.fiber.dispose()
    // Stop between the durable local preparation and the ledger decision.
    const defs = await simulatorDefinitions(storage)
    try {
      await defs.prepareRemoval('S', 1, false)
    } finally {
      await defs.close()
    }
    const interrupted = await fixture(t, { storage, simulatorOnly: true })
    await interrupted.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
    assert.equal(rows()[0].length, 1)
    assert.deepEqual(state(), { removed: 0, revision: 1 })
    await interrupted.ctx.fiber.dispose()
    const retry = await fixture(t, { storage, ledgerFile })
    assert.deepEqual(rows(), before)
    assert.equal((await retry.api(sim + '/devices?sourceId=S'))[0].points.temp.value, 32)
    await retry.api(sim + '/sources', 'DELETE', { id: 'S', expectRevision: 1 })
    assert.deepEqual(state(), { removed: 1, revision: 2 })
    assert.deepEqual(rows(), [[], [], []])
    await retry.ctx.fiber.dispose()
    const restarted = await fixture(t, { storage, simulatorOnly: true })
    assert.deepEqual(await restarted.api(sim + '/sources'), [])
    await restarted.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
  } finally {
    local.close()
    ledger.close()
  }
})

test('分库独立冷启保留停用 r2 快照，旧 ds_sources 的启用 r1 无法降级本地修订', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-priority-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'console.sqlite') },
    ledgerFile = join(dir, 'configured.sqlite')
  const local = new DatabaseSync(storage.stateFile)
  try {
    local.exec(
      'CREATE TABLE ds_sources (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL,scenario_json TEXT NOT NULL)',
    )
    local.exec("INSERT INTO ds_sources VALUES ('S',1,'旧源',1,'{}')")
    const solo = await fixture(t, { storage, simulatorOnly: true })
    assert.equal((await solo.api(sim + '/sources'))[0].revision, 1)
    await solo.ctx.fiber.dispose()
    const f = await fixture(t, { storage, ledgerFile })
    await f.api(sim + '/sources', 'PUT', { ...f.source, enabled: false, expectRevision: 1 })
    await f.ctx.fiber.dispose()
    const marker = () =>
      local.prepare("SELECT source_json,revision FROM sim_seed_imports WHERE source_id='S'").get()
    const saved = marker()
    assert.equal(JSON.parse(saved.source_json).enabled, false)
    for (let boot = 0; boot < 2; boot++) {
      const next = await fixture(t, { storage, simulatorOnly: true })
      const [row] = await next.api(sim + '/sources')
      assert.equal(row.enabled, false)
      assert.equal(row.revision, 2)
      await next.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
      assert.deepEqual(marker(), saved)
      await next.ctx.fiber.dispose()
    }
  } finally {
    local.close()
  }
})

test('派发表拒绝零残留、全局 FIFO 容量、保护期定时清理及同 ID 淘汰后回执隔离', async (t) => {
  const f = await fixture(t)
  const service = f.ctx.get('tunnelDataSources')
  const registry = f.ctx.get('tunnelPluginDetails')
  const counts = async () => (await registry.get('data-sources').runtimeConfig()).values
  let accept = false,
    receipt,
    wireId
  const off = service.register('bounded', {
    adapter: { normalize: () => ({ driverConfig: {}, secretRef: '' }), configure() {} },
    directory: () => [{ externalDeviceKey: 'd', name: 'd', points: [] }],
    open(address, emit) {
      receipt = (commandId) => emit({ ...address, type: 'receipt', commandId, success: true })
      return {
        close() {},
        async send(c) {
          wireId = c.commandId
          return { accepted: accept }
        },
      }
    },
  })
  t.after(off)
  await service.mutateSource('bounded', { id: 's', name: 's', enabled: true, expectRevision: 0 })
  const [a] = service.snapshot()
  const send = (id) => service.sendCommand(a, { ...a, commandId: id, action: 'go' })
  const events = []
  t.after(
    service.subscribe((e) => {
      if (e.message?.type === 'receipt') events.push(e.message.commandId)
    }),
  )
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (let i = 0; i < 4096; i++) assert.equal((await send('reject-' + i)).accepted, false)
  assert.equal((await counts()).terminalDispatches, 0)
  assert.equal((await counts()).pendingDispatches, 0)
  accept = true
  await send('uncertain')
  const oldWire = wireId
  t.mock.timers.tick(10001)
  await assert.rejects(send('uncertain'), { status: 409 })
  for (let i = 0; i < 1024; i++) {
    await send('done-' + i)
    receipt(wireId)
  }
  assert.equal((await counts()).terminalDispatches, 512)
  await assert.rejects(send('uncertain'), { status: 409 })
  await send('done-0') // FIFO evicts finished commands before an unexpired timeout.
  receipt('done-0')
  assert.equal((await counts()).pendingDispatches, 1)
  receipt(wireId)
  t.mock.timers.tick(86400000)
  assert.equal((await counts()).terminalDispatches, 0)
  await send('uncertain')
  assert.notEqual(wireId, oldWire)
  const n = events.length
  receipt(oldWire)
  assert.equal(events.length, n)
  assert.equal((await counts()).pendingDispatches, 1)
  receipt(wireId)
  assert.equal(events.at(-1), 'uncertain')
  t.mock.timers.tick(86400000)
  assert.equal((await counts()).terminalDispatches, 0)
})

test('旧种子空标记允许独立模拟台从 ds_sources 恢复停用 r7', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-null-marker-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = { stateFile: join(dir, 'legacy.sqlite') }
  const db = new DatabaseSync(storage.stateFile)
  try {
    db.exec('CREATE TABLE ds_sources (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, scenario_json TEXT NOT NULL)')
    db.prepare('INSERT INTO ds_sources VALUES (?,1,?,1,?)').run('S', '旧源', JSON.stringify({ devices: [{ id: 'F', profileKey: 'jet_fan' }] }))
    const first = await fixture(t, { storage, simulatorOnly: true })
    assert.equal((await first.api(sim + '/devices?sourceId=S')).length, 1)
    await first.ctx.fiber.dispose()
    db.exec('ALTER TABLE sim_seed_imports DROP COLUMN source_json')
    db.exec("UPDATE ds_sources SET enabled=0,revision=7 WHERE id='S'")
    const solo = await fixture(t, { storage, simulatorOnly: true })
    const [source] = await solo.api(sim + '/sources')
    assert.deepEqual([source.enabled, source.revision], [false, 7])
    await solo.api(sim + '/devices?sourceId=S', 'GET', undefined, 404)
    assert.equal(db.prepare('SELECT count(*) AS n FROM sim_devices').get().n, 1)
  } finally {
    db.close()
  }
})

async function fillUncertainDispatches(t, service) {
  const receipts = []
  const unregister = service.register('pressure', {
    open(address, emit) {
      return {
        close() {},
        async send({ commandId }) {
          receipts.push(success => emit({ ...address, type: 'receipt', commandId, success }))
          return { accepted: true }
        },
      }
    },
  })
  t.after(unregister)
  const device = { driverKind: 'pressure', sourceId: 'S', externalDeviceKey: 'F' }
  const session = service.watch('pressure', { ...device, sourceInstanceId: 'S', sessionEpoch: 'watch', profileKey: 'jet_fan' }, () => {})
  const physical = service.snapshot().find(row => row.driverKind === 'pressure')
  const send = (commandId, watched = false) => {
    const command = { commandId, externalDeviceKey: 'F', action: 'stop', sessionEpoch: watched ? 'watch' : physical.sessionEpoch }
    return watched ? session.send(command) : service.sendCommand(device, command)
  }
  for (let i = 0; i < 512; i++) {
    const id = 'pending-' + i
    await send(id, i % 2 === 0)
    session.releaseCommand(id) // The linkage timeout releases the physical lock without an execution receipt.
  }
  assert.equal(receipts.length, 512)
  await assert.rejects(send('full'), { status: 503 })
  return { send, receipts, unregister, timeout: id => session.releaseCommand(id) }
}

test('派发前容量不足通过联动返回 503，恢复后同幂等键只下发一次', async t => {
  const f = await fixture(t)
  await f.seed()
  const { unregister } = await fillUncertainDispatches(t, f.ctx.get('tunnelDataSources'))
  const cmd = { clientRequestId: 'retry-capacity', bindingId: 'B', action: 'stop', fingerprint: (await f.detail()).fingerprint }
  await f.api(base + '/commands', 'POST', cmd, 503)
  assert.deepEqual(await f.api(sim + '/command-log?sourceId=S'), [])
  unregister()
  const sent = await f.api(base + '/commands', 'POST', cmd, 202)
  await until(() => f.api(sent.queryUrl), row => row.status === 'executed')
  assert.equal((await f.api(base + '/commands', 'POST', cmd, 202)).commandId, sent.commandId)
  assert.equal((await f.api(sim + '/command-log?sourceId=S')).filter(row => row.phase === 'accepted').length, 1)
})

test('晚到终态回执使 512 个未明派发名额可立即复用', async t => {
  const f = await fixture(t)
  const { receipts, send, timeout } = await fillUncertainDispatches(t, f.ctx.get('tunnelDataSources'))
  receipts.forEach((emit, i) => emit(i % 2 === 0))
  // Both direct and linkage commands relinquish their protected slots.
  for (let i = 0; i < 512; i++) {
    await send('next-' + i)
    timeout('next-' + i)
  }
})
