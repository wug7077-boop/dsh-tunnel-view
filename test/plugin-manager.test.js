import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as core from 'dsh-tunnel-view'
import * as assets from 'dsh-tunnel-view/assets'
import * as environment from 'dsh-tunnel-view/environment'
import * as formal from 'dsh-tunnel-view/formal-scene'
import * as legacy from 'dsh-tunnel-view/legacy-bundle'
import * as manager from 'dsh-tunnel-view/plugin-manager'
import { pluginDetailRegistryService } from 'dsh-tunnel-view/plugin-detail-contract'
import { viewportInteractionConfigModuleUrl, viewportInteractionPath, viewportInteractionService } from 'dsh-tunnel-view/viewport-interaction-contract'
import { ensurePluginDetailRegistry } from '../dist/plugin-detail-registry.js'
import { architectureOf } from '../dist/plugin-detail-diagram-specs.js'
import * as renderer from '../packages/dsh-seedthree-renderer/dist/index.js'

const api = '/twin/api/plugins'
const row = (data, id) => data.plugins.find(plugin => plugin.id === id)
const impactArgs = plugin => new URLSearchParams(plugin.impacts.map(({ id, kind }) => ['impact', `${id}:${kind}`]))

async function open(t, ctx = new Context()) {
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.equal(route.auth, 'required', route.path)
      assert.ok(!routes.has(route.path), route.path + ' 重复注册')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  t.after(() => ctx.fiber.dispose())
  const managerFiber = await ctx.plugin(manager).await()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes.get(url.pathname) ?? [...routes.values()].find(candidate =>
      candidate.kind === 'prefix' && url.pathname.startsWith(candidate.path + '/'))
    if (route?.handler) return route.handler(req, res)
    if (!route) return res.writeHead(404).end()
    const response = await route.resource(new Request(url, { method: req.method }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  async function envelope(path, options, status) {
    const response = await request(path, options)
    const body = await response.json()
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.status, status, JSON.stringify(body))
    assert.equal(body.code, status === 200 ? 0 : status)
    assert.equal(typeof body.message, 'string')
    return body
  }
  return { ctx, managerFiber, request, list: async () => (await envelope(api, {}, 200)).data,
    detail: (id, status = 200) => envelope(`${api}/${id}/detail`, {}, status),
    clear: (id, { status = 200, headers } = {}) =>
      envelope(`${api}/${id}/diagnostics/clear`, { method: 'POST', headers }, status),
    change: (id, action, { impact, status = 200, headers } = {}) =>
      envelope(`${api}/${id}/${action}${impact ? '?' + impact : ''}`, { method: 'POST', headers }, status),
  }
}

test('目录与详情覆盖两个包的全部插件入口，识别运行、等待依赖、启动失败、未装配和停用', async t => {
  const { ctx, list, change, detail, request } = await open(t)
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const entries = Object.keys(manifest.exports).filter(path => !/(-contract|\.yml|\.json)$/.test(path))
    .map(path => manifest.name + path.slice(1))
  const data = await list()
  assert.deepEqual(data.plugins.map(plugin => plugin.entry).sort(), [...entries, 'dsh-seedthree-renderer'].sort())
  assert.ok(data.plugins.every(plugin => plugin.summary && plugin.layer && plugin.configuration && plugin.package))
  assert.equal(row(data, 'plugin-manager').status, 'running')
  assert.ok(row(data, 'plugin-manager').services.includes(pluginDetailRegistryService))
  assert.equal(row(data, 'environment').status, 'unassembled')
  for (const plugin of data.plugins) {
    const { data: view } = await detail(plugin.id)
    assert.equal(view.status, plugin.status)
    assert.equal(view.diagnostics.status, plugin.status)
    assert.equal(view.diagnostics.canClear, false)
    assert.match(view.topology, new RegExp(`data-node-id="${plugin.id}" data-status="${plugin.status}"`))
    assert.match(view.architecture, /<figure class="plugin-detail-diagram"><figcaption>功能架构图<\/figcaption>\s*<svg/)
    if (plugin.status !== 'running' || plugin.id.startsWith('seedthree') || plugin.id === 'viewport-interaction') {
      assert.ok(view.architecture.includes(plugin.entry))
      assert.doesNotMatch(view.architecture, /data-source=/)
    } else {
      assert.match(view.architecture, /data-source=/)
      assert.doesNotMatch(view.architecture, new RegExp(`data-node-id="${plugin.id}" `))
    }
    assert.equal(view.profileConfigSpecs.description, plugin.configuration)
    assert.equal(view.runtimeConfig.profileValues, null)
  }
  const vegetation = data.plugins.find(plugin => plugin.id === 'vegetation')
  assert.deepEqual(vegetation.pages, [])
  assert.equal(vegetation.multiInstance, true)
  assert.match((await detail('seedthree-renderer')).data.architecture, /\/seedthree\/&lt;version&gt;\//)
  assert.equal((await detail('does-not-exist', 404)).data, null)
  const wrongMethod = await request(`${api}/environment/detail`, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET')
  const firstEnabled = (await change('environment', 'enable')).data
  assert.equal(row(firstEnabled, 'environment').status, 'running')
  // 启动时未装配、运行时启用的插件标记为临时生效。
  assert.equal(row(firstEnabled, 'environment').ephemeralChange, true)
  assert.match((await change('seedthree-renderer', 'enable', { status: 409 })).message, /安装 dsh-seedthree-renderer/)

  await ctx.plugin(formal, { stateFile: ':memory:' }).await()
  await ctx.plugin(renderer.default).await()
  const live = await list()
  assert.equal(row(live, 'formal-scene').status, 'pending')
  assert.deepEqual(row(live, 'formal-scene').missing, ['tunnelSceneAssets'])
  assert.ok(row(live, 'formal-scene').pages.every(page => !page.online))
  assert.equal(row(live, 'environment').status, 'running')
  assert.equal(row(live, 'seedthree-renderer').status, 'running')
  assert.deepEqual(row(live, 'seedthree-renderer').api, [renderer.describe().moduleUrl, renderer.describe().textureRoot])
  const { data: pending } = await detail('formal-scene')
  assert.equal(pending.status, 'pending')
  assert.equal(pending.diagnostics.fiber.state, 'pending')
  assert.deepEqual(pending.diagnostics.missing, ['tunnelSceneAssets'])
  assert.match(pending.topology, /data-node-id="dependency:webServer" data-status="online"/)
  assert.match(pending.topology, /data-node-id="dependency:tunnelSceneAssets" data-status="offline"/)
  assert.match(pending.topology, /data-node-id="dependency:tunnelSceneEnvironment"[^>]*>[\s\S]*?可选依赖/)
  assert.match(pending.architecture, /data-node-id="api:\/twin\/api\/formal-scene"/)
  assert.match(pending.architecture, /data-node-id="dependency:webServer"/)
  const { data: enabled } = await detail('environment')
  assert.equal(enabled.runtimeConfig.panelModuleUrl, '/twin/environment/assets/config-panel.js')
  const { data: running } = await detail('seedthree-renderer')
  assert.equal(running.diagnostics.fiber.state, 'running')
  assert.ok(running.architecture.includes(renderer.describe().moduleUrl))
  await change('environment', 'disable')
  const { data: disabled } = await detail('environment')
  assert.equal(disabled.status, 'disabled')
  assert.equal(disabled.diagnostics.fiber, null)
  // 启动时未装配的插件热启用后再停用，仍偏离启动态（保留停用前的 Profile 配置）。
  assert.equal(disabled.ephemeralChange, true)
  const enabledList = (await change('environment', 'enable')).data
  assert.equal(row(enabledList, 'environment').status, 'running')
  // 启动时未装配、运行时启用的插件标记为临时生效。
  assert.equal(row(enabledList, 'environment').ephemeralChange, true)
})

test('停用组合内的资产会卸载页面并让正式场景等待依赖，按原父作用域和配置恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-plugin-manager-assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { ctx, list, change, detail, request } = await open(t)
  const config = { dataDir: directory }
  const owner = await ctx.plugin(core, { formalScene: { stateFile: ':memory:' }, management: config }).await()
  const [original] = ctx.registry.get(assets).fibers
  const before = await list()
  const asset = row(before, 'assets')
  assert.equal(asset.status, 'running')
  assert.equal(asset.ephemeralChange, false)
  assert.deepEqual(asset.impacts.find(impact => impact.id === 'formal-scene'), { id: 'formal-scene', name: '正式场景', kind: 'pending' })
  const { data: assetView } = await detail('assets')
  assert.deepEqual(assetView.diagnostics.impacts, asset.impacts)
  assert.match(assetView.topology, /data-node-id="consumer:formal-scene" data-status="running"/)
  assert.match(assetView.topology, /消费方 · 运行中 · 已连接 · tunnelSceneAssets/)
  assert.match(assetView.architecture, /data-node-id="api:api-business"/)
  assert.match(assetView.architecture, /data-node-id="service:scene-assets"/)
  assert.equal(row(before, 'legacy-bundle').status, 'exclusive')
  assert.match((await change('legacy-bundle', 'enable', { status: 409 })).message, /互斥/)
  assert.match((await change('assets', 'disable', { status: 409 })).message, /确认依赖影响/)
  assert.equal((await request('/twin/scene-containers')).status, 200)

  const { data: stopped } = await change('assets', 'disable', { impact: impactArgs(asset) })
  assert.equal(original.uid, null)
  assert.equal(row(stopped, 'assets').status, 'disabled')
  assert.equal(row(stopped, 'formal-scene').status, 'pending')
  // 热停用偏离进程启动时的装配态，详情接口同样透出临时生效标记。
  assert.equal(row(stopped, 'assets').ephemeralChange, true)
  const { data: stoppedView } = await detail('assets')
  assert.match(stoppedView.topology, /data-node-id="consumer:formal-scene" data-status="pending"/)
  assert.deepEqual(stoppedView.runtimeConfig, { profileSource: 'suspended', profileValues: config })
  assert.equal(stoppedView.ephemeralChange, true)
  assert.doesNotMatch(stopped.menu, /href="\/twin\/(?:models|scene-containers)"/)
  assert.equal((await request('/twin/models')).status, 404)
  assert.equal((await request('/twin/scene-containers')).status, 404)

  const { data: restored } = await change('assets', 'enable')
  assert.equal(row(restored, 'assets').ephemeralChange, false)
  const [next] = ctx.registry.get(assets).fibers
  assert.notEqual(next, original)
  assert.equal(next.parent, owner.ctx)
  assert.deepEqual(next.config, config)
  for (const id of ['assets', 'formal-scene']) assert.equal(row(restored, id).status, 'running')
  assert.match(restored.menu, /href="\/twin\/scene-containers"/)
  assert.match(await (await request('/twin/line-query')).text(), /href="\/twin\/models"/)
  assert.equal((await request('/twin/models')).status, 200)
  assert.equal((await request('/twin/scene-containers')).status, 200)

  const combination = row(restored, 'core')
  assert.equal(combination.impacts.find(impact => impact.id === 'formal-scene').kind, 'unload')
  const { data: combinationStopped } = await change('core', 'disable', { impact: impactArgs(combination) })
  assert.equal(row(combinationStopped, 'assets').status, 'unassembled')
  assert.equal(row(combinationStopped, 'core').status, 'disabled')
  assert.equal((await request('/twin/plugins')).status, 200)
  assert.equal((await request('/twin/line-query')).status, 404)
  const { data: combinationRestored } = await change('core', 'enable')
  for (const id of ['core', 'assets', 'formal-scene']) assert.equal(row(combinationRestored, id).status, 'running')
})

test('保护管理入口与互斥组合，拒绝跨域、未知路径和重复挂载', async t => {
  const { ctx, list, change, detail, request } = await open(t)
  await ctx.plugin(legacy, { formalScene: { stateFile: ':memory:' }, modules: { assets: false, formal: false } }).await()
  await assert.rejects(ctx.plugin(manager).await(), /插件管理已在当前作用域装配/)
  const data = await list()
  assert.match(row(data, 'plugin-manager').blockedBy, /当前页面.*不可停用/)
  assert.equal(row(data, 'core').status, 'exclusive')
  assert.equal((await detail('core')).data.diagnostics.status, 'exclusive')
  assert.match((await change('core', 'enable', { status: 409 })).message, /旧组合兼容.*互斥/)
  assert.match((await change('plugin-manager', 'disable', { status: 409 })).message, /不可停用/)
  await change('does-not-exist', 'enable', { status: 404 })
  await change('legacy-bundle', 'disable', { headers: { origin: 'https://other.example' }, status: 403 })
  const method = await request(`${api}/legacy-bundle/disable`)
  assert.equal(method.status, 405)
  assert.equal(method.headers.get('allow'), 'POST')
  const invalid = await request(`${api}/legacy-bundle/restart`, { method: 'POST' })
  assert.equal(invalid.status, 404)
  assert.equal((await invalid.json()).code, 404)
  assert.equal(row(await list(), 'legacy-bundle').status, 'running')
  assert.equal((await request('/twin/plugins')).status, 200)
})

test('启停串行保护，卸载未完成时只允许读状态', async t => {
  const { ctx, list, change } = await open(t)
  const disposing = Promise.withResolvers()
  const complete = Promise.withResolvers()
  await ctx.plugin({ name: 'dsh-tunnel-image-adjustments', apply: scope => {
    scope.effect(() => async () => {
      disposing.resolve()
      await complete.promise
    })
  } }).await()
  const first = change('image-adjustments', 'disable')
  try {
    await disposing.promise
    assert.equal(row(await list(), 'image-adjustments').status, 'stopping')
    assert.match((await change('dialogue-workbench', 'enable', { status: 409 })).message, /正在执行/)
  } finally {
    complete.resolve()
    await first
  }
  assert.equal(row(await list(), 'image-adjustments').status, 'disabled')
})

test('专属详情跨装配次序共享，逐段覆盖并随提供方启停恢复', async t => {
  const ctx = new Context()
  const id = 'dictionaries'
  const topology = '<figure>专属架构拓扑</figure>'
  const architecture = '<figure>专属功能架构图</figure>'
  const specs = { description: '专属 Profile 说明', fields: [{ key: 'stateFile', description: '字典状态路径' }] }
  const event = { timestamp: '2026-01-01T00:00:00Z', level: 'info', message: '字典已加载' }
  let clearCount = 0
  await ctx.plugin({
    name: 'dsh-tunnel-dictionaries',
    apply(scope) {
      const registry = ensurePluginDetailRegistry(scope)
      const events = [event]
      scope.effect(() => registry.register({
        pluginId: id,
        topology: () => topology,
        architecture: async () => architecture,
        profileConfigSpecs: () => specs,
        runtimeConfig: () => ({ panelModuleUrl: '/twin/dictionaries/config.js', values: { enabled: true, token: 'fixture' } }),
        diagnostics: () => ({ summary: `${events.length} 条事件`, events }),
        async clearDiagnostics() {
          await Promise.resolve()
          clearCount++
          events.length = 0
        },
      }))
    },
  }, { stateFile: 'profile-fixture.json' }).await()

  const registry = ctx.get(pluginDetailRegistryService)
  assert.equal(ensurePluginDetailRegistry(ctx.isolate(pluginDetailRegistryService)), registry)
  const { managerFiber, detail, clear, change, request } = await open(t, ctx)
  assert.throws(() => registry.register({ pluginId: id }), /详情已登记/)
  const { data: view } = await detail(id)
  assert.equal(view.topology, topology)
  assert.equal(view.architecture, architecture)
  assert.deepEqual(view.profileConfigSpecs, specs)
  assert.deepEqual(view.runtimeConfig, {
    profileSource: 'fiber', profileValues: { stateFile: 'profile-fixture.json' },
    panelModuleUrl: '/twin/dictionaries/config.js', values: { enabled: true, token: '[已脱敏]' },
  })
  assert.equal(view.diagnostics.canClear, true)
  assert.equal(view.diagnostics.fiber.state, 'running')
  assert.deepEqual(view.diagnostics.events, [event])

  await clear(id, { headers: { origin: 'https://other.example' }, status: 403 })
  await clear(id, { headers: { 'sec-fetch-site': 'same-site' }, status: 403 })
  const wrongMethod = await request(`${api}/${id}/diagnostics/clear`)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
  assert.equal(clearCount, 0)
  const { data: cleared } = await clear(id, { headers: { origin: new URL(wrongMethod.url).origin } })
  assert.equal(clearCount, 1)
  assert.deepEqual(cleared.events, [])
  assert.equal(cleared.summary, '0 条事件')
  assert.deepEqual((await detail(id)).data.diagnostics, cleared)
  assert.match((await clear('plugin-manager', { status: 501 })).message, /不支持清空诊断/)
  assert.equal((await clear('unknown', { status: 404 })).data, null)

  await managerFiber.dispose()
  assert.equal(ctx.get(pluginDetailRegistryService), registry)
  assert.equal((await request(`${api}/${id}/detail`)).status, 404)
  await ctx.plugin(manager).await()
  assert.equal((await detail(id)).data.topology, topology)

  await change(id, 'disable')
  assert.equal(registry.get(id), undefined)
  const { data: fallback } = await detail(id)
  assert.equal(fallback.status, 'disabled')
  assert.match(fallback.topology, /架构拓扑/)
  assert.match(fallback.architecture, /功能架构图/)
  assert.equal(fallback.profileConfigSpecs.description, fallback.configuration)
  assert.equal(fallback.runtimeConfig.panelModuleUrl, undefined)
  assert.deepEqual(fallback.diagnostics.events, [])
  assert.equal(fallback.diagnostics.canClear, false)
  assert.match((await clear(id, { status: 409 })).message, /插件未运行/)
  await change(id, 'enable')
  assert.equal((await detail(id)).data.topology, topology)
  assert.deepEqual((await detail(id)).data.diagnostics.events, [event])
})

test('管理入口先装配时，可按需登记和单独覆盖详情段', async t => {
  const { ctx, detail, clear } = await open(t)
  const id = 'image-adjustments'
  const registry = ctx.get(pluginDetailRegistryService)
  const topology = '<figure>部分覆盖</figure>'
  const unregister = registry.register({ pluginId: id, topology: () => topology, clearDiagnostics() {
    assert.fail('未装配的插件不可清空')
  } })
  const { data: partial } = await detail(id)
  assert.equal(partial.topology, topology)
  assert.match(partial.architecture, /功能架构图/)
  assert.equal(partial.diagnostics.canClear, false)
  await clear(id, { status: 409 })
  unregister()
  const unregisterNext = registry.register({ pluginId: id, topology: () => '<figure>新提供方</figure>' })
  unregister()
  assert.equal((await detail(id)).data.topology, '<figure>新提供方</figure>')
  unregisterNext()
  assert.match((await detail(id)).data.topology, /架构拓扑/)
})

test('详情仅返回受控的 Profile JSON，隐藏凭据且请求期不读凭据文件或同步读文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-plugin-manager-profile-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { ctx, detail, clear } = await open(t)
  const storageConfigFile = join(directory, 'storage-fixture.json')
  await writeFile(storageConfigFile, '{"password":"credential-file-marker"}')
  const fiber = await ctx.plugin({ name: 'dsh-tunnel-dictionaries', apply() {} }, { ignoredValue: 'validated-fixture' }).await()
  let accessorCalls = 0
  const config = {
    storageConfigFile, title: '普通配置', enabled: true, attempts: 3, empty: null,
    storage: [{ PASSWORD: 'password-marker', api_key: 'key-marker', sessionToken: 'token-marker' }],
    userSecret: 'secret-marker', key: 'private-marker', credential: { file: 'credential-marker' }, dsn: 'dsn-marker',
    'connection.String': 'connection-marker', databaseUrl: 'db-marker', runnerUrl: 'https://name:auth-marker@example.org/run',
    callbackUrl: 'https://example.org/callback?token=query-marker', certificate: 'x'.repeat(513),
    span: Array(65).fill(1), date: new Date(), big: 1n, nan: NaN, fn() {}, symbol: Symbol('x'),
    proxy: new Proxy({}, { ownKeys() { accessorCalls++; return [] } }),
    get getter() { accessorCalls++; return 'getter-marker' },
    toJSON() { accessorCalls++; return { password: 'toJSON-marker' } },
  }
  config.circular = config
  Object.defineProperty(fiber, 'rawConfig', { value: config })
  const unregister = ctx.get(pluginDetailRegistryService).register({ pluginId: 'dictionaries', clearDiagnostics() {} })
  t.after(unregister)
  const syncRead = fs.readFileSync
  const asyncRead = fs.promises.readFile
  let syncReads = 0
  let credentialReads = 0
  fs.readFileSync = () => { syncReads++; throw new Error('请求期同步读文件') }
  fs.promises.readFile = (path, ...args) => {
    if (String(path) === storageConfigFile) credentialReads++
    return asyncRead(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    const { data: view } = await detail('dictionaries')
    const { profileSource, profileValues } = view.runtimeConfig
    const mask = '[已脱敏]'
    assert.equal(profileSource, 'fiber')
    assert.deepEqual(profileValues, {
      storageConfigFile, title: '普通配置', enabled: true, attempts: 3, empty: null,
      storage: [{ PASSWORD: mask, api_key: mask, sessionToken: mask }],
      userSecret: mask, key: mask, credential: mask, dsn: mask, 'connection.String': mask, databaseUrl: mask,
      runnerUrl: mask, callbackUrl: mask, certificate: mask, span: mask, date: mask, big: mask, nan: mask,
      fn: mask, symbol: mask, proxy: mask, getter: mask, toJSON: mask, circular: mask,
    })
    assert.doesNotMatch(JSON.stringify(view), /-marker|validated-fixture/)
    await clear('dictionaries')
    assert.equal(accessorCalls, 0)
    assert.equal(syncReads, 0)
    assert.equal(credentialReads, 0)
  } finally {
    fs.readFileSync = syncRead
    fs.promises.readFile = asyncRead
    syncBuiltinESMExports()
  }
})

test('默认配置插件可首次启用，页面、资源和启停接口的请求不同步读文件', async t => {
  const home = await mkdtemp(join(tmpdir(), 'tunnel-plugin-manager-defaults-'))
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })
  const { ctx, list, change, request, detail, clear } = await open(t)
  const originalRead = fs.readFileSync
  let syncReads = 0
  fs.readFileSync = () => { syncReads++; throw new Error('请求期同步读文件') }
  syncBuiltinESMExports()
  try {
    for (const path of ['/twin/plugins', '/twin/plugins/assets/plugin-manager.js', '/twin/plugins/assets/plugin-manager.css']) {
      const response = await request(path)
      assert.equal(response.status, 200)
      assert.ok((await response.text()).length > 0)
    }
    for (const id of ['image-adjustments', 'vegetation', 'dialogue-workbench', 'dictionaries']) {
      assert.equal(row(await list(), id).status, 'unassembled')
      const { data } = await change(id, 'enable')
      assert.equal(row(data, id).status, 'running')
      const { data: stopped } = await change(id, 'disable')
      assert.equal(row(stopped, id).status, 'disabled')
    }
    assert.equal(row((await change('vegetation', 'enable')).data, 'vegetation').status, 'running')
    assert.equal((await request('/twin/api/vegetation/vocabulary')).status, 200)

    const id = 'viewport-interaction'
    const metadata = row(await list(), id)
    assert.equal(metadata.status, 'unassembled')
    assert.deepEqual(metadata.pages, [])
    const { data: fallback } = await detail(id)
    assert.doesNotMatch(fallback.topology, /viewport-interaction-contract/)
    assert.equal(fallback.runtimeConfig.panelModuleUrl, undefined)
    assert.equal((await request(viewportInteractionConfigModuleUrl)).status, 404)
    assert.equal(row((await change(id, 'enable')).data, id).status, 'running')
    assert.ok((await stat(join(home, 'data', 'viewport-interaction.sqlite'))).isFile())
    const { data: view } = await detail(id)
    assert.match(view.topology, /data-node-id="viewport-interaction-contract"/)
    assert.match(view.architecture, /data-node-id="size-rule"/)
    assert.equal(view.runtimeConfig.panelModuleUrl, viewportInteractionConfigModuleUrl)
    assert.equal(view.diagnostics.canClear, true)
    const panel = await request(viewportInteractionConfigModuleUrl)
    assert.equal(panel.status, 200)
    assert.equal(panel.headers.get('content-type'), 'application/javascript; charset=utf-8')
    assert.equal(panel.headers.get('cache-control'), 'no-store')
    assert.match(await panel.text(), /mountPluginConfigPanel/)
    const telemetry = { level: 'warn', event: 'selection-fallback', containerId: 'scene-s0', slotId: 'screen-a', message: '回退到摆放实例。' }
    const report = await request(viewportInteractionPath + '/telemetry', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(telemetry),
    })
    assert.equal(report.status, 200)
    const { data: accepted } = await report.json()
    assert.deepEqual((await detail(id)).data.diagnostics.events, [accepted])
    assert.deepEqual((await clear(id)).data.events, [])
    assert.deepEqual((await (await request(viewportInteractionPath + '/telemetry')).json()).data, [])
    const initial = await ctx.get(viewportInteractionService).read()
    const saved = await request(viewportInteractionPath + '/instances/default', { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectRevision: initial.revision, config: { ...initial.config, mode: 'block' } }) })
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).data.revision, initial.revision + 1)
    assert.equal(row((await change(id, 'disable')).data, id).status, 'disabled')
    assert.equal(ctx.get(viewportInteractionService), undefined)
    assert.equal((await request(viewportInteractionPath)).status, 404)
    assert.equal((await request(viewportInteractionConfigModuleUrl)).status, 404)
    const { data: disabled } = await detail(id)
    assert.doesNotMatch(disabled.topology, /viewport-interaction-contract/)
    assert.doesNotMatch(disabled.architecture, /data-node-id="size-rule"/)
    assert.equal(disabled.runtimeConfig.panelModuleUrl, undefined)
    assert.equal(disabled.diagnostics.canClear, false)
    assert.deepEqual(disabled.diagnostics.events, [])
    assert.equal(row((await change(id, 'enable')).data, id).status, 'running')
    const restored = await request(viewportInteractionPath)
    assert.equal(restored.status, 200)
    assert.equal((await restored.json()).data.config.mode, 'block')
    assert.equal(syncReads, 0)
  } finally {
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  }
})

