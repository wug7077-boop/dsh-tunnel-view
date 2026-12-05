import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { BoxGeometry, Mesh, MeshBasicMaterial, MeshPhysicalMaterial } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

// Drive the shipped viewport, OrbitControls and forest loop on the CPU. Substitute
// the GPU renderer and forest assets at their normal module boundaries.
const web = new URL('../web/', import.meta.url).href
const hooks = registerHooks({ resolve(specifier, context, next) {
  if ((context.parentURL?.startsWith(web) && specifier === 'three') ||
      specifier === '/twin/formal-scene/assets/seedthree-viewport.js') {
    return { url: import.meta.url, shortCircuit: true }
  }
  return next(specifier, context)
} })
after(() => hooks.deregister())
const viewport = new URL('../web/scene-viewport.js', import.meta.url).href
const viewportCleanups = new WeakMap()

export * from 'three'
export class WebGLRenderer {
  domElement = Object.assign(new EventTarget(), {
    ownerDocument: new EventTarget(), dataset: {}, style: {}, clientWidth: 320, clientHeight: 240,
    poses: [], getRootNode() { return this.ownerDocument },
    setAttribute() {}, setPointerCapture() {}, releasePointerCapture() {}, remove() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 240 } },
  })
  info = { render: { triangles: 0 } }
  shadowMap = {}
  context = { isContextLost: () => Boolean(this.domElement.contextLost) }
  getContext() { return this.context }
  setSize() {}
  setPixelRatio() {}
  dispose() {}
  forceContextLoss() {}
  render(scene, camera) {
    this.domElement.poses.push(camera.position.toArray())
    this.info.render.triangles = 0
    scene.traverseVisible(mesh => {
      if (!mesh.userData.placements) return
      this.domElement.lastMaterial = mesh.material
      this.info.render.triangles += mesh.geometry.index.count / 3
      mesh.onAfterRender()
    })
  }
}
export const resolveSeedthreeBindings = (root, input) => ({ bindings: input.presets, diagnostics: [] })
export const prioritizeSeedthreeBindings = rows => rows
export const mountSeedthreeCover = ({ config, renderer, ...options }) => {
  config.onCoverMount?.({ renderer, ...options })
  return config.mountCover?.({ renderer, ...options }) ?? { update() {}, dispose() {}, stats: () => ({}) }
}

async function mountViewport(t, config = { enabled: true }, hooks = {}) {
  const { createSceneContainerInstance } = await import(viewport)
  const frames = new Map()
  let sequence = 0
  let instance
  let cleanup = viewportCleanups.get(t)
  if (!cleanup) {
    cleanup = []
    viewportCleanups.set(t, cleanup)
    t.after(() => {
      for (const dispose of cleanup) dispose()
      delete globalThis.window
      delete globalThis.ResizeObserver
      delete globalThis.requestAnimationFrame
      delete globalThis.cancelAnimationFrame
    })
  }
  globalThis.window = { devicePixelRatio: 1 }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.requestAnimationFrame = fn => { frames.set(++sequence, fn); return sequence }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  cleanup.push(() => instance?.dispose())
  function refresh() {
    for (const [id, fn] of [...frames]) if (frames.delete(id)) fn()
  }
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async () => ({
    scene: new Mesh(new BoxGeometry(), hooks.material ?? new MeshBasicMaterial()), parser: { associations: new Map() },
  }))
  const host = { clientWidth: 320, clientHeight: 240, dataset: {}, style: { removeProperty() {} },
    replaceChildren(canvas) { this.canvas = canvas } }
  const model = { id: 'model', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
  const issues = []
  instance = createSceneContainerInstance(host, {
    id: 'run', baseline: { slot: { id: 'slot', containerId: 'view' }, container: { id: 'view' },
      camera: { position: [0, 0, 4], target: [0, 0, 0] }, model },
    geometries: [{ ...model, assetKey: 'ground', placementId: 17, modelId: 1, versionId: 2, vegetationBound: Boolean(config),
      vegetationEnabled: config?.enabled === true,
      transform: { upAxis: 'y', forwardAxis: 'z' } }],
    vegetationInputs: config && { 'assets:1/2': { sha256: 'ground', meshes: [{ presetId: 'trees' }],
      presets: [{ id: 'trees', config }, ...(hooks.extraPresets ?? [])] } },
    vegetationRenderer: { apiMajor: 1, version: 'test', moduleUrl: '/twin/formal-scene/assets/seedthree-viewport.js',
      textureRoot: '/twin/formal-scene/assets/seedthree-assets/' },
    onVegetationIssue: message => issues.push(message),
    onPick: hooks.onPick,
    onContextState: hooks.onContextState,
    assetBuffer: async () => new ArrayBuffer(0),
  }, assert.fail)
  const { canvas } = host
  const mounted = instance.mount()
  await setImmediate()
  assert.equal(canvas.dataset.firstFrameModel, '1')
  refresh()
  await setImmediate()
  refresh()
  await mounted
  function pointer(target, type, x) {
    target.dispatchEvent(Object.assign(new Event(type), {
      pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: 20,
    }))
  }
  pointer(canvas, 'pointerdown', 0)
  return { canvas, instance, issues, frames, refresh, move: x => pointer(canvas.ownerDocument, 'pointermove', x) }
}

