import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as assets from 'dsh-tunnel-view/assets'
import { formalContainerDirectoryService } from 'dsh-tunnel-view/formal-scene-contract'
import { pluginDetailRegistryService } from 'dsh-tunnel-view/plugin-detail-contract'
import * as plugin from 'dsh-tunnel-view/viewport-interaction'
import { viewportInteractionConfigModuleUrl, viewportInteractionModuleUrl, viewportInteractionPath, viewportInteractionService } from 'dsh-tunnel-view/viewport-interaction-contract'

const emptyCandidates = { assetsAvailable: false, metaModels: [], models: [], placements: [] }

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-viewport-interaction-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function open(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.ok(!routes.has(route.path), `重复注册 ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(path) ?? [...routes.values()].find(route => route.kind === 'prefix' && path.startsWith(route.path + '/'))
    if (route?.handler) return route.handler(req, res)
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`

  const exchange = (path = '', method = 'GET', body, headers) => fetch(origin + viewportInteractionPath + path, {
    method, headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  async function request(path, method, body, expected = 200, headers) {
    const response = await exchange(path, method, body, headers)
    const envelope = await response.json()
    assert.equal(response.status, expected, JSON.stringify(envelope))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.deepEqual(Object.keys(envelope).sort(), ['code', 'data', 'message'])
    assert.equal(envelope.code, expected === 200 ? 0 : expected)
    assert.equal(typeof envelope.message, 'string')
    if (expected !== 200) assert.equal(envelope.data, null)
    return envelope.data
  }
  return { ctx, routes, origin, request, exchange }
}

test('公开插件可独立装卸，防止并发重复装配并随正式容器目录装卸降级', async t => {
  const dir = await tempDir(t)
  const catalogFile = join(dir, 'formal.json')
  await writeFile(catalogFile, JSON.stringify({
    containers: [{ id: 'offline', name: '离线容器', definition: { features: { environment: { presetId: 'day' } } } }],
    layouts: [{ config: { slots: [] } }], legacyAssets: [], cameraRules: [], terrainRules: [],
  }))
  const { ctx, routes, request, exchange } = await open(t)
  assert.equal((await exchange()).status, 404)
  assert.equal(ctx.get(viewportInteractionService), undefined)

  const config = { stateFile: ':memory:', catalogFile }
  const fibers = [ctx.plugin(plugin, config), ctx.plugin(plugin, config)]
  const mounted = await Promise.allSettled(fibers.map(fiber => fiber.await()))
  assert.equal(mounted.filter(result => result.status === 'fulfilled').length, 1)
  assert.match(mounted.find(result => result.status === 'rejected').reason.message, /请勿重复挂载/)
  assert.equal(routes.size, 4)

  const { containers, ...snapshot } = await request()
  assert.deepEqual(containers, [{ id: 'offline', name: '离线容器' }])
  assert.equal(snapshot.revision, 1)
  assert.equal(snapshot.extensionModuleUrl, viewportInteractionModuleUrl)
  const module = await routes.get(viewportInteractionModuleUrl).resource(new Request('http://localhost' + viewportInteractionModuleUrl))
  assert.equal(module.headers.get('content-type'), 'application/javascript; charset=utf-8')
  assert.equal(module.headers.get('cache-control'), 'no-store')
  assert.match(await module.text(), /watchViewportInteraction/)
  const panel = routes.get(viewportInteractionConfigModuleUrl)
  assert.equal(panel.auth, 'required')
  assert.equal(panel.kind, 'exact')
  const panelModule = await panel.resource(new Request('http://localhost' + viewportInteractionConfigModuleUrl))
  assert.equal(panelModule.headers.get('content-type'), 'application/javascript; charset=utf-8')
  assert.equal(panelModule.headers.get('cache-control'), 'no-store')
  assert.match(await panelModule.text(), /mountPluginConfigPanel/)
  const registry = ctx.get(pluginDetailRegistryService)
  const provider = registry.get('viewport-interaction')
  assert.equal(provider.runtimeConfig().panelModuleUrl, viewportInteractionConfigModuleUrl)
  assert.match(provider.topology(), /data-node-id="tunnelFormalContainerDirectory"[^>]+data-status="offline"/)
  const service = ctx.get(viewportInteractionService)
  assert.deepEqual(await service.read(), snapshot)
  assert.deepEqual(await request('/candidates'), emptyCandidates)
  const formal = ctx.plugin({ apply(scope) {
    scope.provide(formalContainerDirectoryService, { containers: [{ id: 'online', name: '在线容器' }] })
  } })
  await formal.await()
  assert.deepEqual((await request()).containers, [{ id: 'online', name: '在线容器' }])
  assert.match(provider.topology(), /data-node-id="tunnelFormalContainerDirectory"[^>]+data-status="online"/)
  await formal.dispose()
  assert.deepEqual((await request()).containers, containers)

  await fibers[mounted.findIndex(result => result.status === 'fulfilled')].dispose()
  assert.equal(routes.size, 0)
  assert.equal(ctx.get(viewportInteractionService), undefined)
  assert.equal(registry.get('viewport-interaction'), undefined)
  assert.equal((await exchange()).status, 404)
})

test('读取真实资产插件的轻量候选，过滤装饰元模型与实例，资产停用后返回空候选', async t => {
  const dir = await tempDir(t)
  const model = (id, name) => ({ id, name, enabled: true, tagIds: [], currentVersionId: null, revision: 1 })
  const template = (id, modelId, name, isDecorative = false) => ({ id, modelId, name, isDecorative, modules: [] })
  const placement = (id, modelId, name, metaModelId) => ({ id, modelId, name, metaModelId, spaceId: null, anchor: null, revision: 1 })
  await writeFile(join(dir, 'catalog.json'), JSON.stringify({
    schemaVersion: 1, nextId: 100, spaces: [], resources: [],
    models: [model(1, '通用'), model(2, '未发布且未摆放')],
    templates: [template(11, 1, '标牌'), template(12, 1, '挂件', true), template(13, 2, '未摆放元模型')],
    placements: [placement(21, 1, '普通实例'), placement(22, 1, '装饰实例', 12), placement(23, 1, '待归属标牌', 11)],
  }))
  const { ctx, request } = await open(t)
  await ctx.plugin(plugin, { stateFile: ':memory:' }).await()
  const assetFiber = ctx.plugin(assets, { dataDir: dir })
  await assetFiber.await()
  assert.deepEqual(await request('/candidates'), {
    assetsAvailable: true,
    metaModels: [{ id: 11, name: '标牌' }, { id: 13, name: '未摆放元模型' }],
    models: [{ id: 1, name: '通用' }, { id: 2, name: '未发布且未摆放' }],
    placements: [{ id: 21, name: '普通实例', modelId: 1 }, { id: 23, name: '待归属标牌', modelId: 1, metaModelId: 11 }],
  })
  await assetFiber.dispose()
  assert.deepEqual(await request('/candidates'), emptyCandidates)
})

test('配置、容器覆盖和规则按 SQLite 修订原子写入，重装后回读并可恢复默认值', async t => {
  const stateFile = join(await tempDir(t), 'data', 'interaction.sqlite')
  const { ctx, origin, request, exchange } = await open(t)
  const peer = await open(t)
  const config = { stateFile }
  const firstFiber = ctx.plugin(plugin, config)
  await Promise.all([firstFiber.await(), peer.ctx.plugin(plugin, config).await()])
  const initial = await request()
  const draft = { expectRevision: initial.revision, config: { ...initial.config, mode: 'block' } }
  await request('', 'PUT', { ...draft, expectRevision: '1' }, 400)
  await request('', 'PUT', { ...draft, config: { ...draft.config, focus: { ...draft.config.focus, sizeFactor: 0 } } }, 400)
  await request('/reset', 'POST', draft, 403, { origin: 'https://elsewhere.example' })
  const responses = await Promise.all([
    exchange('', 'PUT', draft, { origin }), peer.exchange('', 'PUT', draft),
  ])
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  await Promise.all(responses.map(response => response.json()))
  const changed = await request()
  assert.equal(changed.config.mode, 'block')
  assert.equal(changed.revision, initial.revision + 1)
  const containerId = initial.containers[0].id
  const override = { selectionGranularity: 'segment', focusEnabled: false, maxDistance: 300 }
  const update = { expectRevision: changed.revision, containerId, override }
  await request('/containers', 'PUT', { ...update, override: { maxDistance: 1 } }, 400)
  const edited = await request('/containers', 'PUT', update)
  assert.deepEqual(edited.config.containerOverrides, { [containerId]: override })
  const service = ctx.get(viewportInteractionService)
  const scoped = await service.read(containerId)
  assert.equal(scoped.config.selectionGranularity, 'segment')
  assert.equal(scoped.config.focus.enabled, false)
  assert.equal(scoped.config.focus.maxDistance, 300)
  assert.equal((await service.read()).config.focus.maxDistance, 500)

  const rule = { kind: 'model', id: 42 }
  const inserted = await request('/rules', 'POST', { expectRevision: edited.revision, rule })
  assert.deepEqual(inserted.config.rules, [rule])
  await request('/rules', 'POST', { expectRevision: inserted.revision, rule }, 409)
  await request('/rules', 'DELETE', { expectRevision: edited.revision, rule }, 409)
  await request('', 'PUT', { expectRevision: inserted.revision, config: { ...inserted.config, rules: [rule, rule] } }, 409)
  await request('/rules', 'DELETE', { expectRevision: inserted.revision, rule: { kind: 'placement', id: 42 } }, 404)
  assert.deepEqual(await request(), inserted)
  await request('/telemetry', 'POST', { level: 'info', message: '只保存在本次装配' })

  await firstFiber.dispose()
  await ctx.plugin(plugin, config).await()
  assert.deepEqual(await request(), inserted)
  assert.deepEqual(await request('/telemetry'), [])
  const db = new DatabaseSync(stateFile, { readOnly: true })
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name),
      ['viewport_interaction_config'])
    assert.equal(db.prepare('SELECT revision FROM viewport_interaction_config').get().revision, inserted.revision)
  } finally {
    db.close()
  }

  const removed = await request('/rules', 'DELETE', { expectRevision: inserted.revision, rule })
  assert.deepEqual(removed.config.rules, [])
  const cleared = await request('/containers', 'PUT', { expectRevision: removed.revision, containerId, override: null })
  assert.deepEqual(cleared.config.containerOverrides, {})
  await request('/reset', 'POST', { expectRevision: removed.revision }, 409)
  const reset = await request('/reset', 'POST', { expectRevision: cleared.revision })
  assert.deepEqual(reset, { ...initial, revision: cleared.revision + 1 })
  assert.deepEqual(await peer.request(), reset)
})