test('专属功能架构图的结构与代码锚点可核对，停用后恢复通用图', async t => {
  const ids = ['core', 'legacy-bundle', 'assets', 'formal-scene', 'scene-verification', 'environment',
    'image-adjustments', 'terrain', 'vegetation', 'dialogue-workbench', 'dictionaries', 'plugin-manager', 'storage-profiles']
  for (const id of ids) {
    const markup = architectureOf(id)
    assert.ok(markup, `${id} 缺少专属功能架构图`)
    const svg = /viewBox="0 0 (\d+) (\d+)"/.exec(markup)
    assert.ok(svg, `${id} 缺少 SVG 画布`)
    const [, width, height] = svg.map(Number)
    const nodes = [...markup.matchAll(/data-node-id="([^"]+)" data-status="([^"]+)"(?: data-source="([^"]+)")? transform="translate\((\d+) (\d+)\)"[\s\S]*?<rect width="(\d+)" height="(\d+)"/g)]
      .map(([, nodeId, status, source, x, y, w, h]) => ({ nodeId, status, source,
        bounds: [Number(x), Number(y), Number(w), Number(h)] }))
    const idsInGraph = new Set(nodes.map(node => node.nodeId))
    assert.equal(idsInGraph.size, nodes.length, `${id} 存在重复节点 ID`)
    assert.ok(nodes.length >= 8 && nodes.length <= 20, `${id} 节点数异常：${nodes.length}`)
    for (const node of nodes) {
      assert.ok(node.source, `${id}/${node.nodeId} 缺少代码锚点`)
      const [file, symbol] = node.source.split('#')
      assert.ok(symbol, `${id}/${node.nodeId} 锚点格式错误：${node.source}`)
      assert.ok(fs.existsSync(new URL('../' + file, import.meta.url)), `${id}/${node.nodeId} 锚点文件不存在：${file}`)
      assert.ok(await readFile(new URL('../' + file, import.meta.url), 'utf8').then(code => code.includes(symbol)),
        `${id}/${node.nodeId} 锚点标识符不在文件中：${node.source}`)
      const [x, y, w, h] = node.bounds
      assert.ok(x >= 0 && y >= 0 && x + w <= width && y + h <= height, `${id}/${node.nodeId} 节点越界`)
    }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const [ax, ay, aw, ah] = nodes[i].bounds
        const [bx, by, bw, bh] = nodes[j].bounds
        assert.ok(ax + aw <= bx || bx + bw <= ax || ay + ah <= by || by + bh <= ay,
          `${id} 节点重叠：${nodes[i].nodeId} / ${nodes[j].nodeId}`)
      }
    }
    const edges = [...markup.matchAll(/data-from="([^"]+)" data-to="([^"]+)"/g)]
    assert.ok(edges.length >= 8, `${id} 连线过少`)
    for (const [, from, to] of edges) {
      assert.ok(idsInGraph.has(from) && idsInGraph.has(to), `${id} 连线端点不存在：${from} → ${to}`)
    }
    const groups = (markup.match(/<g class="diagram-group"/g) ?? []).length
    const heads = (markup.match(/class="diagram-group-head"/g) ?? []).length
    assert.ok(groups > 0 && heads === groups, `${id} 分组标题条数量不符：${heads}/${groups}`)
  }
  assert.equal(architectureOf('seedthree-renderer'), undefined)
  const { change, detail } = await open(t)
  await change('dictionaries', 'enable')
  const { data: running } = await detail('dictionaries')
  assert.match(running.architecture, /data-source="src\/dictionaries-plugin\.ts#apply"/)
  await change('dictionaries', 'disable')
  const { data: stopped } = await detail('dictionaries')
  assert.match(stopped.architecture, /data-node-id="dependency:webServer"/)
  assert.match(stopped.architecture, /data-node-id="api:\/twin\/api\/dictionaries"/)
})