test('远景薄玻璃退出透射遍，运镜到近处同帧恢复原材质', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const material = new MeshPhysicalMaterial({ transmission: 0.12 })
  const { instance, canvas, refresh } = await mountViewport(t, { enabled: true }, { material })
  instance.setCamera({ position: [0, 0, 100], target: [0, 0, 0] })
  refresh()
  now += 249
  refresh()
  assert.equal(canvas.lastMaterial, material)
  now++
  refresh()
  assert.equal(canvas.lastMaterial.transmission, 0)
  assert.equal(material.transmission, 0.12)
  instance.setCamera({ position: [0, 0, 2], target: [0, 0, 0] })
  refresh()
  assert.equal(canvas.lastMaterial, material)
})

test('正式森林连续刷新与同周期轨道拖动只提交一次整场绘制，并使用最后的镜头', async t => {
  const { canvas, refresh, move } = await mountViewport(t)
  assert.equal(JSON.parse(canvas.dataset.vegetation).covers.length, 1)
  const { poses } = canvas
  const start = poses.at(-1)
  function sample(xs) {
    const before = poses.length
    for (const x of xs) move(x)
    const afterInput = poses.length
    refresh()
    return { input: afterInput - before, refresh: poses.length - afterInput }
  }
  assert.deepEqual([sample([10]), sample([20, 30, 0]), sample([])], [
    { input: 0, refresh: 1 }, { input: 0, refresh: 1 }, { input: 0, refresh: 1 },
  ])
  assert.notDeepEqual(poses.at(-3), start)
  assert.ok(poses.at(-2).every((value, i) => Math.abs(value - start[i]) < 1e-10))
})

test('主体首绘后才挂载植被，多视口状态隔离且拾取保留发布身份', async t => {
  const picks = []
  const first = await mountViewport(t, {
    enabled: true,
    onCoverMount: ({ renderer }) => assert.equal(renderer.domElement.dataset.firstFrameModel, '1'),
  })
  const second = await mountViewport(t, { enabled: true }, { onPick: hit => picks.push(hit) })
  assert.notEqual(first.canvas, second.canvas)
  assert.equal(JSON.parse(first.canvas.dataset.vegetation).covers.length, 1)
  assert.equal(JSON.parse(second.canvas.dataset.vegetation).covers.length, 1)
  for (const type of ['pointerdown', 'pointerup']) {
    second.canvas.dispatchEvent(Object.assign(new Event(type), {
      pointerId: 1, pointerType: 'mouse', button: 0, clientX: 160, clientY: 120,
    }))
  }
  assert.equal(picks.length, 1)
  assert.equal(picks[0].placementId, 17)
  assert.equal(picks[0].modelId, 1)
  assert.equal(picks[0].versionId, 2)
  assert.equal(first.canvas.dataset.pickedModel, undefined)
})

test('正式平滑聚焦在后台即时落位，切到后台可结束在途过渡', async t => {
  const { instance, canvas, frames } = await mountViewport(t, null)
  let viewport
  instance.setInteraction(controls => { viewport = controls })
  const document = canvas.ownerDocument
  const first = { position: [0, 0, 6], target: [0, 0, 0] }
  document.hidden = true
  assert.deepEqual(await viewport.animateCameraTo(first, 200), { status: 'applied' })
  const landed = viewport.currentCamera()
  assert.deepEqual(landed.target, first.target)
  assert.ok(landed.position.every((value, i) => Math.abs(value - first.position[i]) < 1e-9))
  assert.equal(frames.size, 0)

  document.hidden = false
  const second = { position: [0, 0, 8], target: [0, 0, 0] }
  const pending = viewport.animateCameraTo(second, 200)
  assert.equal(canvas.dataset.cameraAnimating, 'true')
  assert.equal(viewport.isInteractive(), false)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.deepEqual(await pending, { status: 'applied' })
  assert.deepEqual(viewport.currentCamera(), second)
  assert.equal(viewport.isInteractive(), true)
  assert.equal(canvas.dataset.cameraAnimating, undefined)
  assert.equal(frames.size, 0)
})

