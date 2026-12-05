import assert from 'node:assert/strict'
import test from 'node:test'
import { createFormalVegetation } from '../web/formal-vegetation.js'

const vegetationRenderer = { apiMajor: 1, version: '1.2.3', moduleUrl: '/vegetation.js', textureRoot: '/vegetation-assets/' }

function fixture(load, enabled = true, hooks = {}) {
  const controller = new AbortController()
  const canvas = new EventTarget()
  canvas.dataset = {}
  const record = { id: 'maple', config: { enabled, surface: { presetId: 'soil' } } }
  const input = hooks.input ?? { sha256: 'matching', meshes: [{ presetId: record.id }], presets: [record],
    surfacePresets: [{ id: 'soil', name: '土壤着色', type: 'shader', config: { color: '#665544' } }] }
  const root = hooks.root ?? {}
  const { input: _input, root: _root, surfacePresets, ...adapterHooks } = hooks
  const renderer = { domElement: canvas, getContext: () => ({ isContextLost: () => false }) }
  const vegetation = createFormalVegetation({
    inputs: { 'assets:1/9779': input }, surfacePresets, vegetationRenderer: Object.hasOwn(hooks, 'vegetationRenderer')
      ? hooks.vegetationRenderer : vegetationRenderer,
    signal: controller.signal, camera: {}, scene: {},
    renderer,
    options: () => ({}), load, report: assert.fail, draw: () => {
      vegetation.beforeDraw()
      vegetation.afterDraw()
    }, ...adapterHooks,
  })
  return { controller, canvas, renderer,
    configureFog: (...args) => vegetation.configureFog(...args),
    configureFarShadow: (...args) => vegetation.configureFarShadow(...args),
    attach: () => vegetation.attach({ root, modelId: 1, versionId: 9779 }) }
}

