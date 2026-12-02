import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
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
async function boardBrowser(read, metadata) {
  class Element extends EventTarget {
    dataset = {}
    children = []
    nodes = new Map()
    append(node) { this.children.push(node) }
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
    document, location: { pathname: '/twin/scene-overview' }, URL, AbortController, AbortSignal, CustomEvent,
    addEventListener: window.addEventListener.bind(window), Option: Element, console,
    ResizeObserver: class { observe() {} disconnect() {} },
    BroadcastChannel: class extends EventTarget {
      constructor(name) { super(); assert.ok(!channels.has(name)); this.name = name; channels.set(name, this) }
      close() { channels.delete(this.name) }
    },
    fetch: async path => {
      if (path.endsWith('/contributors')) return Response.json({ contributors: metadata })
      reads++
      return Response.json(await read())
    },
    formalSpaceChannel: 'spaces', connectViewportClient() {}, imageSettingsFor() {},
    createBufferLoader: () => ({ clear() {} }),
    createSceneContainerInstance(host) {
      const viewport = { canvas: host.querySelector('canvas'), camera: [0, 0, 0],
        mount: async () => ({ failures: [] }), dispose() { this.disposed = true } }
      instances.push(viewport)
      return viewport
    },
  }
  const source = await readFile(new URL('../web/formal-scene.js', import.meta.url), 'utf8')
  runInNewContext(source.replace(/^import .*$/gm, '').replace('export async function', 'async function'), globals)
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
    assert.deepEqual(slot.contributions[key], { data: states[key], extensionModuleUrl: '/' + key + '.js' })
    assert.deepEqual(board.assets[key], { bytes: 24, url: '/' + key })
    assert.ok(slot.geometries.some(g => g.assetKey === key))
    assert.ok(slot.issues.some(row => row.message === key + '-diagnostic'))
  }

  const browser = await boardBrowser(read, metadata)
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
  browser.window.dispatchEvent(new Event('pagehide'))
  assert.equal(browser.channels.size, 0)
})
