import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import * as interactionRules from '../dist/viewport-interaction-rules.js'
import * as formal from 'dsh-tunnel-view/formal-scene'
import { sceneSlotContributorService } from 'dsh-tunnel-view/slot-contributor-contract'
import { ensureSceneSlotContributorRegistry, resolveSceneSlotContributors } from '../dist/slot-contributor-registry.js'

test('根登记表防重、注销可重入，批量解析隔离同步异常与异步拒绝', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = ensureSceneSlotContributorRegistry(ctx)
  const entry = { key: 'working', reloadMode: 'hot-update', resolveForLayout: async () => ({ byContainer: { a: { data: 42 } } }) }
  const remove = registry.register(entry)
  assert.equal(ensureSceneSlotContributorRegistry(ctx.extend()), registry)
  assert.throws(() => registry.register(entry), /working/)
  remove()
  registry.register(entry)
  remove()
  assert.deepEqual(registry.list(), [entry])
  for (const [key, resolveForLayout] of [
    ['throws', () => { throw Error('failed') }], ['rejects', async () => { throw Error('unavailable') }],
  ]) registry.register({ ...entry, key, resolveForLayout })
  const [working, ...failures] = await resolveSceneSlotContributors(registry, ['a', 'b'])
  assert.equal(working.byContainer.a.data, 42)
  for (const failure of failures) for (const id of ['a', 'b']) {
    assert.match(failure.byContainer[id].issues[0].message, new RegExp(failure.key))
  }
})