test('调试上报校验同源、类型及长度，环形保留最后 200 条并支持筛选与清空', async t => {
  const { ctx, request, exchange } = await open(t)
  await ctx.plugin(plugin, { stateFile: ':memory:' }).await()
  const provider = ctx.get(pluginDetailRegistryService).get('viewport-interaction')
  const sample = { level: 'warn', message: '甲🧭'.repeat(700), event: 'pick.filtered', containerId: 'scene-s0', slotId: 'screen-a' }
  await request('/telemetry', 'POST', sample, 403, { origin: 'https://elsewhere.example' })
  await request('/telemetry', 'POST', { ...sample, level: 'fatal' }, 400)
  await request('/telemetry', 'POST', { ...sample, message: ' ' }, 400)
  await request('/telemetry', 'POST', { ...sample, event: 1 }, 400)
  await request('/telemetry', 'POST', { ...sample, containerId: null }, 400)
  await request('/telemetry', 'POST', { ...sample, slotId: 1 }, 400)
  await request('/telemetry?level=fatal', 'GET', undefined, 400)
  await request('/missing', 'GET', undefined, 404)
  const invalid = await exchange('/telemetry', 'PUT')
  assert.equal(invalid.status, 405)
  assert.equal(invalid.headers.get('allow'), 'GET, POST, DELETE')
  await invalid.json()
  assert.deepEqual(await request('/telemetry'), [])
  const single = await request('/telemetry', 'POST', sample)
  assert.deepEqual(single, { ...sample, message: '甲🧭'.repeat(512), timestamp: single.timestamp })
  assert.ok(Number.isFinite(Date.parse(single.timestamp)))
  assert.deepEqual(provider.diagnostics().events, [single])
  for (let index = 0; index < 205; index++) {
    await request('/telemetry', 'POST', { level: index % 2 ? 'info' : 'debug', message: String(index) })
  }
  const retained = await request('/telemetry')
  assert.equal(retained.length, 200)
  assert.deepEqual(retained.map(entry => Number(entry.message)), Array.from({ length: 200 }, (_, index) => index + 5))
  assert.deepEqual(await request('/telemetry?level=debug'), retained.filter(entry => entry.level === 'debug'))
  await request('/telemetry', 'DELETE', undefined, 403, { origin: 'https://elsewhere.example' })
  assert.deepEqual(await request('/telemetry'), retained)
  assert.deepEqual(await request('/telemetry', 'DELETE'), [])
  assert.deepEqual(provider.diagnostics().events, [])
  const afterClear = await request('/telemetry', 'POST', { level: 'error', message: '清空后的第一条' })
  assert.deepEqual(await request('/telemetry'), [afterClear])
  provider.clearDiagnostics()
  assert.deepEqual(await request('/telemetry'), [])
  assert.equal((await request()).revision, 1)
})
