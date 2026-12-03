import assert from 'node:assert/strict'
import test from 'node:test'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial } from 'three'
import { loadFormalModels, setDynamicPlacements } from '../web/formal-scene-models.js'
import { createModelExtension } from '../web/device-runtime/viewport-extension.js'

async function viewport(t, bindings, parts = ['body']) {
  const frames = new Map(), doc = new EventTarget()
  let source, frameId = 0, now = 0, draws = 0, blocked = false
  const restored = []
  for (const [key, value] of Object.entries({
    EventSource: class extends EventTarget {
      constructor(url) { super(); this.url = url; source = this }
      close() { this.closed = true }
    },
    requestAnimationFrame(fn) { frames.set(++frameId, fn); return frameId },
    cancelAnimationFrame(id) { frames.delete(id) },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restored.push(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key])
  }
  t.mock.method(performance, 'now', () => now)
  const extension = createModelExtension({ streamUrl: '/stream', bindings }, () => {})
  t.after(() => { extension.dispose(); for (const restore of restored) restore() })
  extension.onInit({ canvas: { ownerDocument: doc }, draw() { draws++; if (!blocked) extension.beforeDraw({}) } })
  const parsed = new Group(), material = new MeshStandardMaterial({ color: 0xffffff })
  for (const name of parts) {
    const mesh = new Mesh(new BoxGeometry(), material)
    mesh.name = name
    mesh.position.set(1, 0, 0)
    mesh.userData.meshPath = 'Scene/' + name
    parsed.add(mesh)
  }
  const root = new Group()
  const entries = [1, 2, 3, 4].map(placementId => ({ placementId, assetKey: 'one', position: [placementId * 5, 0, 0],
    rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } }))
  await loadFormalModels(root, entries, async () => parsed, new AbortController().signal, assert.fail,
    asset => extension.attach(asset), undefined, extension.placementIds)
  function row(id, state, color, radPerSec = 0, blink = false) {
    source.dispatchEvent(new MessageEvent('patch', { data: JSON.stringify({ states: [{ placementId: id, state, visual: { color, radPerSec, blink } }] }) }))
  }
  return { extension, frames, source, row, doc, material, root, draws: () => draws,
    target(id, name = parts[0]) { return root.getObjectsByProperty('name', name).find(mesh => mesh.userData.placements?.[0].placementId === id) },
    block(value) { blocked = value },
    advance(ms) {
      now += ms
      for (const [id, fn] of [...frames]) { frames.delete(id); fn(now) }
    },
  }
}
const binding = (placementId, profileKey, rule = { meshPaths: [] }) => ({ placementId, profileKey, rule })
test('离散状态只绘一次，两个动态材质与静态合批隔离', async t => {
  const v = await viewport(t, [binding(1, 'lane_indicator'), binding(2, 'lane_indicator')])
  const batch = v.root.getObjectByProperty('isInstancedMesh', true)
  assert.deepEqual(batch.userData.placements.map(row => row.placementId), [3, 4])
  const a = v.target(1), b = v.target(2)
  assert.notEqual(a.material, b.material)
  v.row(1, 'green_arrow', 0x00ff55)
  v.row(2, 'red_cross', 0xff2222)
  assert.equal(v.draws(), 2)
  assert.equal(v.frames.size, 0)
  assert.equal(a.material.color.getHex(), 0x00ff55)
  assert.equal(b.material.color.getHex(), 0xff2222)
  assert.equal(batch.material.color.getHex(), 0xffffff)
  v.row(1, 'fault', 0xff9900, 0, true)
  assert.equal(v.frames.size, 1)
  v.row(1, 'offline', 0x666666)
  assert.equal(v.frames.size, 0)
  v.extension.dispose()
  assert.equal(a.material, v.material)
  assert.ok(v.source.closed)
})
test('旧模型正反面通行矩阵仅切换信号件', async t => {
  const parts = ['Front_Arrow', 'Front_Cross', 'Back_Arrow', 'Back_Cross', 'Back_Backplane'].map(key => 'LaneIndicator_TL_' + key + '(Material)')
  const v = await viewport(t, [binding(1, 'lane_indicator')], parts)
  for (const [state, visible] of Object.entries({
    forward: [true, false, false, true, true], prohibited: [false, true, false, true, true],
    reverse: [false, true, true, false, true], off: [false, false, false, false, true],
  })) {
    v.row(1, state, 0xffffff)
    assert.deepEqual(parts.map(part => v.target(1, part).visible), visible)
  }
})
test('局部轴心绕转、逐帧限幅、背压、停机保角、后台恢复与释放', async t => {
  const v = await viewport(t, [binding(1, 'jet_fan', { meshPaths: ['Scene/blade'], pivot: [0, 0, 0], axis: [0, 0, 1] })], ['blade', 'housing'])
  const blade = v.target(1), housing = v.target(1, 'housing'), base = blade.matrix.clone()
  const expected = angle => new Matrix4().makeRotationZ(angle).multiply(base)
  function at(angle) {
    const values = expected(angle).elements
    assert.ok(blade.matrix.elements.every((v, i) => Math.abs(v - values[i]) < 1e-9))
    assert.ok(housing.matrix.equals(base))
  }
  v.row(1, 'running_forward', null, 2)
  const flow = v.root.getObjectByName('animation-blue-airflow')
  assert.ok(flow.visible)
  assert.equal(v.frames.size, 1)
  at(0)
  v.advance(500)
  at(0.2)
  v.block(true)
  v.advance(100)
  at(0.2)
  v.block(false)
  v.doc.hidden = true
  v.doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(v.frames.size, 0)
  v.advance(5000)
  v.doc.hidden = false
  v.doc.dispatchEvent(new Event('visibilitychange'))
  v.advance(16)
  at(0.2)
  v.row(1, 'stopped', null)
  assert.equal(v.frames.size, 0)
  assert.equal(flow.visible, false)
  v.advance(5000)
  v.row(1, 'running_reverse', null, -2)
  at(0.2)
  v.advance(50)
  at(0.1)
  v.extension.dispose()
  at(0)
  assert.equal(v.frames.size, 0)
  assert.equal(flow.parent, null)
  assert.equal(blade.matrixAutoUpdate, false)
})

test('热解绑将摆放放回原批次并保留 GPU 缓冲，可再次拆出', async t => {
  const v = await viewport(t, [binding(1, 'lane_indicator')])
  const asset = v.root.children[0], batch = asset.children.find(mesh => mesh.isInstancedMesh)
  const attribute = batch.instanceMatrix
  v.row(1, 'red_cross', 0xff2222)
  v.extension.dispose()
  setDynamicPlacements(asset)
  assert.equal(batch.count, 4)
  assert.equal(batch.instanceMatrix, attribute)
  assert.equal(asset.children.length, 1)
  assert.equal(batch.material.color.getHex(), 0xffffff)
  setDynamicPlacements(asset, new Set([3, 4]))
  assert.deepEqual(batch.userData.placements.map(row => row.placementId), [1, 2])
  assert.deepEqual(asset.children.slice(1).map(group => group.userData.dynamicPlacementId), [3, 4])
})