test('正式植被视口在渲染器懒加载期间保存最新雾配置，并热更新及卸载', async () => {
  const deferred = Promise.withResolvers()
  const calls = []
  const view = fixture(() => deferred.promise)
  const first = { mode: 'mountain', color: '#aaaaaa', start: 100, density: 0.001, maxOpacity: 0.2,
    height: { enabled: true, base: 10, falloff: 50 }, sunTint: { enabled: false, strength: 0.2, power: 4 } }
  const latest = { ...first, color: '#c6dcec', start: 500 }
  const update = { ...first, color: '#e0a020', start: 800 }
  const sun = { direction: [-0.76, 0.61, 0.2], color: [1, 1, 1], intensity: 4 }
  view.configureFog(first, sun)
  const attaching = view.attach()
  view.configureFog(latest, sun)
  deferred.resolve({
    setSeedthreeMountainFog: (...args) => calls.push(args),
    resolveSeedthreeBindings: () => ({ bindings: [], diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
  })
  await attaching
  assert.deepEqual(calls, [[view.renderer, latest, sun]])

  view.configureFog(update, sun)
  assert.deepEqual(calls[1], [view.renderer, update, sun])
  view.controller.abort()
  assert.deepEqual(calls[2], [view.renderer, null, null])
})

test('停用的真实预设不加载运行时', async () => {
  const view = fixture(assert.fail, false)
  await view.attach()
  view.controller.abort()
})

test('服务端未提供渲染器或显式禁用时不加载模块', async () => {
  for (const descriptor of [undefined, null]) {
    const view = fixture(assert.fail, true, { vegetationRenderer: descriptor })
    await view.attach()
    view.controller.abort()
  }
})

test('不兼容的 API major 不加载模块并报告诊断', async () => {
  const errors = []
  const view = fixture(assert.fail, true, {
    vegetationRenderer: { ...vegetationRenderer, apiMajor: 2 },
    report: message => errors.push(message),
  })
  await view.attach()
  assert.deepEqual(errors, ['植被渲染模块版本或地址不兼容。'])
  view.controller.abort()
})

test('当前模型 assetKey 与植被 SHA 不一致时不加载渲染模块', async () => {
  const errors = []
  let loaded = false
  const view = fixture(async () => { loaded = true }, true, {
    root: { userData: { assetKey: 'different' } },
    report: message => errors.push(message),
  })
  await view.attach()
  assert.equal(loaded, false)
  assert.deepEqual(errors, ['植被绑定引用的模型摘要与当前资产不一致。'])
  view.controller.abort()
})

test('模块版本不符时不排入覆盖，且纹理根按正式 run 描述符传入', async () => {
  const errors = []
  let mounted = false
  const view = fixture(async () => ({
    apiMajor: 1, version: 'different',
    resolveSeedthreeBindings: () => ({ bindings: [{ mesh: {}, config: { enabled: true } }], diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
    mountSeedthreeCover: () => { mounted = true },
  }), true, { report: message => errors.push(message) })
  await view.attach()
  assert.deepEqual(errors, ['植被渲染模块版本与正式场景不匹配。'])
  assert.equal(mounted, false)
  view.controller.abort()
})

test('容器卸载后迟到的模块不创建覆盖', async () => {
  const deferred = Promise.withResolvers()
  const view = fixture(() => deferred.promise)
  const attached = view.attach()
  view.controller.abort()
  deferred.resolve({ resolveSeedthreeBindings: assert.fail })
  await attached
})

test('每帧只挂一块，首绘来自运行时，卸载取消下一帧并释放每块', async t => {
  const raf = new Map()
  let sequence = 0
  globalThis.requestAnimationFrame = fn => { raf.set(++sequence, fn); return sequence }
  globalThis.cancelAnimationFrame = id => raf.delete(id)
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  const bindings = [1, 2].map(meshNodeId => ({ meshNodeId, config: { enabled: true } }))
  let mounted = 0, released = 0
  const view = fixture(async () => ({
    resolveSeedthreeBindings: () => ({ bindings, diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
    mountSeedthreeCover: options => {
      mounted++
      assert.equal(options.assetBase, vegetationRenderer.textureRoot)
      assert.equal(options.terrainBend, undefined)
      return { update() {}, stats: () => ({ firstDrawMs: { near: null } }), dispose() { released++ } }
    },
  }))
  await view.attach()
  for (let i = 1; i <= 2; i++) {
    const callback = raf.get(i)
    raf.delete(i)
    callback()
    assert.equal(mounted, i)
  }
  assert.equal(JSON.parse(view.canvas.dataset.vegetation).covers[0].firstDrawMs.near, null)
  view.controller.abort()
  assert.equal(released, 2)
  assert.equal(raf.size, 0)
})

test('formal viewport passes the binding preset and its referenced surface preset into the renderer', async t => {
  const raf = new Map()
  let sequence = 0
  globalThis.requestAnimationFrame = fn => { raf.set(++sequence, fn); return sequence }
  globalThis.cancelAnimationFrame = id => raf.delete(id)
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  const surfacePreset = { id: 'soil', name: '土壤着色', type: 'shader', config: { color: '#665544' } }
  const view = fixture(async () => ({
    resolveSeedthreeBindings: () => ({ bindings: [{ mesh: {}, meshNodeId: 19, presetId: 'maple',
      config: { enabled: true, surface: { presetId: 'soil' } } }], diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
    mountSeedthreeCover: options => {
      assert.equal(options.presetId, 'maple')
      assert.deepEqual(options.surfacePreset, surfacePreset)
      return { dispose() {} }
    },
  }), true, { surfacePresets: [surfacePreset], input: {
    sha256: 'matching', meshes: [{ presetId: 'maple' }], presets: [{ id: 'maple', config: { enabled: true } }],
  } })
  await view.attach()
  const callback = raf.get(1)
  raf.delete(1)
  callback()
  view.controller.abort()
})

test('单帧绘制异常可恢复，持续失败时报告并释放覆盖', async t => {
  let queued
  globalThis.requestAnimationFrame = fn => { queued = fn; return 1 }
  globalThis.cancelAnimationFrame = () => { queued = undefined }
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  let fail = true, released = 0
  const errors = []
  const view = fixture(async () => ({
    resolveSeedthreeBindings: () => ({ bindings: [{ config: { enabled: true } }], diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
    mountSeedthreeCover: () => ({ dispose() { released++ } }),
  }), true, {
    draw: () => { if (fail) throw new Error('绘制失败') },
    report: error => errors.push(error),
  })
  await view.attach()
  function tick() {
    const fn = queued
    queued = undefined
    fn()
  }
  tick()
  fail = false
  tick()
  fail = true
  tick()
  assert.equal(released, 0)
  tick()
  assert.deepEqual(errors, ['绘制失败'])
  assert.equal(queued, undefined)
  view.controller.abort()
  assert.equal(released, 1)
})

 test('同号模型按来源读取独立植被绑定', async () => {
  const controller = new AbortController()
  const canvas = new EventTarget(); canvas.dataset = {}
  const makeInput = id => ({ sha256: id, meshes: [{ presetId: id }], presets: [{ id, config: { enabled: true } }] })
  const seen = []
  const view = createFormalVegetation({
    inputs: { 'assets:1/2': makeInput('asset'), 'terrain:1/2': makeInput('terrain') },
    vegetationRenderer, signal: controller.signal, camera: {}, scene: {},
    renderer: { domElement: canvas, getContext: () => ({ isContextLost: () => false }) },
    options: () => ({}), draw() {}, report: assert.fail,
    load: async () => ({ resolveSeedthreeBindings: (root, input) => { seen.push(input.sha256); return { bindings: [], diagnostics: [] } },
      prioritizeSeedthreeBindings: rows => rows }),
  })
  await view.attach({ root: {}, modelId: 1, versionId: 2 })
  await view.attach({ root: {}, modelId: 1, versionId: 2, assetSource: 'terrain' })
  assert.deepEqual(seen, ['asset', 'terrain'])
  controller.abort()
})

test('正式植被视口在渲染器懒加载期间保存最新远影快照，支持同版本去重、热更新、上下文丢失与卸载清理', async () => {
  const deferred = Promise.withResolvers()
  const calls = []
  const view = fixture(() => deferred.promise)
  const tex1 = { id: 'atlas-1' }
  const tex2 = { id: 'atlas-2' }
  const firstSnap = { ready: true, texture: tex1, strength: 1, version: 1 }
  const latestSnap = { ready: true, texture: tex1, strength: 0.7, version: 2 }
  const nextSnap = { ready: true, texture: tex2, strength: 0.7, version: 3 }

  view.configureFarShadow(firstSnap)
  const attaching = view.attach()
  view.configureFarShadow(latestSnap)
  deferred.resolve({
    setSeedthreeFarShadow: (...args) => calls.push(args),
    resolveSeedthreeBindings: () => ({ bindings: [], diagnostics: [] }),
    prioritizeSeedthreeBindings: rows => rows,
  })
  await attaching
  assert.deepEqual(calls, [[view.renderer, latestSnap]])

  // 同版本同全部采样字段连续帧去重，不重复写
  view.configureFarShadow({ ...latestSnap })
  assert.equal(calls.length, 1)

  // 同版本但太阳方向、偏置、象限或极小矩阵缩放发生变化时，必须立即推送（不得被同版本误去重或舍入混淆）
  const baseMatrix = [1e-5, 0, 0, 0, 0, 1e-5, 0, 0, 0, 0, 1e-5, 0, 0.5, 0.5, 0.5, 1]
  const resizedMatrix = [1.25e-5, 0, 0, 0, 0, 1.25e-5, 0, 0, 0, 0, 1.25e-5, 0, 0.5, 0.5, 0.5, 1]
  const sameVersionSun = { ...latestSnap, sunDirection: [1, 0, 0], depthBias: 0.0004, tileOffset: [0, 0], matrix: baseMatrix }
  view.configureFarShadow(sameVersionSun)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], [view.renderer, sameVersionSun])

  const sameVersionFineMatrix = { ...sameVersionSun, matrix: resizedMatrix }
  view.configureFarShadow(sameVersionFineMatrix)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], [view.renderer, sameVersionFineMatrix])

  // 显式 reversedDepth: false 与省略 reversedDepth（由 renderer 推断）不得碰撞去重
  const explicitStandard = { ...sameVersionFineMatrix, reversedDepth: false }
  const inferredDepth = { ...sameVersionFineMatrix, reversedDepth: undefined }
  view.configureFarShadow(explicitStandard)
  assert.equal(calls.length, 4)
  view.configureFarShadow(inferredDepth)
  assert.equal(calls.length, 5)
  assert.deepEqual(calls[4], [view.renderer, inferredDepth])

  // 版本或纹理更新立即推送
  view.configureFarShadow(nextSnap)
  assert.equal(calls.length, 6)
  assert.deepEqual(calls[5], [view.renderer, nextSnap])

  // 关闭阴影推送 null，重复 null 去重
  view.configureFarShadow(null)
  view.configureFarShadow(null)
  assert.equal(calls.length, 7)
  assert.deepEqual(calls[6], [view.renderer, null])

  // 上下文丢失触发释放
  view.configureFarShadow(nextSnap)
  view.canvas.dispatchEvent(new Event('webglcontextlost'))
  assert.deepEqual(calls[8], [view.renderer, null, { dispose: true }])

  // 容器卸载触发释放
  view.configureFarShadow(nextSnap)
  view.controller.abort()
  assert.deepEqual(calls[calls.length - 1], [view.renderer, null, { dispose: true }])
})
