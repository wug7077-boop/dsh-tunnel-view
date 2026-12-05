import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Box3, BoxGeometry, MathUtils, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

// Drive the viewport kernel on the CPU. Replace only the GPU renderer at its normal module boundary.
const web = new URL('../web/', import.meta.url).href
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(web) && specifier === 'three') {
    return { url: import.meta.url, shortCircuit: true }
  }
  return next(specifier, context)
} })
after(() => hooks.deregister())

export * from 'three'
export class WebGLRenderer {
  domElement = Object.assign(new EventTarget(), {
    ownerDocument: new EventTarget(), dataset: {}, style: {}, clientWidth: 320, clientHeight: 240,
    poses: [], getRootNode() { return this.ownerDocument },
    setAttribute() {}, setPointerCapture() {}, releasePointerCapture() {}, remove() { this.removed = true },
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
    this.domElement.camera = camera
    this.domElement.poses.push(camera.position.toArray())
    this.info.render.triangles = 0
    scene.traverseVisible(mesh => {
      if (!mesh.isMesh) return
      this.info.render.triangles += mesh.geometry.index.count / 3
      mesh.onAfterRender()
    })
  }
}

const model = { id: 'model', name: '测试模型', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
const environment = {
  lighting: {
    enabled: true, ambient: { enabled: false },
    hemisphere: { enabled: true, skyColor: '#ffffff', groundColor: '#808080', intensity: 1.5 },
    directional: { enabled: true, color: '#fff3df', intensity: 2, direction: [1, 2, 1], followGaze: false },
  },
  fog: { mode: 'linear', color: '#243746', near: 10, far: 100 },
}
// 边长 1 的立方体在 46° 视场、4:3 画幅下按包围球取景的镜头距离。
const framedDistance = Math.sqrt(0.75) * 1.12 / Math.sin(MathUtils.degToRad(23))

function createHost() {
  const host = {
    clientWidth: 320, clientHeight: 240, dataset: {}, style: { removeProperty() {} }, children: [],
    replaceChildren(...nodes) { host.children = nodes },
    append(node) { host.children.push(node) },
  }
  return host
}

function createRun(extra = {}) {
  const run = {
    id: 'run', states: [], onContextState: state => run.states.push(state),
    baseline: { slot: { id: 'slot', containerId: 'view' }, container: { id: 'view' },
      camera: { position: [0, 0, 4], target: [0, 0, 0] }, model },
    ...extra,
  }
  return run
}

function browserFrames(t) {
  const frames = new Map()
  const observers = []
  let sequence = 0
  globalThis.window = { devicePixelRatio: 1 }
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.requestAnimationFrame = fn => { frames.set(++sequence, fn); return sequence }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  t.after(() => {
    for (const name of ['window', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) delete globalThis[name]
  })
  return { frames, observers, refresh() { for (const [id, fn] of [...frames]) if (frames.delete(id)) fn() } }
}

test('扩展在首帧前就位，钩子按帧序触发，卸载后不再触发', async t => {
  const { createViewportCore } = await import('../web/viewport-core.js')
  const { frames, observers, refresh } = browserFrames(t)
  const events = []
  const host = createHost()
  const run = createRun()
  let defer = false
  let core
  const tracking = {
    onInit(handle) { assert.equal(handle.canvas.dataset.triangles, undefined); events.push('init') },
    onEnvironmentChanged: (next, handle) => events.push('environment:' + (next === handle.run.baseline)),
    canDraw() { events.push('canDraw'); return !defer },
    beforeDraw: frame => events.push('before:' + (frame.lightTarget === frame.controls.target)),
    render(scene, camera, inner) {
      events.push('a:render')
      const triangles = inner()
      events.push('a:triangles=' + triangles)
      return triangles + 1000
    },
    afterDraw: () => events.push('after'),
    onResize: () => events.push('resize'),
    onCameraChange: draw => { events.push('camera'); draw() },
    survivesContextLoss: () => true,
    onContextLost: () => events.push('lost'),
    onContextRestored: () => events.push('restored'),
    dispose: () => events.push('dispose'),
  }
  const postprocessing = {
    render: (scene, camera, inner) => { events.push('b:render'); return inner() },
    onCameraChange: () => events.push('b:camera'),
  }
  core = createViewportCore(host, run, () => events.push('abort'),
    { autoFrame: true, extensions: [tracking, postprocessing] })
  t.after(() => core.dispose())
  const { canvas, controls } = core
  // render 钩子由外到内包裹，最内层是内核的直接绘制；首次定尺寸同样通知扩展。
  const frame = ['canDraw', 'before:true', 'a:render', 'b:render', 'a:triangles=0', 'after']
  assert.deepEqual(events, ['init', 'environment:true', 'resize', ...frame])
  assert.equal(core.autoFrame, true)

  // canDraw 返回 false 时本帧推迟，放行后由 finishDeferredDraw 补画。
  events.length = 0
  defer = true
  core.draw()
  assert.deepEqual(events, ['canDraw'])
  const finished = core.finishDeferredDraw(core.signal)
  refresh()
  await setImmediate()
  // 仍被推迟：只询问 canDraw，不绘制，继续等下一帧。
  assert.deepEqual(events, ['canDraw', 'canDraw'])
  defer = false
  refresh()
  await finished
  assert.deepEqual(events, ['canDraw', 'canDraw', ...frame])
  // render 钩子的返回值记为本帧的业务三角数。
  assert.equal(canvas.dataset.triangles, '1000')

  events.length = 0
  observers[0].callback()
  assert.deepEqual(events, ['resize', ...frame])
  events.length = 0
  const switching = core.setEnvironment(environment)
  refresh()
  await switching
  assert.deepEqual(events, ['environment:false', ...frame])
  assert.deepEqual(JSON.parse(canvas.dataset.fog), { mode: 'linear', near: 10, far: 100 })
  events.length = 0
  // 镜头变化由第一个提供该钩子的扩展接管。
  controls.dispatchEvent({ type: 'change' })
  assert.deepEqual(events, ['camera', ...frame])
  assert.equal(core.autoFrame, true)
  controls.dispatchEvent({ type: 'start' })
  assert.equal(core.autoFrame, true)
  controls.dispatchEvent({ type: 'change' })
  assert.equal(core.autoFrame, false)
  controls.dispatchEvent({ type: 'end' })

  // 有扩展能挺过上下文丢失：转而等待恢复，恢复后补一帧并放行交互。
  events.length = 0
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
  assert.deepEqual(events, ['lost'])
  assert.equal(canvas.dataset.contextState, 'lost')
  assert.equal(controls.enabled, false)
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.deepEqual(events, ['lost', 'restored', ...frame])
  assert.equal(canvas.dataset.contextState, 'restored')
  assert.equal(controls.enabled, true)
  assert.deepEqual(run.states, ['lost', 'restored'])
  assert.equal(core.signal.aborted, false)

  // 卸载只触发一次 dispose，之后任何输入都不再触达扩展。
  events.length = 0
  core.dispose()
  core.dispose()
  assert.deepEqual(events, ['dispose'])
  assert.equal(core.signal.aborted, true)
  assert.equal(observers[0].disconnected, true)
  assert.equal(canvas.removed, true)
  assert.deepEqual(host.dataset, {})
  core.draw()
  controls.dispatchEvent({ type: 'change' })
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost'))
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  await assert.rejects(core.setEnvironment(environment))
  assert.deepEqual(events, ['dispose'])
  assert.equal(frames.size, 0)
})

test('没有扩展能挺过上下文丢失时中断视口', async t => {
  const { createViewportCore } = await import('../web/viewport-core.js')
  browserFrames(t)
  const calls = []
  const run = createRun()
  const core = createViewportCore(createHost(), run, () => calls.push('abort'), {
    extensions: [{ onContextLost: () => calls.push('extension'), survivesContextLoss: () => false }],
  })
  t.after(() => core.dispose())
  const { canvas, controls } = core
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost'))
  assert.deepEqual(calls, ['extension', 'abort'])
  assert.equal(core.signal.aborted, true)
  assert.equal(canvas.dataset.contextState, undefined)
  assert.equal(controls.enabled, true)
  // 已中断的视口不再等待恢复。
  canvas.contextLost = false
  canvas.dispatchEvent(new Event('webglcontextrestored'))
  assert.deepEqual([canvas.dataset.contextState, run.states], [undefined, []])
  await assert.rejects(core.focus())
})

test('挂载流程与取景距离由入口注入，自动取景在 setCamera 后关闭', async t => {
  const { createViewportCore } = await import('../web/viewport-core.js')
  const { observers, refresh } = browserFrames(t)
  const views = []
  let mountedWith
  const core = createViewportCore(createHost(), createRun(), assert.fail, {
    autoFrame: true,
    mountModel: async signal => { mountedWith = signal; return 'report' },
    frameDistance: view => { views.push(view); return 7 },
  })
  t.after(() => core.dispose())
  assert.equal(await core.mount(), 'report')
  assert.equal(mountedWith, core.signal)
  core.placement.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()))
  core.setBounds(new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)))
  const focusing = core.focus()
  refresh()
  assert.equal(await focusing, '「测试模型」已在目标视口完整入镜。')
  assert.equal(views.length, 1)
  assert.equal(views[0].camera, core.camera)
  // 策略收到内核按包围球算出的默认距离，返回值即镜头到目标的距离。
  const radius = Math.sqrt(3)
  assert.ok(Math.abs(views[0].radius - radius) < 1e-12)
  assert.ok(Math.abs(views[0].distance - radius * 1.12 / Math.sin(MathUtils.degToRad(23))) < 1e-12)
  assert.ok(Math.abs(core.camera.position.distanceTo(core.controls.target) - 7) < 1e-12)