test('详情图样式保留分组框与标题条规则，没有无主声明块', async () => {
  const css = await readFile(new URL('../web/plugin-manager.css', import.meta.url), 'utf8')
  assert.match(css, /\.plugin-detail-diagram \.diagram-group rect \{/)
  assert.match(css, /\.plugin-detail-diagram \.diagram-group-head \{/)
  assert.doesNotMatch(css, /\n\n\n\s+[a-z-]+: /, '存在无主声明块')
})

test('地形通过插件管理 bootstrap 启停并提供配置详情，停用后释放全部资源', async t => {
  const home = await mkdtemp(join(tmpdir(), 'terrain-plugin-manager-home-'))
  const previousHome = process.env.DSH_HOME
  const previousConfig = process.env.DSH_TUNNEL_STORAGE_CONFIG
  delete process.env.DSH_TUNNEL_STORAGE_CONFIG
  if (process.env.TERRAIN_TEST_STORAGE_CONFIG) {
    await writeFile(join(home, 'storage-config.json'), await readFile(process.env.TERRAIN_TEST_STORAGE_CONFIG), { mode: 0o600 })
  }
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousConfig !== undefined) process.env.DSH_TUNNEL_STORAGE_CONFIG = previousConfig
    await rm(home, { recursive: true, force: true })
  })
  const { ctx, list, detail, change, clear, request } = await open(t)
  const initial = await list()
  assert.equal(row(initial, 'terrain').status, 'unassembled')
  assert.equal((await request('/twin/api/terrain')).status, 404)
  assert.equal((await request('/twin/terrain/assets/container-panel.js')).status, 404)
  assert.equal((await request('/twin/terrain/assets/config-panel.js')).status, 404)

  const { data: enabled } = await change('terrain', 'enable')
  assert.equal(row(enabled, 'terrain').status, 'running')
  assert.equal(row(enabled, 'terrain').multiInstance, true)
  assert.equal((await request('/twin/terrain/assets/container-panel.js')).status, 200)
  assert.equal((await request('/twin/api/terrain')).status, 200)
  assert.equal((await request('/twin/terrain/assets/config-panel.js')).status, 200)
  assert.equal((await request('/twin/terrain/assets/viewport-extension.js')).status, 200)
  const view = (await detail('terrain')).data
  assert.equal(view.status, 'running')
  assert.equal(view.runtimeConfig.panelModuleUrl, '/twin/terrain/assets/config-panel.js')
  assert.match(view.topology, /地形/)
  for (const anchor of ['src/terrain-plugin.ts#directory', 'src/terrain-store.ts#updateInstance',
    'web/terrain/container-panel.js#mountContainerConfigPanel']) assert.ok(view.architecture.includes(anchor))
  assert.match(view.architecture, /实时目录服务/)
  assert.match(view.architecture, /四张表/)
  assert.equal(view.diagnostics.canClear, true)
  assert.ok(view.diagnostics.summary.includes(process.env.TERRAIN_TEST_STORAGE_CONFIG ? 'PostgreSQL + MinIO' : 'SQLite'))
  assert.deepEqual(view.diagnostics.events, [])

  const origin = new URL((await request('/twin/plugins')).url).origin
  await request('/twin/api/terrain/telemetry', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ level: 'info', message: 'manager lifecycle probe' }) })
  assert.equal((await detail('terrain')).data.diagnostics.events.length, 1)
  await clear('terrain', { headers: { origin } })
  assert.deepEqual((await detail('terrain')).data.diagnostics.events, [])

  await change('terrain', 'disable')
  assert.equal(row(await list(), 'terrain').status, 'disabled')
  assert.equal((await request('/twin/api/terrain')).status, 404)
  assert.equal((await request('/twin/terrain/assets/container-panel.js')).status, 404)
  assert.equal((await request('/twin/terrain/assets/config-panel.js')).status, 404)
  assert.equal((await detail('terrain')).data.runtimeConfig.panelModuleUrl, undefined)
  assert.equal((await detail('terrain')).data.diagnostics.canClear, false)
  await change('terrain', 'enable')
  assert.equal(row(await list(), 'terrain').status, 'running')
  assert.equal((await request('/twin/api/terrain')).status, 200)
})
