import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import * as assets from 'dsh-tunnel-view/assets'
import { formalContainerDirectoryService } from 'dsh-tunnel-view/formal-scene-contract'
import { pluginDetailRegistryService } from 'dsh-tunnel-view/plugin-detail-contract'
import * as plugin from 'dsh-tunnel-view/viewport-interaction'
import { openFormalSceneStore } from '../dist/formal-scene-store.js'
import {
  defaultViewportInteractionConfig,
  parseViewportInteractionConfig,
  resolveViewportInteractionConfig,
  viewportPickRuleKey,
} from '../dist/viewport-interaction-rules.js'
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
  const { ctx, routes, request, exchange } = await open(t)
  assert.equal((await exchange()).status, 404)
  assert.equal(ctx.get(viewportInteractionService), undefined)

  const config = { stateFile: ':memory:' }
  const fibers = [ctx.plugin(plugin, config), ctx.plugin(plugin, config)]
  const mounted = await Promise.allSettled(fibers.map(fiber => fiber.await()))
  assert.equal(mounted.filter(result => result.status === 'fulfilled').length, 1)
  assert.match(mounted.find(result => result.status === 'rejected').reason.message, /请勿重复挂载/)
  assert.equal(routes.size, 5)

  const wrongMethod = await exchange('/bindings/missing', 'POST')
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'GET, PUT, DELETE')
  assert.equal(wrongMethod.headers.get('cache-control'), 'no-store')

  const { containers, ...snapshot } = await request()
  assert.deepEqual(containers, [])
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
    scope.provide(formalContainerDirectoryService, { listContainers: async () => [{ id: 'online', name: '在线容器' }], hasContainer: async id => id === 'online' })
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

test('全局策略和覆盖迁移为独立实例，保存并发冲突与绑定修订互相隔离', async t => {
  const stateFile = join(await tempDir(t),'legacy.sqlite')
  const { ctx,request,exchange } = await open(t)
  const probe = await open(t)
  await probe.ctx.plugin(plugin,{ stateFile: ':memory:' }).await()
  const policy = (await probe.request()).config
  const old = new DatabaseSync(stateFile)
  old.exec('CREATE TABLE viewport_interaction_config (id INTEGER PRIMARY KEY, revision INTEGER, body TEXT)')
  old.prepare('INSERT INTO viewport_interaction_config VALUES (1,7,?)').run(JSON.stringify({ ...policy,mode: 'block',
    containerOverrides: { a: { selectionGranularity: 'segment',focusEnabled: false },b: { maxDistance: 250 } } }))
  old.close()
  ctx.provide(formalContainerDirectoryService,{ listContainers: async () => [{ id: 'a',name: 'A' }], hasContainer: async id => id === 'a' })
  const fiber = ctx.plugin(plugin,{ stateFile })
  await fiber.await()
  const service = ctx.get(viewportInteractionService)
  assert.equal((await service.read()).config.mode,'block')
  assert.equal((await service.read('a')).config.selectionGranularity,'segment')
  assert.equal((await service.read('a')).config.focus.enabled,false)
  assert.equal((await service.read('b')).config.focus.maxDistance,250)
  const instances = await request('/instances')
  const row = instances.find(row => row.config.selectionGranularity === 'segment')
  // 实例附带引用容器清单；默认实例受保护，不可删除。
  assert.deepEqual(instances.find(item => item.id === 'default').containerIds, [])
  assert.deepEqual(row.containerIds, ['a'])
  await request('/instances/default', 'DELETE', { expectRevision: instances.find(item => item.id === 'default').revision }, 409)
  const path = '/instances/' + row.id
  const draft = { expectRevision: row.revision,config: { ...row.config,rules: [{ kind: 'model',id: 42 }] } }
  const responses = await Promise.all([exchange(path,'PUT',draft),exchange(path,'PUT',draft)])
  assert.deepEqual(responses.map(r => r.status).sort(),[200,409])
  assert.deepEqual((await service.read('a')).config.rules,draft.config.rules)
  const refreshed = await request()
  assert.ok(refreshed.revision > 7)
  // Reproduce the previous board's refresh path, which only knows config.containerOverrides.
  const legacy = parseViewportInteractionConfig(refreshed.config)
  assert.deepEqual(legacy.containerOverrides, { a: { selectionGranularity: 'segment', focusEnabled: false }, b: { maxDistance: 250 } })
  assert.equal(resolveViewportInteractionConfig(legacy, 'a').mode, 'block')
  assert.equal(resolveViewportInteractionConfig(legacy, 'a').selectionGranularity, 'segment')
  assert.equal(resolveViewportInteractionConfig(legacy, 'a').focus.enabled, false)
  assert.equal(resolveViewportInteractionConfig(legacy, 'b').focus.maxDistance, 250)
  assert.deepEqual(refreshed.containerConfigs.a.rules, draft.config.rules)
  const current = await request(path)
  await request(path,'DELETE',{ expectRevision: current.revision },409)
  await request('/orphans/cleanup','POST',{})
  assert.deepEqual(await request('/orphans'),[])
  const slot = ctx.get('tunnelContainerConfig').list()[0]
  assert.equal(await slot.describeContainerBinding('a'),row.name)
  await slot.cleanupContainerBinding('a')
  await slot.cleanupContainerBinding('a')
  await request(path,'DELETE',{ expectRevision: current.revision })
  await fiber.dispose()
  await ctx.plugin(plugin,{ stateFile }).await()
  assert.deepEqual((await request('/bindings/a')).binding,null)
})

