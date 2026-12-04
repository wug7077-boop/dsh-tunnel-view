import assert from 'node:assert/strict'
import test from 'node:test'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial } from 'three'
import { loadFormalModels, prepareDynamicPlacements, setDynamicPlacements, stageDynamicPlacements } from '../web/formal-scene-models.js'
import { createModelExtension } from '../web/device-linkage/viewport-extension.js'

async function viewport(t, bindings, parts = ['body']) {
  const frames = new Map(),
    doc = new EventTarget()
  let source,
    frameId = 0,
    now = 0,
    draws = 0,
    blocked = false
  const restored = []
  for (const [key, value] of Object.entries({
    EventSource: class extends EventTarget {
      constructor(url) {
        super()
        this.url = url
        source = this
      }
      close() {
        this.closed = true
      }
    },
    requestAnimationFrame(fn) {
      frames.set(++frameId, fn)
      return frameId
    },
    cancelAnimationFrame(id) {
      frames.delete(id)
    },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restored.push(() => (descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]))
  }
  t.mock.method(performance, 'now', () => now)
  const extension = createModelExtension({ streamUrl: '/stream', bindings }, () => {})
  t.after(() => {
    extension.dispose()
    for (const restore of restored) restore()
  })
  extension.onInit({
    canvas: { ownerDocument: doc },
    draw() {
      draws++
      if (!blocked) extension.beforeDraw({})
    },
  })
  const parsed = new Group(),
    material = new MeshStandardMaterial({ color: 0xffffff })
  for (const name of parts) {
    const mesh = new Mesh(new BoxGeometry(), material)
    mesh.name = name
    mesh.position.set(1, 0, 0)
    mesh.userData.meshPath = 'Scene/' + name
    parsed.add(mesh)
  }
  const root = new Group()
  const entries = [1, 2, 3, 4].map((placementId) => ({
    placementId,
    assetKey: 'one',
    position: [placementId * 5, 0, 0],
    rotation: [0, 0, 0],
    transform: { upAxis: 'y', forwardAxis: 'z' },
  }))
  await loadFormalModels(
    root,
    entries,
    async () => parsed,
    new AbortController().signal,
    assert.fail,
    (asset) => extension.attach(asset),
    undefined,
    extension.placementIds,
  )
  function row(id, state, color, radPerSec = 0, blink = false) {
    source.dispatchEvent(
      new MessageEvent('patch', {
        data: JSON.stringify({ states: [{ placementId: id, state, visual: { color, radPerSec, blink } }] }),
      }),
    )
  }
  return {
    extension,
    frames,
    source,
    row,
    doc,
    material,
    root,
    draws: () => draws,
    target(id, name = parts[0]) {
      return root.getObjectsByProperty('name', name).find((mesh) => mesh.userData.placements?.[0].placementId === id)
    },
    block(value) {
      blocked = value
    },
    advance(ms) {
      now += ms
      for (const [id, fn] of [...frames]) {
        frames.delete(id)
        fn(now)
      }
    },
  }
}
const binding = (placementId, profileKey, rule = { meshPaths: [] }) => ({ placementId, profileKey, rule })
test('离散状态只绘一次，两个动态材质与静态合批隔离', async (t) => {
  const v = await viewport(t, [binding(1, 'lane_indicator'), binding(2, 'lane_indicator')])
  const batch = v.root.getObjectByProperty('isInstancedMesh', true)
  assert.deepEqual(
    batch.userData.placements.map((row) => row.placementId),
    [3, 4],
  )
  const a = v.target(1),
    b = v.target(2)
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
test('旧模型正反面通行矩阵仅切换信号件', async (t) => {
  const parts = ['Front_Arrow', 'Front_Cross', 'Back_Arrow', 'Back_Cross', 'Back_Backplane'].map(
    (key) => 'LaneIndicator_TL_' + key + '(Material)',
  )
  const v = await viewport(t, [binding(1, 'lane_indicator')], parts)
  for (const [state, visible] of Object.entries({
    forward: [true, false, false, true, true],
    prohibited: [false, true, false, true, true],
    reverse: [false, true, true, false, true],
    off: [false, false, false, false, true],
  })) {
    v.row(1, state, 0xffffff)
    assert.deepEqual(
      parts.map((part) => v.target(1, part).visible),
      visible,
    )
  }
})
test('局部轴心绕转、逐帧限幅、背压、停机保角、后台恢复与释放', async (t) => {
  const v = await viewport(
    t,
    [binding(1, 'jet_fan', { meshPaths: ['Scene/blade'], pivot: [0, 0, 0], axis: [0, 0, 1] })],
    ['blade', 'housing'],
  )
  const blade = v.target(1),
    housing = v.target(1, 'housing'),
    base = blade.matrix.clone()
  const expected = (angle) => new Matrix4().makeRotationZ(angle).multiply(base)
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

test('单批次离线准备后在提交帧交换，旧 GPU 缓冲与拾取项一同撤回', async (t) => {
  const v = await viewport(t, [binding(1, 'lane_indicator')])
  const asset = v.root.children[0],
    old = asset.children.find((mesh) => mesh.isInstancedMesh)
  const prepared = prepareDynamicPlacements(asset, new Set([3, 4]))
  assert.deepEqual(
    old.userData.placements.map((p) => p.placementId),
    [2, 3, 4],
  )
  assert.equal(old.parent, asset)
  v.extension.dispose()
  prepared.commit()
  assert.equal(old.parent, null)
  const batch = asset.children.find((mesh) => mesh.isInstancedMesh)
  assert.deepEqual(
    batch.userData.placements.map((row) => row.placementId),
    [1, 2],
  )
  assert.notEqual(batch.instanceMatrix, old.instanceMatrix)
  assert.ok(batch.boundingBox && batch.boundingSphere)
  setDynamicPlacements(asset)
  assert.equal(asset.children.length, 1)
  assert.equal(asset.children[0].count, 4)
})
test('缺灯面与非法输入时四灯面全暗，结构件常显', async (t) => {
  const v = await viewport(
    t,
    [binding(1, 'lane_indicator')],
    ['Front_Arrow', 'Front_Cross', 'Back_Cross', 'Front_Body'],
  )
  for (const state of ['forward', 'invalid-input']) {
    v.row(1, state, 0x00ff00)
    assert.deepEqual(
      ['Front_Arrow', 'Front_Cross', 'Back_Cross', 'Front_Body'].map((name) => v.target(1, name).visible),
      [false, false, false, true],
    )
  }
})
test('三槽共用单流与风轮、风流相位，一个慢槽恢复后同帧追齐', async (t) => {
  const { joinProjection } = await import('../web/device-linkage/projection.js')
  const frames = new Map(),
    streams = [],
    doc = new EventTarget()
  const saved = {}
  for (const [key, value] of Object.entries({
    EventSource: class extends EventTarget {
      constructor() {
        super()
        streams.push(this)
      }
      close() {
        this.closed = true
      }
    },
    requestAnimationFrame: (fn) => {
      frames.set(1, fn)
      return 1
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  })) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  t.after(() => {
    for (const [key, old] of Object.entries(saved))
      if (old) Object.defineProperty(globalThis, key, old)
      else delete globalThis[key]
  })
  const phases = [],
    pages = []
  let skipMiddle = true
  for (let i = 0; i < 3; i++) {
    const listener = {
      refresh() {},
      active: () => true,
      update() {},
      draw() {
        if (i !== 1 || !skipMiddle) phases[i] = pages[i].phase(7)
      },
    }
    pages.push(joinProjection('/layout/work', doc, listener))
  }
  assert.equal(streams.length, 1)
  streams[0].dispatchEvent(
    new MessageEvent('patch', {
      data: JSON.stringify({ states: [{ placementId: 7, state: 'running_forward', visual: { radPerSec: 2 } }] }),
    }),
  )
  function frame(time) {
    const next = frames.get(1)
    frames.clear()
    next(time)
  }
  frame(0)
  frame(100)
  skipMiddle = false
  frame(200)
  assert.equal(phases[0].angle, phases[1].angle)
  assert.equal(phases[0].angle, phases[2].angle)
  assert.equal(phases[0].flow, phases[1].flow)
  assert.ok(phases[0].flow > 0)
  pages[0].leave()
  pages[1].leave()
  assert.ok(!streams[0].closed)
  pages[2].leave()
  assert.ok(streams[0].closed)
  assert.equal(frames.size, 0)
})

test('隔离摆放改轴沿基准矩阵重算，模型冻结时保角并停掉风流', async (t) => {
  const initial = binding(1, 'jet_fan', { meshPaths: ['Scene/blade'], axis: [0, 0, 1], pivot: [0, 0, 0] })
  const v = await viewport(t, [initial], ['blade'])
  const blade = v.target(1),
    base = blade.matrix.clone()
  v.row(1, 'running_forward', null, 2)
  v.advance(100)
  const asset = v.root.children[0],
    oldBatch = asset.children.find((m) => m.isInstancedMesh)
  const changed = { ...initial, rule: { ...initial.rule, axis: [0, 1, 0] } }
  v.extension.update({ streamUrl: '/stream', bindings: [changed] }, [asset])
  v.extension.beforeDraw({})
  const expected = new Matrix4().makeRotationY(0.2).multiply(base)
  assert.ok(blade.matrix.elements.every((n, i) => Math.abs(n - expected.elements[i]) < 1e-9))
  assert.equal(
    asset.children.find((m) => m.isInstancedMesh),
    oldBatch,
  )
  const held = blade.matrix.clone()
  v.extension.update({ streamUrl: '/stream', bindings: [{ ...changed, frozen: true }] }, [asset])
  v.extension.beforeDraw({})
  v.advance(500)
  assert.ok(blade.matrix.equals(held))
  assert.equal(v.root.getObjectByName('animation-blue-airflow').visible, false)
  assert.equal(v.frames.size, 0)
})

test('植被绑定资产要求重装，局部换批不会提前改写当前实例或重复弯曲', async () => {
  const make = () => {
    const group = new Group()
    group.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
    return group
  }
  const root = new Group(),
    entry = {
      placementId: 1,
      modelId: 1,
      versionId: 1,
      assetKey: 'glb',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      transform: { upAxis: 'y', forwardAxis: 'z' },
    }
  const terrain = {
    bendInstanced(mesh) {
      const matrix = new Matrix4()
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, matrix)
        matrix.elements[13] += 4
        mesh.setMatrixAt(i, matrix)
      }
    },
    bendObject(group) {
      group.matrix.elements[13] += 4
      return 4
    },
  }
  async function mount(vegetationBound) {
    await loadFormalModels(
      root,
      [
        { ...entry, vegetationBound },
        { ...entry, vegetationBound, placementId: 2, position: [20, 0, 0] },
      ],
      async () => make(),
      new AbortController().signal,
      assert.fail,
      () => {},
      terrain,
    )
    return root.children.at(-1)
  }
  const unsafe = await mount(true)
  assert.equal(prepareDynamicPlacements(unsafe, new Set([1]), true).requiresReload, true)
  assert.equal(unsafe.children[0].count, 2)
  const asset = await mount(false)
  for (const id of [1, 2, 1]) {
    prepareDynamicPlacements(asset, new Set([id]), true).commit()
    const target = asset.children.find((n) => n.userData.dynamicPlacementId === id)
    assert.equal(target.matrix.elements[13], 4)
    const m = new Matrix4()
    asset.children.find((n) => n.isInstancedMesh).getMatrixAt(0, m)
    assert.equal(m.elements[13], 4)
  }
})

test('后台换批准备可取消，取消与提交之前拾取身份保持完整', async t => {
  const v = await viewport(t, [binding(1, 'lane_indicator')])
  const asset = v.root.children[0], original = [...asset.children]
  const cancel = new AbortController()
  await assert.rejects(stageDynamicPlacements(asset, new Set([2]), cancel.signal, async () => cancel.abort()), {name:'AbortError'})
  assert.deepEqual(asset.children, original)
  let turns = 0
  const replacement = await stageDynamicPlacements(asset, new Set([2]), new AbortController().signal, async () => { turns++ })
  assert.ok(turns > 0)
  assert.deepEqual(asset.children, original)
  replacement.commit()
  assert.deepEqual(asset.children.find(node => node.isInstancedMesh).userData.placements.map(p => p.placementId), [1,3,4])
})

test('自由动作逐槽冻结，风机模板中的角色失配也不影响其他动作', async t => {
  const roles = { wheel: ['Scene/wheel'], lamp: ['Scene/lamp'], body: ['Scene/body'] }
  const plan = { ...binding(1, 'jet_fan'), roles, actionRoles: Object.keys(roles) }
  const v = await viewport(t, [plan], Object.keys(roles))
  const wheel = v.target(1, 'wheel')
  const lamp = v.target(1, 'lamp')
  const body = v.target(1, 'body')
  const send = (visible, fault, frozen) => {
    const state = {
      placementId: 1,
      state: 'online',
      visual: { radPerSec: 2, blink: false, color: null },
      actions: [
        { action: 'rotate', role: 'wheel', value: 2, frozen: false },
        { action: 'visibility', role: 'lamp', value: visible, frozen },
        { action: 'fault_highlight', role: 'body', value: fault, frozen: false },
      ],
    }
    v.source.dispatchEvent(new MessageEvent('patch', { data: JSON.stringify({ states: [state] }) }))
  }
  send(false, false, false)
  assert.equal(lamp.visible, false)
  const first = wheel.matrix.clone()
  v.advance(50)
  assert.ok(!first.equals(wheel.matrix))
  send(true, true, true)
  assert.equal(lamp.visible, false)
  assert.notEqual(body.material.color.getHex(), 0xffffff)
  send(true, false, false)
  assert.equal(lamp.visible, true)
  assert.equal(body.material.color.getHex(), 0xffffff)

  send(true, true, false)
  const lastHighlight = body.material.color.getHex()
  assert.notEqual(lastHighlight, 0xffffff)
  const mismatch = { ...plan, frozen: true, diagnostics: { body: '模块失配' } }
  v.extension.update({ streamUrl: '/stream', bindings: [mismatch] }, [v.root.children[0]])
  send(false, false, false)
  assert.equal(lamp.visible, false)
  assert.equal(body.material.color.getHex(), lastHighlight)
  v.extension.update({ streamUrl: '/stream', bindings: [plan] }, [v.root.children[0]])
  assert.equal(body.material.color.getHex(), 0xffffff)
})