test('等待森林帧的拖动遇到连续异常后仍绘出新镜头，后续输入直接绘制', async t => {
  let fail = false
  const { canvas, refresh, move, frames, issues } = await mountViewport(t, {
    enabled: true, mountCover: () => ({
      update() { if (fail) throw Error('cover failed') },
      stats: () => ({}), dispose() {},
    }),
  })
  const start = canvas.poses.at(-1)
  const before = canvas.poses.length
  fail = true
  move(10)
  refresh()
  refresh()
  assert.deepEqual(issues, ['cover failed'])
  assert.equal(frames.size, 0)
  assert.equal(canvas.poses.length, before + 1)
  assert.notDeepEqual(canvas.poses.at(-1), start)
  move(20)
  assert.equal(canvas.poses.length, before + 2)
})

for (const [name, config, diagnostics] of [
  ['没有植被', null, []],
  ['预设禁用', { enabled: false }, []],
  ['覆盖挂载失败', { enabled: true, mountCover() { throw Error('mount failed') } }, ['mount failed']],
]) {
  test(name + '时轨道输入直接绘制', async t => {
    const { canvas, move, refresh, issues, frames } = await mountViewport(t, config)
    const before = canvas.poses.length
    assert.deepEqual(issues, diagnostics)
    assert.equal(frames.size, 0)
    move(10)
    assert.equal(canvas.poses.length, before + 1)
    assert.notDeepEqual(canvas.poses.at(-1), canvas.poses.at(-2))
    refresh()
    assert.equal(canvas.poses.length, before + 1)
  })
}

test('隐藏页面或收起的格有待执行森林帧时，输入仍可立即绘制', async t => {
  const { canvas, move, refresh } = await mountViewport(t)
  const before = canvas.poses.length
  canvas.ownerDocument.hidden = true
  move(10)
  assert.equal(canvas.poses.length, before + 1)
  canvas.ownerDocument.hidden = false
  canvas.clientWidth = 0
  move(20)
  assert.equal(canvas.poses.length, before + 2)
  canvas.clientWidth = 320
  move(30)
  assert.equal(canvas.poses.length, before + 2)
  refresh()
  assert.equal(canvas.poses.length, before + 3)
})

test('上下文恢复主动绘制并恢复连续帧，销毁取消待处理的拖动和刷新', async t => {
  const states = []
  const { canvas, move, refresh, frames, instance } = await mountViewport(t, { enabled: true }, {
    onContextState: state => states.push(state),
  })
  const before = canvas.poses.length
  move(10)
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  refresh()
  assert.deepEqual(states, ['lost'])
  assert.equal(frames.size, 0)
  assert.equal(canvas.poses.length, before)
  // 即便浏览器发出恢复事件，仍失效的上下文不能把当前格恢复为就绪。
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.deepEqual(states, ['lost'])
  assert.equal(canvas.dataset.contextState, 'lost')
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.equal(canvas.dataset.contextState, 'restored')
  assert.deepEqual(states, ['lost', 'restored'])
  assert.equal(canvas.poses.length, before + 1)
  assert.notDeepEqual(canvas.poses.at(-1), canvas.poses.at(-2))
  move(20)
  refresh()
  assert.equal(canvas.poses.length, before + 2)
  move(30)
  instance.dispose()
  move(40)
  refresh()
  assert.equal(frames.size, 0)
  assert.equal(canvas.poses.length, before + 2)
})


test('GPU 忙时合并森林与相机的整场绘制，恢复及离页清理每个视口的同步对象', async t => {
  let busy = true
  const created = [], deleted = [], transmissive = []
  const { canvas, refresh, instance } = await mountViewport(t, {
    enabled: true,
    onCoverMount({ renderer }) {
      renderer.renderLists = { get: () => ({ transmissive }) }
      Object.assign(renderer.getContext(), {
        SYNC_GPU_COMMANDS_COMPLETE: 1, CONDITION_SATISFIED: 2, TIMEOUT_EXPIRED: 3,
        fenceSync() { const fence = {}; created.push(fence); return fence },
        deleteSync(fence) { deleted.push(fence) },
        clientWaitSync(fence, flags, timeout) {
          assert.equal(fence, created.at(-1))
          assert.deepEqual([flags, timeout], [0, 0])
          return busy ? 3 : 2
        },
        flush() {},
      })
    },
  })
  const before = canvas.poses.length
  assert.equal(created.length, 1, '装载中的森林主帧限制在途提交')
  refresh()
  assert.equal(canvas.poses.length, before)
  busy = false
  refresh()
  refresh()
  assert.equal(canvas.poses.length, before + 2, '装载完成后无透射的森林应连续绘制')
  assert.equal(created.length, 1)
  busy = true
  transmissive.push({})
  refresh()
  const initial = canvas.poses.length
  assert.equal(created.length, 2)
  instance.setCamera({ position: [0, 0, 7], target: [0, 0, 0] })
  refresh()
  assert.equal(canvas.poses.length, initial)
  assert.equal(created.length, 2)
  busy = false
  refresh()
  assert.equal(canvas.poses.length, initial + 1)
  assert.ok(Math.hypot(...canvas.poses.at(-1).map((n, i) => n - [0, 0, 7][i])) < 1e-10)
  assert.deepEqual(deleted, [created[0], created[1]])
  busy = true
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.equal(canvas.poses.length, initial + 2)
  instance.dispose()
  assert.equal(created.length, 4)
  assert.deepEqual(deleted, [created[0], created[1], created[3]])
})