test('导入带空格的容器 ID 时，新旧大屏都能读取根快照并保留各自可用的策略', async t => {
  const catalog = JSON.parse(await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url), 'utf8'))
  const padded = ' old-cell '
  const ordinary = catalog.containers[0].id
  catalog.containers.push({ ...catalog.containers[0], id: padded })
  const catalogFile = join(await tempDir(t), 'catalog.json')
  await writeFile(catalogFile, JSON.stringify(catalog))
  const formal = await openFormalSceneStore({ catalogFile, stateFile: ':memory:' }, () => undefined)
  t.after(() => formal.close())
  const { ctx, request } = await open(t)
  ctx.provide(formalContainerDirectoryService, { listContainers: formal.listContainers, hasContainer: formal.hasContainer })
  await ctx.plugin(plugin, { stateFile: ':memory:' }).await()

  const { config } = await request()
  const instance = await request('/instances', 'POST', { name: '按段选择', config: { ...config, selectionGranularity: 'segment' } })
  for (const id of [ordinary, padded]) {
    const saved = await request('/bindings/' + encodeURIComponent(id), 'PUT', { instanceId: instance.id, enabled: true, expectRevision: 0 })
    assert.equal(saved.containerId, id)
  }
  const snapshot = await request()
  const legacy = parseViewportInteractionConfig(snapshot.config)
  assert.deepEqual(legacy.containerOverrides, { [ordinary]: { selectionGranularity: 'segment' } })
  assert.equal(resolveViewportInteractionConfig(legacy, ordinary).selectionGranularity, 'segment')
  assert.equal(resolveViewportInteractionConfig(legacy, padded).selectionGranularity, config.selectionGranularity)
  assert.deepEqual(snapshot.containerConfigs, { [ordinary]: instance.config, [padded]: instance.config })
  assert.equal(parseViewportInteractionConfig(snapshot.containerConfigs[padded]).selectionGranularity, 'segment')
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

// 极简 DOM 桩：按属性记录状态、用事件表驱动交互，select 的选项即子节点。
function stub(tag, props) {
  const listeners = new Map()
  let value = ''
  return Object.assign({
    children: [], dataset: {}, hidden: false, disabled: false, checked: false, textContent: '',
    get value() { return value },
    set value(next) { value = String(next) },
    append(...nodes) { this.children.push(...nodes) },
    // 真实 select 重建选项后默认选中第一项。
    replaceChildren(...nodes) { this.children = nodes; if (tag === 'select') value = nodes[0]?.value ?? '' },
    setAttribute() {}, focus() {},
    addEventListener(type, handler) { listeners.set(type, handler) },
    async fire(type, event = {}) {
      const payload = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, ...event }
      await listeners.get(type)?.(payload)
      return payload.defaultPrevented
    },
  }, props)
}

