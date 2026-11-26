import assert from 'node:assert/strict'
import test from 'node:test'
import { createFormalVegetation } from '../web/formal-vegetation.js'

function fixture(load, enabled = true, hooks = {}) {
  const controller = new AbortController()
  const canvas = new EventTarget()
  canvas.dataset = {}
  const record = { id: 'maple', config: { enabled } }
  const input = { meshes: [{ presetId: record.id }], presets: [record] }
  const vegetation = createFormalVegetation({
    inputs: { '1/9779': input }, signal: controller.signal, camera: {}, scene: {},
    renderer: { domElement: canvas, getContext: () => ({ isContextLost: () => false }) },
    options: () => ({}), load, report: assert.fail, draw: () => {
      vegetation.beforeDraw()
      vegetation.afterDraw()
    }, ...hooks,
  })
  return { controller, canvas, attach: () => vegetation.attach({ root: {}, modelId: 1, versionId: 9779 }) }
}

test('停用的真实预设不加载运行时', async () => {
  const view = fixture(assert.fail, false)
  await view.attach()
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
    mountSeedthreeCover: () => {
      mounted++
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