test('森林素材就绪且出现真实首绘后允许两个在途帧，第三帧等待队首并采用最新镜头', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const created = [], deleted = [], polls = []
  let slots = 50, firstDraw = null, pending = 1, statsReads = 0, fail = false
  const config = {
    enabled: true,
    onCoverMount({ renderer }) {
      renderer.renderLists = { get: () => ({ transmissive: [] }) }
      Object.assign(renderer.getContext(), {
        SYNC_GPU_COMMANDS_COMPLETE: 1, CONDITION_SATISFIED: 2, TIMEOUT_EXPIRED: 3, WAIT_FAILED: 4,
        fenceSync() { const sync = { status: 3 }; created.push(sync); return sync },
        deleteSync(sync) { deleted.push(sync) },
        clientWaitSync(sync, flags, timeout) {
          assert.deepEqual([flags, timeout], [0, 0])
          polls.push(sync)
          return sync.status
        },
        flush() {},
      })
    },
    mountCover: () => ({
      update() { if (fail) throw Error('cover failed') }, dispose() {},
      stats() { statsReads++; return { slots, pending: 0, firstDrawMs: { far: firstDraw } } },
    }),
  }
  const extraPresets = [{ id: 'offscreen', config: { enabled: true, mountCover: () => ({
    update() {}, dispose() {}, stats: () => ({ slots: 10, pending, firstDrawMs: { far: null } }),
  }) } }]
  const { canvas, refresh, move, instance, issues } = await mountViewport(t, config, { extraPresets })
  const loading = created[0]
  loading.status = 2
  now += 201
  refresh()
  firstDraw = 0
  now += 201
  refresh()
  assert.equal(created.length, 1, '另一面还有素材任务，普通帧继续不设围栏')
  pending = 0
  firstDraw = null
  now += 201
  refresh()
  assert.equal(created.length, 1, '全部任务已完成但还没有真实首绘')
  firstDraw = 0
  slots = 0
  now += 201
  refresh()
  assert.equal(created.length, 1, '零树位不算可见树木首绘')
  slots = 50
  now += 201
  refresh()
  const first = created[1]
  assert.ok(first, '已绘植被允许对普通帧限流，未入镜的面不会卡住')
  const reads = statsReads, poses = canvas.poses.length
  refresh()
  assert.equal(created.length, 3)
  const second = created[2]
  move(10)
  refresh()
  assert.equal(canvas.poses.length, poses + 1, '队首未完成，第三帧推迟')
  assert.equal(polls.at(-1), first)
  first.status = 2
  refresh()
  assert.equal(canvas.poses.length, poses + 2)
  assert.notDeepEqual(canvas.poses.at(-1), canvas.poses.at(-2))
  assert.deepEqual(deleted, [loading, first])
  assert.equal(polls.at(-1), second)
  assert.equal(statsReads, reads, '队列轮询不增加植被统计采样')
  for (const fence of created) fence.status = 2
  refresh()
  created.at(-1).status = 2
  refresh()
  assert.equal(canvas.poses.length, poses + 4, '低负载的已完成帧不阻塞连续绘制')
  refresh()
  const invalidated = created.slice(-2)
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  firstDraw = null
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.equal(canvas.dataset.contextState, 'restored')
  assert.deepEqual(created.slice(-2), invalidated, '恢复首绘前不复用旧围栏或旧的就绪状态')
  firstDraw = 0
  now += 201
  refresh()
  refresh()
  const restored = created.slice(-2)
  assert.ok(restored.every(sync => !invalidated.includes(sync)))
  restored[0].status = 4
  fail = true
  refresh()
  refresh()
  assert.deepEqual(issues, ['cover failed'])
  const valid = created.filter(sync => !invalidated.includes(sync))
  assert.deepEqual(deleted, valid, '等待失败或绘制异常时只释放当前上下文的同步对象')
  instance.dispose()
  assert.deepEqual(deleted, valid, '重复清理不重复释放')
})