test('拾取规则候选区按名称或 #ID 实时筛选，切换类别清空搜索词，未命中与离线各有提示', async t => {
  const panel = await readFile(new URL('../web/viewport-interaction/config-panel.js', import.meta.url), 'utf8')
  // 对象类别、策略对象与添加规则沿用原有名称与 name，E2E 选择器不受影响。
  const markup = panel.match(/const markup = `([\s\S]*?)`/)[1]
  for (const control of [
    '<label class="field">对象类别<select name="ruleKind">',
    '<label class="field">策略对象<select name="ruleId"></select></label>',
    '<button type="button" class="btn" data-add-rule>添加规则</button>',
    '<input type="search" class="candidate-search" data-rule-search aria-label="筛选策略对象" placeholder="按名称或 #ID 筛选…">',
  ]) assert.ok(markup.includes(control), control)

  const source = panel.replace(/^import .*$/gm, '').replace('export function', 'function')
    .replaceAll('import.meta.url', "'http://localhost/'")
  let available = true
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ code: 0, data: { assetsAvailable: available,
    metaModels: [{ id: 12, name: 'Jet Fan' }, { id: 120, name: '射流风机' }, { id: 7, name: '左洞门' }],
    models: [{ id: 3, name: '主模型' }], placements: [] } }) }))
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)) }
  async function mount() {
    const found = new Map()
    const lazy = (key, tag) => { if (!found.has(key)) found.set(key, stub(tag)); return found.get(key) }
    const form = Object.assign(stub('form'), {
      querySelector: selector => lazy(selector, 'div'),
      elements: { namedItem: name => lazy(name, name === 'ruleKind' || name === 'ruleId' ? 'select' : 'input') },
    })
    const template = Object.assign(stub('template'), { content: { firstElementChild: form } })
    // 真实下拉默认选中第一个选项「元模型」。
    found.set('ruleKind', Object.assign(stub('select'), { value: 'meta-model' }))
    const { mountEditor } = runInNewContext(source + '\n;({ mountEditor })', {
      document: { createElement: tag => tag === 'template' ? template : stub(tag) }, URL,
      Option: class { constructor(text, value) { this.textContent = text; this.value = value } },
      fetch: (...args) => globalThis.fetch(...args), viewportInteractionPath,
      parseViewportInteractionConfig, defaultViewportInteractionConfig, viewportPickRuleKey,
    })
    await mountEditor(stub('div'), { id: 'default', revision: 1, config: defaultViewportInteractionConfig() },
      new AbortController().signal, () => {})
    await settle()
    return found
  }
  const found = await mount()
  const search = found.get('[data-rule-search]'), kind = found.get('ruleKind'), target = found.get('ruleId')
  const add = found.get('[data-add-rule]')
  const options = () => target.children.map(option => option.textContent)
  assert.deepEqual(options(), ['请选择策略对象', 'Jet Fan · #12', '射流风机 · #120', '左洞门 · #7'])
  // 名称与 #ID 均为大小写不敏感的子串匹配，搜索词首尾空白不计。
  search.value = ' jet '
  await search.fire('input')
  assert.deepEqual(options(), ['请选择策略对象', 'Jet Fan · #12'])
  search.value = '#12'
  await search.fire('input')
  assert.deepEqual(options(), ['请选择策略对象', 'Jet Fan · #12', '射流风机 · #120'])
  search.value = '#99'
  await search.fire('input')
  assert.deepEqual([options(), add.disabled], [['没有匹配的候选'], true])
  // 切换对象类别时清空搜索词。
  kind.value = 'model'
  await kind.fire('change')
  assert.deepEqual([search.value, options()], ['', ['请选择策略对象', '主模型 · #3']])
  // 回车不触发表单提交。
  search.value = '主'
  await search.fire('input')
  assert.equal(await search.fire('keydown', { key: 'Enter' }), true)
  // 添加后该候选在当前搜索词下即时移除，其余命中保留。
  kind.value = 'meta-model'
  await kind.fire('change')
  search.value = '#12'
  await search.fire('input')
  target.value = '12'
  await target.fire('change')
  assert.equal(add.disabled, false)
  await add.fire('click')
  assert.deepEqual([found.get('.rules-table tbody').children[0].dataset.ruleKey, options(), search.value],
    [viewportPickRuleKey({ kind: 'meta-model', id: 12 }), ['请选择策略对象', '射流风机 · #120'], '#12'])
  // 资产离线时没有候选可筛，搜索框随下拉一并禁用，仍提示离线而不是未命中。
  available = false
  const offline = await mount()
  assert.deepEqual([offline.get('[data-rule-search]').disabled, offline.get('ruleId').children.map(option => option.textContent),
    offline.get('[data-candidate-status]').textContent],
  [true, ['暂无候选'], '资产插件离线。仍可查看和删除已有规则。'])
})