  // 尺寸变化时保持模型入镜，setCamera 之后不再自动取景。
  observers[0].callback()
  assert.equal(views.length, 2)
  core.setCamera({ position: [0, 0, 5], target: [0, 0, 0] })
  assert.equal(core.autoFrame, false)
  observers[0].callback()
  // OrbitControls.update() 按球坐标回写镜头位置，会带入浮点误差。
  assert.ok(Math.abs(core.camera.position.z - 5) < 1e-9)
  assert.equal(views.length, 2)
})

test('单模型验证入口只用内核完成挂载、环境切换与聚焦', async t => {
  const { createSceneContainerInstance } = await import('../web/verification-viewport.js')
  const { refresh } = browserFrames(t)
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
  })
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async () => ({
    scene: new Mesh(new BoxGeometry(), new MeshBasicMaterial()), parser: { associations: new Map() },
  }))
  const host = createHost()
  const interruptions = []
  const run = createRun({ autoFrame: true })
  run.baseline.environmentPreset = { name: '旧预设', revision: 3 }
  const instance = createSceneContainerInstance(host, run, () => interruptions.push('lost'))
  t.after(() => instance.dispose())
  const canvas = host.children[0]
  const mounting = instance.mount()
  await setImmediate()
  refresh()
  assert.equal(await mounting, '「测试模型」首帧已绘制 12 个三角面。 灯光使用旧预设「旧预设」修订 3。')
  assert.deepEqual(urls, ['/twin/api/scene-verification/model?runId=run'])
  assert.deepEqual([canvas.dataset.modelId, canvas.dataset.verticalFov, canvas.dataset.triangles], ['model', '46', '12'])
  assert.deepEqual(JSON.parse(canvas.dataset.boundsMax), [0.5, 0.5, 0.5])
  assert.ok(Math.abs(JSON.parse(canvas.dataset.cameraPosition)[2] - framedDistance) < 1e-9)
  const switching = instance.setEnvironment(environment)
  refresh()
  await switching
  assert.deepEqual(JSON.parse(canvas.dataset.fog), { mode: 'linear', near: 10, far: 100 })
  const focusing = instance.focus()
  refresh()
  assert.equal(await focusing, '「测试模型」已在目标视口完整入镜。')

  // 没有扩展时上下文丢失即中断视口，之后的操作以中断原因拒绝。
  canvas.contextLost = true
  canvas.dispatchEvent(new Event('webglcontextlost'))
  assert.deepEqual([interruptions, canvas.dataset.contextState], [['lost'], undefined])
  await assert.rejects(instance.focus(), { message: '3D 视口已中断，请重新验证。' })
  instance.dispose()
  assert.deepEqual([canvas.removed, host.dataset], [true, {}])
})