test('正式大屏装配从公开贡献服务读取能力', async () => {
  const source = await readFile(new URL('../src/formal-scene.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\b(?:terrainService|imageAdjustmentsService|viewportInteractionService)\b/)
  const board = source.slice(source.indexOf("'/twin/api/formal-scene', async request"))
  assert.match(board, /ctx\.get\(sceneSlotContributorService, false\)/)
  assert.doesNotMatch(board, /environmentOf\(|ctx\.get\((?:environmentService|['"]tunnel(?:Terrain|ImageAdjustments|ViewportInteraction|SceneEnvironment))/)
})

// Run the shipped board controller against the in-process API. The viewport double owns
// a canvas and a mutable camera so a remount or camera reset is independently observable.
async function boardBrowser(read, metadata, options = {}) {
  class Element extends EventTarget {
    dataset = {}
    children = []
    nodes = new Map()
    append(node) { this.insertBefore(node, null) }
    insertBefore(node, before) {
      const index = before === null ? this.children.length : this.children.indexOf(before)
      assert.ok(index >= 0)
      this.children.splice(index, 0, node)
      node.parentElement = this
    }
    remove() {
      const siblings = this.parentElement.children
      siblings.splice(siblings.indexOf(this), 1)
    }
    add(node) { this.append(node) }
    replaceChildren() { this.children = [] }
    querySelector(selector) {
      if (!this.nodes.has(selector)) this.nodes.set(selector, new Element())
      return this.nodes.get(selector)
    }
    setAttribute() {}
    cloneNode() { return new Element() }
  }
  const document = new Element()
  document.createElement = () => new Element()
  document.getElementById = id => document.querySelector('#' + id)
  document.getElementById('formal-slot').content = { firstElementChild: new Element() }
  const window = new EventTarget()
  const channels = new Map()
  const instances = []
  let reads = 0
  const globals = {
    document, location: { pathname: '/twin/scene-overview', href: 'http://local/twin/scene-overview', origin: 'http://local' }, URL, AbortController, AbortSignal, CustomEvent,
    addEventListener: window.addEventListener.bind(window), Option: Element, console,
    ResizeObserver: class { observe() {} disconnect() {} },
    BroadcastChannel: class extends BroadcastChannel {
      constructor(name) { super(name); assert.ok(!channels.has(name)); channels.set(name, this) }
      close() { super.close(); channels.delete(this.name) }
    },
    fetch: async path => {
      if (path.endsWith('/contributors')) return Response.json({ contributors: await metadata })
      if (!path.includes('formal-scene?')) return options.fetch(path)
      reads++
      return Response.json(await read())
    },
    formalSpaceChannel: 'spaces', formalFocusChannel: 'focus', URLSearchParams, connectViewportClient() {}, setInterval, clearInterval,
    viewportInteractionPath: '/twin/api/viewport-interaction', ...interactionRules,
    createBufferLoader: () => ({ clear() {} }),
    createSceneContainerInstance(host, spec) {
      const viewport = { spec, image: [], interaction: [], buffer: {},
        setInteraction(policy) { this.interaction.push(policy) },
        setImageAdjustments(settings) { this.image.push(settings) },
        setModelExtension() { return false },
        canvas: host.querySelector('canvas'), camera: spec.baseline.camera?.position ?? [0, 0, 0],
        currentCamera() { return structuredClone(this.camera) },
        setCamera(pose) { this.camera = structuredClone(pose) },
        canSelect(ids) { return options.canSelect ? options.canSelect(spec, ids) : true },
        async applySelection(action, ids) { return options.onSelection ? options.onSelection(spec, action, ids) : { status: 'applied', placementIds: ids, drawnPlacementIds: ids } },
        interruptInteraction() {},
        async mount() { await options.onMount?.(spec); return { failures: [] } },
        dispose() { this.disposed = true; this.buffer.disposed = true } }
      instances.push(viewport)
      return viewport
    },
  }
  const source = await readFile(new URL('../web/formal-scene.js', import.meta.url), 'utf8')
  const imageModule = await readFile(new URL('../web/formal-image-settings.js', import.meta.url), 'utf8')
  const interactionModule = await readFile(new URL('../web/viewport-extension.js', import.meta.url), 'utf8')
  Object.assign(globals, runInNewContext(imageModule.replaceAll('export function', 'function') +
    '\n;({imageSettingsFor, watchImageSettings})', globals))
  globals.importInteraction = async url => {
    options.onImport?.(url)
    return runInNewContext('(() => {\n' + interactionModule.replace(/^import [^']*'[^']+'$/gm, '').replace('export function', 'function') +
      '\nreturn {watchViewportInteraction}})()', globals)
  }
  runInNewContext(source.replace('import(url.href)', 'importInteraction(url.href)').replace(/^import .*$/gm, '').replace('export async function', 'async function'), globals)
  async function settle(expectedReads) {
    for (let i = 0; i < 200 && reads < expectedReads; i++) await setImmediate()
    await setImmediate()
    assert.equal(reads, expectedReads)
  }
  return { instances, channels, document, window, settle }
}

test('外部热更新与重建贡献者经真实布局路由进入大屏，并按声明响应广播与前台核对', async t => {
  const ctx = new Context(), routes = new Map()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide('tunnelSceneAssets', { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) })
  await ctx.plugin(formal, { stateFile: ':memory:' }).await()
  const states = { color: 1, mesh: 10 }
  const modes = { color: 'hot-update', mesh: 'rebuild-slot' }
  const metadata = Object.entries(modes).map(([key, reloadMode]) => ({ key, reloadMode, broadcastChannel: key + '-updates' }))
  for (const entry of metadata) {
    const { key } = entry
    ctx.get(sceneSlotContributorService).register({ ...entry, async resolveForLayout(ids, context) {
      assert.deepEqual(ids, ['scene-s0'])
      assert.ok(context.containers.get(ids[0]).generation)
      const data = states[key]
      return { layoutState: data, byContainer: { [ids[0]]: { data, extensionModuleUrl: '/' + key + '.js',
        assets: { [key]: { bytes: 24, url: '/' + key } }, geometries: [{ assetKey: key, modelId: 1, versionId: 1 }],
        issues: [{ message: key + '-diagnostic' }] } } }
    } })
  }
  const read = async () => {
    const path = '/twin/api/formal-scene'
    const response = await routes.get(path).resource(new Request('http://local' + path + '?layout=layout-overview'))
    assert.equal(response.status, 200)
    return response.json()
  }
  const board = await read(), [slot] = board.slots
  for (const [index, entry] of metadata.entries()) {
    const { key } = entry
    assert.deepEqual(board.contributors[index], { ...entry, layoutState: states[key] })
    assert.match(slot.contributions[key].fingerprint, /^[0-9a-f]{64}$/)
    assert.deepEqual(slot.contributions[key], { fingerprint: slot.contributions[key].fingerprint, data: states[key], extensionModuleUrl: '/' + key + '.js' })
    assert.deepEqual(board.assets[key], { bytes: 24, url: '/' + key })
    assert.ok(slot.geometries.some(g => g.assetKey === key))
    assert.ok(slot.issues.some(row => row.message === key + '-diagnostic'))
  }

  const browser = await boardBrowser(read, metadata)
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  const [first] = browser.instances
  first.camera = [1, 2, 3]
  const canvas = first.canvas
  const part = browser.document.getElementById('formal-board').children[0]
  const event = new Promise(resolve => part.addEventListener('slot-contribution', resolve, { once: true }))
  states.color++
  browser.channels.get('color-updates').dispatchEvent(new Event('message'))
  await browser.settle(2)
  assert.equal((await event).detail.contribution.data, states.color)
  assert.deepEqual(browser.instances, [first])
  assert.equal(first.canvas, canvas)
  assert.deepEqual(first.camera, [1, 2, 3])
  browser.channels.get('mesh-updates').dispatchEvent(new Event('message'))
  await browser.settle(3)
  assert.equal(browser.instances.length, 1)
  states.mesh++
  browser.document.dispatchEvent(new Event('visibilitychange'))
  await browser.settle(4)
  assert.equal(browser.instances.length, 2)
  assert.equal(first.disposed, true)
  assert.notEqual(browser.instances[1].canvas, canvas)
  assert.deepEqual(browser.instances[1].camera, browser.instances[1].spec.baseline.camera?.position ?? [0, 0, 0])
  let modelId = 40
  const membership = browser.channels.get('tunnel-scene-contributors')
  const remove = ctx.get(sceneSlotContributorService).register({
    key: 'geometry-only', reloadMode: 'rebuild-slot', broadcastChannel: 'geometry-updates',
    async resolveForLayout(ids) {
      return { byContainer: { [ids[0]]: { geometries: [{ assetKey: 'mesh', modelId, versionId: 1 }] } } }
    },
  })
  membership.dispatchEvent(new Event('message'))
  await browser.settle(6)
  const before = browser.instances.at(-1)
  assert.equal(before.spec.geometries.at(-1).modelId, modelId)
  modelId++
  browser.channels.get('geometry-updates').dispatchEvent(new Event('message'))
  await browser.settle(7)
  const after = browser.instances.at(-1)
  assert.equal(before.disposed, true)
  assert.equal(after.spec.geometries.at(-1).modelId, modelId)
  assert.notEqual(before.spec.contributions['geometry-only'].fingerprint, after.spec.contributions['geometry-only'].fingerprint)
  remove()
  membership.dispatchEvent(new Event('message'))
  await browser.settle(8)
  assert.equal(browser.channels.has('geometry-updates'), false)
  assert.equal(browser.channels.get('tunnel-scene-contributors'), membership)
  browser.window.dispatchEvent(new Event('pagehide'))
  assert.equal(browser.channels.size, 0)
})

const modelContributor = { key: 'model', reloadMode: 'rebuild-slot', broadcastChannel: 'model-updates' }

function twoSlots(modelId, contributors = [modelContributor]) {
  const slots = [modelId, 2].map((id, index) => ({
    name: 'Slot ' + index, baseline: { container: { id: 'c' + index, generation: 'g1' }, slot: { id: 's' + index } },
    cameras: [{ name: 'Overview' }], geometries: [{ modelId: id, assetKey: 'mesh' }], issues: [],
    contributions: { model: { fingerprint: String(id) } },
  }))
  return { id: 'board', slots, assets: { mesh: { bytes: 12, url: '/mesh' } }, contributors }
}

function notify(browser, channel = 'tunnel-scene-contributors') {
  browser.channels.get(channel).dispatchEvent(new Event('message'))
}

test('新频道订阅前发布的模型在订阅后核对到最新版本', async t => {
  let snapshot = twoSlots(1, [])
  const release = Promise.withResolvers()
  const browser = await boardBrowser(async () => {
    const data = snapshot
    if (data.slots[0].geometries[0].modelId === 3) await release.promise
    return data
  }, [])
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  snapshot = twoSlots(3)
  notify(browser)
  await browser.settle(2)
  assert.equal(browser.channels.has('model-updates'), false)
  snapshot = twoSlots(4)
  const publisher = new BroadcastChannel('model-updates')
  publisher.postMessage('changed')
  publisher.close()
  release.resolve()
  await browser.settle(3)
  assert.equal(browser.instances.at(-1).spec.geometries[0].modelId, 4)
})

test('热贡献者仅变更诊断时就地更新列表并通知原视口', async t => {
  const ctx = new Context(), routes = new Map()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide('tunnelSceneAssets', { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) })
  await ctx.plugin(formal, { stateFile: ':memory:' }).await()
  ctx.get(sceneSlotContributorService).register({ key: 'environment', reloadMode: 'hot-update',
    resolveForLayout: async () => ({ byContainer: {} }) })
  let issues = [{ message: 'initial' }]
  const entry = { key: 'overlay', reloadMode: 'hot-update', broadcastChannel: 'overlay-updates' }
  ctx.get(sceneSlotContributorService).register({ ...entry, async resolveForLayout([id]) {
    return { byContainer: { [id]: { geometries: [{ assetKey: 'mesh', modelId: 1, versionId: 1 }],
      assets: { mesh: { bytes: 12, url: '/mesh' } }, issues } } }
  } })
  const path = '/twin/api/formal-scene'
  const browser = await boardBrowser(async () => (await routes.get(path).resource(
    new Request('http://local' + path + '?layout=layout-overview'))).json(), [entry])
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  const [viewport] = browser.instances
  const [part] = browser.document.getElementById('formal-board').children
  const details = part.querySelector('details')
  const messages = () => details.querySelector('ul').children.map(row => row.textContent)
  const events = []
  part.addEventListener('slot-contribution', event => events.push(event.detail))
  assert.deepEqual(messages(), ['initial'])
  issues = []
  notify(browser, entry.broadcastChannel)
  await browser.settle(2)
  assert.deepEqual(messages(), [])
  assert.equal(details.hidden, true)
  assert.equal(details.querySelector('summary').textContent, '资产问题（0）')
  viewport.spec.onVegetationIssue('runtime')
  issues = [{ message: 'updated' }]
  notify(browser, entry.broadcastChannel)
  await browser.settle(3)
  assert.deepEqual(messages(), ['updated', '植被 · runtime'])
  assert.equal(details.hidden, false)
  assert.equal(details.querySelector('summary').textContent, '资产问题（2）')
  assert.equal(browser.document.getElementById('formal-board').children[0], part)
  assert.deepEqual(browser.instances, [viewport])
  assert.ok(!viewport.disposed)
  assert.deepEqual(events.map(event => event.key), ['overlay', 'overlay'])
  assert.equal(new Set([viewport.spec.contributions.overlay.fingerprint,
    ...events.map(event => event.contribution.fingerprint)]).size, 3)
})

test('重建读取期间的新广播再次触发核对，只替换变化槽位及其取景控件', async t => {
  let snapshot = twoSlots(1)
  let gate
  const browser = await boardBrowser(async () => {
    const data = snapshot
    if (gate) await gate.promise
    return data
  }, [modelContributor])
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  const [first, retained] = browser.instances
  const controls = browser.document.getElementById('formal-camera-controls')
  const board = browser.document.getElementById('formal-board')
  const [oldControl, retainedControl] = controls.children
  const [oldPart, retainedPart] = board.children
  const camera = retained.camera = [4, 5, 6]
  const buffer = retained.buffer
  gate = Promise.withResolvers()
  snapshot = twoSlots(3)
  notify(browser, 'model-updates')
  await browser.settle(2)
  snapshot = twoSlots(4)
  notify(browser, 'model-updates')
  gate.resolve()
  await browser.settle(3)
  assert.equal(first.disposed, true)
  assert.equal(browser.instances.at(-1).spec.geometries[0].modelId, 4)
  assert.equal(browser.instances.filter(row => row.spec.baseline.slot.id === 's1').length, 1)
  assert.equal(retained.disposed, undefined)
  assert.equal(retained.camera, camera)
  assert.equal(retained.buffer, buffer)
  assert.ok(!buffer.disposed)
  assert.deepEqual(board.children.map(part => part.dataset.slot), ['s0', 's1'])
  assert.deepEqual(controls.children.map(label => label.children[0].dataset.slot), ['s0', 's1'])
  assert.notEqual(board.children[0], oldPart)
  assert.notEqual(controls.children[0], oldControl)
  assert.equal(board.children[1], retainedPart)
  assert.equal(controls.children[1], retainedControl)

  snapshot = { ...snapshot, gridTemplate: 'different' }
  notify(browser)
  await browser.settle(4)
  assert.equal(retained.disposed, true)
})

test('迟到的启动目录不会覆盖已装配布局的频道', async t => {
  const directory = Promise.withResolvers()
  const browser = await boardBrowser(() => twoSlots(1), directory.promise)
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  notify(browser, 'spaces')
  await browser.settle(2)
  directory.resolve([{ ...modelContributor, broadcastChannel: 'obsolete' }])
  await setImmediate()
  assert.ok(browser.channels.has('model-updates'))
  assert.ok(!browser.channels.has('obsolete'))
})

test('启停画质插件立即在已有视口上应用和撤销配置', async t => {
  const settings = { containers: [{ id: 'c0', bloom: true, smaa: true }, { id: 'c1', bloom: false, smaa: true }] }
  const image = { key: 'image-adjustments', reloadMode: 'hot-update', broadcastChannel: 'image', layoutState: settings }
  let snapshot = twoSlots(1)
  const browser = await boardBrowser(() => snapshot, [modelContributor], { fetch: async () => Response.json(settings) })
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  snapshot = { ...snapshot, contributors: [modelContributor, image], imageAdjustments: settings }
  notify(browser)
  await browser.settle(3)
  assert.equal(browser.instances.length, 2)
  assert.deepEqual(browser.instances.map(row => row.image[0]), settings.containers)
  snapshot = twoSlots(1)
  notify(browser)
  await browser.settle(4)
  for (const viewport of browser.instances) {
    assert.equal(viewport.image.at(-1).smaa, false)
    assert.equal(viewport.image.at(-1).bloom, false)
    assert.ok(!viewport.disposed)
  }
  assert.ok(!browser.channels.has('image'))
})

test('交互模块加载失败后重试，同地址同修订在 404 后重新安装策略', async t => {
  const policy = { revision: 1, config: interactionRules.defaultViewportInteractionConfig(), moduleUrl: '/interaction.js' }
  const metadata = { key: 'viewport-interaction', reloadMode: 'hot-update', broadcastChannel: 'interaction', layoutState: policy }
  const urls = []
  let online = true
  const browser = await boardBrowser(() => twoSlots(1, [modelContributor, metadata]), [modelContributor, metadata], {
    onImport(url) {
      urls.push(url)
      if (urls.length === 1) throw Error('temporary module failure')
    },
    fetch: async () => online ? Response.json({ data: policy }) : new Response(null, { status: 404 }),
  })
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  notify(browser, 'interaction')
  await browser.settle(2)
  assert.equal(urls.length, 2)
  assert.notEqual(urls[0], urls[1])
  for (const viewport of browser.instances) assert.equal(typeof viewport.interaction.at(-1), 'function')
  online = false
  notify(browser, 'interaction')
  await setImmediate()
  for (const viewport of browser.instances) assert.equal(viewport.interaction.at(-1), undefined)
  online = true
  notify(browser)
  await browser.settle(3)
  assert.equal(urls.length, 3)
  assert.equal(browser.instances.length, 2)
  for (const viewport of browser.instances) assert.equal(typeof viewport.interaction.at(-1), 'function')
})

test('布局替换期间的广播在新布局挂载后继续核对', async t => {
  const mounted = Promise.withResolvers(), release = Promise.withResolvers()
  let snapshot = twoSlots(1)
  const browser = await boardBrowser(() => snapshot, [modelContributor], {
    async onMount(spec) {
      if (spec.geometries[0].modelId === 3) {
        mounted.resolve()
        await release.promise
      }
    },
  })
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  snapshot = { ...twoSlots(3), id: 'another-layout' }
  notify(browser)
  await mounted.promise
  snapshot = { ...twoSlots(4), id: 'another-layout' }
  notify(browser)
  release.resolve()
  await browser.settle(3)
  assert.equal(browser.instances.at(-1).spec.geometries[0].modelId, 4)
})

test('设备扩展受控回退保留镜头，换绑容器和发布新默认镜头使用新预设', async t => {
  const device = { key: 'device-linkage', broadcastChannel: 'devices', reloadMode: 'hot-update' }
  const snapshot = twoSlots(1, [device])
  const slot = snapshot.slots[0]
  const browser = await boardBrowser(() => snapshot, [device])
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  browser.instances[0].camera = [3, 2, 1]
  slot.contributions[device.key] = { modelExtension: true, fingerprint: 'on' }
  notify(browser, 'devices')
  await browser.settle(2)
  assert.equal(browser.instances.length, 3)
  assert.deepEqual(browser.instances.at(-1).camera, [3, 2, 1])
  slot.baseline.container.id = 'replacement'
  slot.baseline.camera = { name: 'Overview', position: [4, 5, 6] }
  notify(browser, 'devices')
  await browser.settle(3)
  assert.deepEqual(Array.from(browser.instances.at(-1).camera), [4, 5, 6])
  slot.baseline.camera.position = [7, 8, 9]
  notify(browser, 'devices')
  await browser.settle(4)
  assert.deepEqual(Array.from(browser.instances.at(-1).camera), [7, 8, 9])
})

test('大屏监听实时聚焦通道，响应在线探活以及单体/工程段/百米区段聚焦回执', async t => {
  const focused = []
  const browser = await boardBrowser(() => twoSlots(1, []), [], {
    fetch: async path => {
      if (path === '/twin/api/engineering-objects/tunnel/2/placements') {
        return Response.json({ code: 0, data: [{ ref: { kind: 'placement', id: 101 } }] })
      }
      if (path === '/twin/api/engineering-objects/segment/86001/placements') {
        return Response.json({ code: 0, data: [{ ref: { kind: 'placement', id: 201 } }] })
      }
      if (path === '/twin/api/engineering-objects/segment/86002/placements') {
        return Response.json({ code: 0, data: [{ ref: { kind: 'placement', id: 202 } }] })
      }
      return Response.json({ code: 404, data: null, message: 'not found' }, { status: 404 })
    },
    onSelection(spec, action, ids) {
      focused.push({ slot: spec.baseline.slot.id, action, ids: Array.from(ids) })
      return { status: 'applied', placementIds: ids, drawnPlacementIds: ids }
    },
  })
  t.after(() => browser.window.dispatchEvent(new Event('pagehide')))
  await browser.settle(1)
  assert.ok(browser.channels.has('focus'))

  const sender = new BroadcastChannel('focus')
  t.after(() => sender.close())
  const replies = []
  const waitReply = type => new Promise(resolve => {
    const onMessage = event => {
      if (event.data?.type !== type) return
      sender.removeEventListener('message', onMessage)
      replies.push(event.data)
      resolve(event.data)
    }
    sender.addEventListener('message', onMessage)
  })

  const pongPromise = waitReply('pong')
  sender.postMessage({ type: 'ping', requestId: 'ping-1' })
  const pong = await pongPromise
  assert.equal(pong.layoutId, 'layout-overview')
  assert.equal(pong.ready, true)

  const tunnelPromise = waitReply('focus-receipt')
  sender.postMessage({ type: 'focus-request', requestId: 'req-1', targetBoard: 'all', object: { kind: 'tunnel', id: 2 } })
  const tunnelReceipt = await tunnelPromise
  assert.equal(tunnelReceipt.status, 'applied')
  assert.equal(tunnelReceipt.placementCount, 1)

  const rangePromise = waitReply('focus-receipt')
  sender.postMessage({ type: 'focus-request', requestId: 'req-2', targetBoard: 'all', segmentIds: [86001, 86002] })
  const rangeReceipt = await rangePromise
  assert.equal(rangeReceipt.status, 'applied')
  assert.equal(rangeReceipt.placementCount, 2)
  assert.deepEqual(focused, [
    { slot: 's0', action: 'focus', ids: [101] },
    { slot: 's0', action: 'focus', ids: [201, 202] },
  ])
})
