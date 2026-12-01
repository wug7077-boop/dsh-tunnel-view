import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import pg from 'pg'
import * as assets from 'dsh-tunnel-view/assets'
import * as dictionaries from 'dsh-tunnel-view/dictionaries'
import { dictionariesPath, dictionariesService } from 'dsh-tunnel-view/dictionaries-contract'
import { engineeringBusinessService } from 'dsh-tunnel-view/engineering-objects-contract'

const business = '/twin/api/business-objects'

async function start(t, config) {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-dictionaries-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.ok(!routes.has(route.path), '路由重复注册 ' + route.path)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const plugin = ctx.plugin(dictionaries, config)
  await plugin.await()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes.get(url.pathname) ?? [...routes.values()].find(candidate =>
      candidate.kind === 'prefix' && url.pathname.startsWith(candidate.path + '/'))
    if (!route) return res.writeHead(404).end()
    if (route.handler) return route.handler(req, res)
    const response = await route.resource(new Request(url, { method: req.method }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { ctx.fiber.dispose(); return new Promise(resolve => server.close(resolve)) })
  const origin = 'http://127.0.0.1:' + server.address().port
  async function exchange(path, method = 'GET', body, headers = {}) {
    const response = await fetch(origin + dictionariesPath + path, {
      method, headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, envelope: await response.json() }
  }
  async function request(path, method = 'GET', body, status = 200) {
    const response = await exchange(path, method, body)
    assert.equal(response.status, status, method + ' ' + path + ' ' + (response.envelope.message ?? ''))
    assert.equal(response.envelope.code, status === 200 ? 0 : status)
    assert.equal(typeof response.envelope.message, 'string')
    return response.envelope.data
  }
  return { ctx, plugin, directory, routes, request, exchange }
}

/** 资产与字典同时在线：双方各自登记路由，共同挂在一个请求分发器上。 */
async function linked(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-dictionaries-link-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.ok(!routes.has(route.path), '路由重复注册 ' + route.path)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  ctx.provide('tunnelLineSnapshots', {
    list: () => [{ lineTagId: 11, name: '左线', status: 'ready' }],
    read: () => ({ lineTagId: 11, layout: 'active', knownSegmentIds: [101],
      membership: { lineTagId: 11, ok: true, source: 'explicit', segmentIds: [101], conflicts: [] },
      lengths: new Map(), curves: new Map(), positioning: new Map(), revision: 'synthetic' }),
  })
  const assetPlugin = ctx.plugin(assets, { dataDir: directory })
  await assetPlugin.await()
  const stateFile = join(directory, 'dictionaries.json')
  const dictionaryPlugin = ctx.plugin(dictionaries, { stateFile })
  await dictionaryPlugin.await()
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes.get(url.pathname) ?? [...routes.values()].find(candidate =>
      candidate.kind === 'prefix' && url.pathname.startsWith(candidate.path + '/'))
    if (!route) return res.writeHead(404).end()
    return route.handler ? route.handler(req, res) : res.writeHead(500).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { ctx.fiber.dispose(); return new Promise(resolve => server.close(resolve)) })
  const origin = 'http://127.0.0.1:' + server.address().port
  async function request(path, method = 'GET', body, status = 200) {
    const response = await fetch(origin + path, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const envelope = await response.json()
    assert.equal(response.status, status, method + ' ' + path + ' ' + envelope.message)
    assert.equal(envelope.code, status === 200 ? 0 : status)
    return envelope.data
  }
  return { ctx, directory, stateFile, assetPlugin, dictionaryPlugin, request }
}

test('内置字典按种子幂等落盘，类别与条目增删改查遵守编码规则、乐观锁和内置保护', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-dictionaries-store-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stateFile = join(directory, 'dictionaries.json')
  const first = await start(t, { stateFile })
  const categories = await first.request('')
  assert.deepEqual(categories.map(({ code, name, isBuiltin, itemCount, enabledItemCount, revision }) =>
    [code, name, isBuiltin, itemCount, enabledItemCount, revision]), [
    ['assembly_type', '顶层类型', true, 2, 2, 1],
    ['device_type', '设备类型', true, 6, 6, 1],
    ['structure_type', '设施与构件类型', true, 7, 7, 1],
  ])
  const devices = await first.request('/device_type/items')
  assert.deepEqual(devices.map(item => [item.key, item.label, item.sortOrder, item.enabled, item.isBuiltin]), [
    ['jet_fan', '射流风机', 10, true, true],
    ['lighting', '灯具', 20, true, true],
    ['controller', '控制器', 30, true, true],
    ['co_sensor', 'CO传感器', 40, true, true],
    ['lane_indicator', '车道指示器', 50, true, true],
    ['traffic_light', '交通信号灯', 60, true, true],
  ])

  let notified = 0
  const service = first.ctx.get(dictionariesService)
  assert.deepEqual((await service.listCategories()).map(row => row.code), ['assembly_type', 'device_type', 'structure_type'])
  assert.deepEqual((await service.listPlacementObjectTypes()).map(row => row.label).slice(0, 2), ['射流风机', '灯具'])
  const unsubscribe = service.subscribe(() => { notified++ })

  const created = await first.request('', 'POST', { code: 'inspection_result', name: '巡检结果', remark: '日常巡检结论' })
  assert.deepEqual([created.code, created.name, created.isBuiltin, created.revision, created.itemCount], ['inspection_result', '巡检结果', false, 1, 0])
  await first.request('', 'POST', { code: 'inspection_result', name: '重复编码' }, 409)
  await first.request('', 'POST', { code: 'Bad-Code', name: '非法编码' }, 400)
  await first.request('', 'POST', { code: 'no_name', name: '  ' }, 400)

  const updated = await first.request('/' + created.id, 'PUT', { name: '巡检结论', remark: '', expectRevision: 1 })
  assert.deepEqual([updated.name, updated.remark, updated.revision], ['巡检结论', '', 2])
  await first.request('/' + created.id, 'PUT', { name: '旧修订', remark: '', expectRevision: 1 }, 409)

  const item = await first.request('/inspection_result/items', 'POST', { key: 'pass', label: '通过', sortOrder: 10 })
  assert.deepEqual([item.key, item.label, item.sortOrder, item.enabled, item.isBuiltin, item.revision], ['pass', '通过', 10, true, false, 1])
  await first.request('/inspection_result/items', 'POST', { key: 'pass', label: '重复键' }, 409)
  await first.request('/inspection_result/items', 'POST', { key: 'Bad Key', label: '非法键' }, 400)
  await first.request('/inspection_result/items', 'POST', { key: 'fail', label: '' }, 400)
  const disabled = await first.request('/inspection_result/items/' + item.id, 'PUT',
    { label: '通过', sortOrder: 5, enabled: false, expectRevision: 1 })
  assert.deepEqual([disabled.sortOrder, disabled.enabled, disabled.revision], [5, false, 2])
  await first.request('/inspection_result/items/' + item.id, 'PUT',
    { label: '通过', sortOrder: 5, enabled: true, expectRevision: 1 }, 409)
  assert.deepEqual(await first.request('/inspection_result/items?enabledOnly=true'), [])
  assert.equal((await first.request('/inspection_result/items?enabledOnly=false')).length, 1)

  // 内置条目可以停用但不能删除；停用后不再进入业务对象类型候选。
  const traffic = devices.find(row => row.key === 'traffic_light')
  const stopped = await first.request('/device_type/items/' + traffic.id, 'PUT',
    { label: traffic.label, sortOrder: traffic.sortOrder, enabled: false, expectRevision: traffic.revision })
  assert.equal(stopped.enabled, false)
  await first.request('/device_type/items/' + traffic.id, 'DELETE', { expectRevision: 2 }, 400)
  assert.ok(!(await service.listPlacementObjectTypes()).some(row => row.key === 'traffic_light'))
  assert.ok((await service.listPlacementObjectTypes({ enabledOnly: false })).some(row => row.key === 'traffic_light' && !row.enabled))
  await first.request('/' + categories[0].id, 'DELETE', { expectRevision: 1 }, 400)

  const removed = await first.request('/inspection_result/items/' + item.id, 'DELETE', { expectRevision: 2 })
  assert.equal(removed, null)
  await first.request('/' + created.id, 'DELETE', { expectRevision: 2 })
  assert.ok(!(await first.request('')).some(row => row.code === 'inspection_result'))

  await first.request('/device_type/items', 'PUT', {}, 405)
  await first.request('/nope/items/1/extra', 'GET', undefined, 404)
  assert.equal((await first.exchange('', 'PATCH')).status, 405)
  assert.equal((await first.exchange('', 'POST')).status, 415)
  assert.equal((await first.exchange('', 'POST', { code: 'cross_origin', name: '跨源' },
    { origin: 'https://example.invalid' })).status, 403)
  assert.ok(notified >= 6)
  unsubscribe()

  // 用户改过的内置名称、停用状态与自定义类别在重启后保留，种子不重复插入也不覆盖。
  await first.request('/device_type/items/' + devices[1].id, 'PUT',
    { label: '照明灯具', sortOrder: 20, enabled: true, expectRevision: 1 })
  const kept = await first.request('', 'POST', { code: 'inspection_result', name: '巡检结果' })
  assert.equal(kept.isBuiltin, false)
  await first.plugin.dispose()
  assert.equal(first.ctx.get(dictionariesService), undefined)
  assert.equal(first.routes.size, 0)

  const second = await start(t, { stateFile })
  const restarted = await second.request('')
  assert.deepEqual(restarted.map(row => [row.code, row.itemCount, row.enabledItemCount]), [
    ['assembly_type', 2, 2], ['device_type', 6, 5], ['structure_type', 7, 7], ['inspection_result', 0, 0],
  ])
  const lighting = (await second.request('/device_type/items')).find(row => row.key === 'lighting')
  assert.equal(lighting.label, '照明灯具')
  assert.equal((await second.request('/device_type/items')).find(row => row.key === 'traffic_light').enabled, false)

  const page = await second.routes.get('/twin/dictionaries').resource(new Request('http://localhost/twin/dictionaries'))
  const html = await page.text()
  assert.match(html, /<h1>数据字典<\/h1>/)
  assert.doesNotMatch(html, /\{\{admin-(?:title|menu)\}\}/)
  assert.match(html, /\/twin\/dictionaries\/assets\/dictionaries\.js/)
})

test('字典在线时业务对象类型目录合并启用条目并保持稳定 id，字典卸载后自动降级', async t => {
  const host = await linked(t)
  const { ctx, request } = host
  const typeByName = async () => new Map((await request(business + '/types')).map(type => [type.name, type]))
  const before = await typeByName()
  assert.equal(before.size, 13)
  assert.deepEqual([...before.keys()].slice(0, 2), ['射流风机', '灯具'])
  assert.ok([...before.values()].every(type => type.source === 'dictionary'))
  const firstIds = new Map([...before.values()].map(type => [type.name, type.id]))
  const again = await typeByName()
  assert.deepEqual([...again.values()].map(type => [type.name, type.id]), [...firstIds.entries()])

  const custom = await request(business + '/types', 'POST', { name: '巡检车' })
  assert.equal(custom.source, undefined)
  await request(business + '/types', 'POST', { name: '疏散指示牌' }, 409)
  const merged = await typeByName()
  assert.equal(merged.size, 14)
  assert.deepEqual([merged.get('巡检车').id, merged.get('巡检车').source], [custom.id, undefined])

  // 先用字典类型给摆放定型，再停用该条目：候选里消失，已定型的摆放仍按原类型解析。
  const model = await request('/twin/api/models', 'POST', { name: '交通信号灯模型' })
  const placement = await request('/twin/api/spaces/placements', 'POST', { modelId: model.id, spaceId: null, anchor: null })
  const traffic = merged.get('交通信号灯')
  const typed = await request(business + '/placements/' + placement.id + '/type', 'PUT', { typeId: traffic.id, expectRevision: 0 })
  assert.equal(typed.revision, 1)

  const changes = []
  const unsubscribe = ctx.get(engineeringBusinessService).subscribe(change => changes.push(change))
  const items = await request(dictionariesPath + '/device_type/items')
  const trafficItem = items.find(item => item.key === 'traffic_light')
  await request(dictionariesPath + '/device_type/items/' + trafficItem.id, 'PUT',
    { label: trafficItem.label, sortOrder: trafficItem.sortOrder, enabled: false, expectRevision: trafficItem.revision })
  assert.ok(changes.some(change => change.kind === 'business'), '字典变更应触发业务目录变更通知')
  const afterDisable = await typeByName()
  assert.equal(afterDisable.size, 13)
  assert.equal(afterDisable.has('交通信号灯'), false)
  const [summary] = await request(business + '/bindings?ref=placement:' + placement.id)
  assert.deepEqual([summary.businessType.id, summary.businessType.name], [traffic.id, '交通信号灯'])

  // 重新启用后 id 不变，业务实例与摆放不受停用/启用影响。
  await request(dictionariesPath + '/device_type/items/' + trafficItem.id, 'PUT',
    { label: trafficItem.label, sortOrder: trafficItem.sortOrder, enabled: true, expectRevision: trafficItem.revision + 1 })
  assert.equal((await typeByName()).get('交通信号灯').id, traffic.id)

  // 字典插件卸载后返回自身类型表，不报错；重新装配后恢复字典标记与稳定 id。
  unsubscribe()
  await host.dictionaryPlugin.dispose()
  const degraded = await request(business + '/types')
  assert.equal(degraded.length, 14)
  assert.ok(degraded.every(type => type.source === undefined))
  assert.ok(degraded.some(type => type.name === '巡检车'))
  const remounted = ctx.plugin(dictionaries, { stateFile: host.stateFile })
  await remounted.await()
  t.after(() => remounted.dispose())
  const restored = await typeByName()
  assert.equal(restored.get('射流风机').source, 'dictionary')
  assert.equal(restored.get('射流风机').id, firstIds.get('射流风机'))
  assert.equal(restored.get('巡检车').source, undefined)
})

const databaseUrl = process.env.TUNNEL_TEST_POSTGRES_URL
test('PostgreSQL 使用独立字典表，预建表时直接复用并保持行级乐观锁', { skip: !databaseUrl }, async t => {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const name = 'dsh_dictionaries_test_' + process.pid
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
  // 预建同名表：存储初始化应识别并跳过 CREATE TABLE，不要求建表权限。
  await database.query(`CREATE SCHEMA tunnel_view;
    CREATE TABLE tunnel_view.dictionaries (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      code text NOT NULL UNIQUE,
      name text NOT NULL,
      remark text NOT NULL DEFAULT '',
      is_builtin boolean NOT NULL DEFAULT false,
      revision bigint NOT NULL DEFAULT 1
    );
    CREATE TABLE tunnel_view.dictionary_items (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      dictionary_id bigint NOT NULL REFERENCES tunnel_view.dictionaries(id) ON DELETE CASCADE,
      key text NOT NULL,
      label text NOT NULL,
      sort_order integer NOT NULL DEFAULT 0,
      enabled boolean NOT NULL DEFAULT true,
      is_builtin boolean NOT NULL DEFAULT false,
      revision bigint NOT NULL DEFAULT 1,
      CONSTRAINT dictionary_items_key_unique UNIQUE (dictionary_id, key)
    )`)
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-dictionaries-pg-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const storageConfigFile = join(directory, 'storage.json')
  await writeFile(storageConfigFile, JSON.stringify({ databaseUrl: url.href }))
  const first = await start(t, { stateFile: join(directory, 'unused.json'), storageConfigFile })
  plugins.push(first.plugin)
  const categories = await first.request('')
  assert.deepEqual(categories.map(row => [row.code, row.itemCount]), [
    ['assembly_type', 2], ['device_type', 6], ['structure_type', 7],
  ])
  const created = await first.request('', 'POST', { code: 'inspection_result', name: '巡检结果' })
  const item = await first.request('/inspection_result/items', 'POST', { key: 'pass', label: '通过' })
  const concurrent = await Promise.all([1, 2].map(() => first.exchange('/' + created.id, 'PUT',
    { name: '并发改名', remark: '', expectRevision: 1 })))
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409])
  await first.request('/inspection_result/items/' + item.id, 'PUT',
    { label: '合格', sortOrder: 10, enabled: false, expectRevision: 1 })
  await first.request('/' + categories[0].id, 'DELETE', { expectRevision: 1 }, 400)

  const second = await start(t, { stateFile: join(directory, 'unused-2.json'), storageConfigFile })
  plugins.push(second.plugin)
  const restarted = await second.request('')
  assert.deepEqual(restarted.map(row => [row.code, row.itemCount, row.enabledItemCount]), [
    ['assembly_type', 2, 2], ['device_type', 6, 6], ['structure_type', 7, 7], ['inspection_result', 1, 0],
  ])
  assert.equal((await second.request('/inspection_result/items')).find(row => row.key === 'pass').label, '合格')
  assert.equal((await database.query('SELECT count(*)::int AS count FROM tunnel_view.dictionaries')).rows[0].count, 4)
})