test('模型下载失败时回执带上服务端原因', async t => {
  const { createSceneContainerInstance } = await import('../web/verification-viewport.js')
  browserFrames(t)
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    return { ok: false, status: 404, json: async () => ({ message: '缺少模型' }) }
  })
  const instance = createSceneContainerInstance(createHost(), createRun({ modelUrl: '/models/custom.glb' }), assert.fail)
  t.after(() => instance.dispose())
  await assert.rejects(instance.mount(), { message: '模型「测试模型」加载失败。缺少模型' })
  assert.deepEqual(urls, ['/models/custom.glb'])
})

for (const mode of ['自动取景', '单击拾取', '用户拖动', '预设切换']) {
  test('无地形渐进装配在' + mode + '后保留正确镜头', async t => {
    const { createSceneContainerInstance } = await import('../web/scene-viewport.js')
    const { refresh } = browserFrames(t)
    t.mock.method(GLTFLoader.prototype, 'parseAsync', async () => ({ scene: new Mesh(new BoxGeometry(), new MeshBasicMaterial()) }))
    const tail = Promise.withResolvers()
    const geometries = [0, 100].map((x, index) => ({ assetKey: String(index), modelId: index + 1,
      placementId: index + 1, position: [x, 0, 0], rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } }))
    const host = createHost()
    const run = createRun({ geometries, autoFrame: true, assetBuffer: key => key === '0' ? new ArrayBuffer(0) : tail.promise })
    const instance = createSceneContainerInstance(host, run, assert.fail)
    t.after(() => instance.dispose())
    const [canvas] = host.children
    const mounted = instance.mount()
    await setImmediate()
    assert.equal(canvas.dataset.mountedCount, '1')
    assert.ok(Number(canvas.dataset.firstFrameTriangles) > 0)
    refresh()
    await setImmediate()
    assert.ok(canvas.dataset.interactiveAt)
    if (mode === '用户拖动' || mode === '单击拾取') {
      const end = mode === '用户拖动' ? 130 : 100
      for (const [target, type, x] of [[canvas, 'pointerdown', 100], [canvas.ownerDocument, 'pointermove', end],
        [canvas.ownerDocument, 'pointerup', end]]) {
        target.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: 100 }))
      }
    } else if (mode === '预设切换') {
      instance.setCamera({ position: [5, 10, 20], target: [1, 0, 0] })
    }
    const previous = [canvas.dataset.cameraPosition, canvas.dataset.cameraTarget]
    refresh()
    tail.resolve(new ArrayBuffer(0))
    await setImmediate()
    refresh()
    await mounted
    assert.equal(canvas.dataset.mountedCount, '2')
    assert.deepEqual(JSON.parse(canvas.dataset.boundsMax), [100.5, 0.5, 0.5])
    if (mode === '自动取景' || mode === '单击拾取') {
      assert.deepEqual(JSON.parse(canvas.dataset.cameraTarget), [50, 0, 0])
      const { camera } = canvas
      camera.updateMatrixWorld()
      for (const x of [-0.5, 100.5]) for (const y of [-0.5, 0.5]) for (const z of [-0.5, 0.5]) {
        assert.ok(new Vector3(x, y, z).project(camera).toArray().every(n => Math.abs(n) <= 1))
      }
      assert.ok(camera.far < 45000)
    } else assert.deepEqual([canvas.dataset.cameraPosition, canvas.dataset.cameraTarget], previous)
  })
}

test('内核与验证入口不含正式实现，验证产物不打包正式代码', () => {
  // 禁止的不只是导入：内核里不留按 run.geometries 分流的双模分支，也不出现正式场景的概念。
  for (const name of ['viewport-core.js', 'verification-viewport.js']) {
    assert.doesNotMatch(readFileSync(new URL(name, web), 'utf8'),
      /run\.geometries|formal|imageAdjust|seedthree|vegetation|terrain|viewportInteraction|animateCameraTo|selectionFallback/i, name)
  }
  const formal = readFileSync(new URL('../dist/web/scene-viewport.js', import.meta.url), 'utf8')
  const verification = readFileSync(new URL('../dist/web/verification-viewport.js', import.meta.url), 'utf8')
  for (const bundle of [formal, verification]) assert.match(bundle, /from"\.\/three\.module\.min\.js"/)
  const extension = readFileSync(new URL('../dist/web/terrain/viewport-extension.js', import.meta.url), 'utf8')
  for (const uniform of ['terrainBendStart', 'terrainBendRadius', 'terrainFadeEnd']) {
    assert.ok(extension.includes(uniform), uniform)
    assert.ok(!formal.includes(uniform) && !verification.includes(uniform), uniform)
  }
  for (const bundle of [formal, verification]) assert.ok(!bundle.includes('formalBendActive'))
  assert.ok(formal.includes('terrainModuleUrl'))
  assert.doesNotMatch(verification, /terrain/i)
  for (const name of ['terrainModuleUrl', 'createTerrainViewportExtension', 'mountSeedthreeCover', 'createSceneImageAdjustments', 'loadFormalModels']) {
    assert.equal(verification.includes(name), false, name)
  }
  // 压缩会改写顶层函数名。泄漏以压缩后仍保留的属性名、着色器 uniform 和 data-* 键为准，
  // 每组先确认正式产物里确有这些标记。
  for (const [label, marker] of [
    ['正式地形', /firstFrameTerrain/],
    ['正式大场景级联阴影', /uFormalShadowAtlas|formalShadowEvaluate/],
    ['植被覆盖', /mountSeedthreeCover|seedthreePrimitive|vegetationEnabled/],
    ['图像后处理', /imageAdjustmentsError|DisplayBloomTransfer|UnrealBloom/],
    ['渐进首帧', /mountedCount|allReadyAt|interactiveAt|firstFrameMesh/],
    ['模型身份标注', /gltfPrimitive/],
    ['选中描边', /selectedPlacementIds/],
    ['可替换交互与平滑运镜', /setInteraction|animateCameraTo|cameraAnimating/],
  ]) {
    assert.match(formal, marker, label)
    assert.doesNotMatch(verification, marker, label)
  }
  const plugin = readFileSync(new URL('../dist/web/viewport-interaction/viewport-extension.js', import.meta.url), 'utf8')
  for (const marker of [/tunnel-viewport-interaction/, /selection-fallback/, /double-click-focus/]) {
    assert.match(plugin, marker)
    assert.doesNotMatch(formal, marker)
    assert.doesNotMatch(verification, marker)
  }
})

test('增量构建清理旧根模块并生成插件目录内的替代文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'viewport-build-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await symlink(fileURLToPath(web), join(dir, 'web'), 'dir')
  const output = join(dir, 'dist/web')
  await mkdir(output, { recursive: true })
  const obsolete = ['config-panel.js', 'config-panel.css', 'viewport-extension.js']
  for (const name of obsolete) await writeFile(join(output, name), 'previous build')
  const buildScript = fileURLToPath(new URL('../scripts/build/build-viewport.mjs', import.meta.url))
  execFileSync(process.execPath, [buildScript], { cwd: dir })
  for (const name of obsolete) {
    await assert.rejects(access(join(output, name)), { code: 'ENOENT' })
    await access(join(output, 'viewport-interaction', name))
  }
  await access(join(output, 'image-adjustments/config-panel.js'))
})
