import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as THREE from 'three'
import { createVegetationPreview } from '../web/vegetation-preview.js'
import { createPreviewModelCache } from '../web/vegetation-preview-model.js'
import { digestGlb } from '../web/vegetation-preview-sha256.js'

test('intranet HTTP verifies the same bytes at each SHA-256 block and padding boundary', async () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 512 * 1024 + 7]) {
    const bytes = Uint8Array.from({ length }, (_, i) => i % 251)
    const actual = await digestGlb(bytes.buffer, new AbortController().signal, null)
    assert.equal(actual, createHash('sha256').update(bytes).digest('hex'))
  }
})

class FakeCanvas extends EventTarget {
  width = 1
  height = 1
  dataset = {}
  setAttribute() {}
}
class FakeContainer extends EventTarget {
  ownerDocument = { createElement: () => new FakeCanvas() }
  clientWidth = 320
  clientHeight = 200
  children = []
  append(node) { this.children.push(node) }
  replaceChildren(...nodes) { this.children = nodes }
}

function fixture(t, overrides = {}) {
  const container = new FakeContainer()
  const statuses = []
  const mounted = []
  let nextFrame = 0
  const renderer = {
    domElement: null, info: { memory: { geometries: 1, textures: 2 }, render: { calls: 4 } },
    setPixelRatio() {}, getPixelRatio: () => 1, setSize(w, h) { this.domElement.width = w; this.domElement.height = h },
    render() {}, dispose() { this.disposed = true }, getContext: () => ({ isContextLost: () => false,
      RGBA: 1, UNSIGNED_BYTE: 2, readPixels(_x, _y, _w, _h, _format, _type, pixels) { pixels.fill(30) } }),
  }
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial())
  mesh.userData = {}
  const root = new THREE.Group()
  root.add(mesh)
  const associations = new Map([[root, { nodes: 7 }], [mesh, { meshes: 3, primitives: 2 }]])
  const input = { renderer: { apiMajor: 1, version: '1.0.0', moduleUrl: '/renderer.js', textureRoot: '/textures' },
    model: { modelId: 5, versionId: 9, sha256: 'a'.repeat(64), glbUrl: '/model.glb' },
    binding: { meshNodeId: 100, gltfNodeIndex: 7, gltfMeshIndex: 3, primitiveIndex: 2 },
    config: { enabled: true, surface: { presetId: 'surface-1' } }, presetId: 'preset-draft', surfacePreset: { id: 'surface-1' }, source: 'draft' }
  const controller = createVegetationPreview({ container, onStatus: state => statuses.push(state), dependencies: {
    rendererFactory(canvas) { renderer.domElement = canvas; return renderer },
    requestFrame: () => ++nextFrame, cancelFrame() {}, makeEvent: detail => Object.assign(new Event('vegetation-preview-status'), { detail }),
    loadRenderer: async () => ({ apiMajor: 1, version: '1.0.0', mountSeedthreeCover(options) {
      mounted.push(options)
      const group = new THREE.Group()
      group.add(new THREE.Group(), new THREE.Group(), new THREE.Group())
      group.children.forEach((child, index) => { child.name = 'S3Layer_LOD' + index })
      return { group, update() {}, stats: () => ({ slots: 4, pending: 1, tiers: [{ near: 2 }], firstDrawMs: { near: 40 }, farBytes: 10 }),
        dispose() { mounted.disposed = (mounted.disposed ?? 0) + 1 } }
    } }),
    fetchModel: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }), digest: async () => 'a'.repeat(64),
    parseModel: async () => ({ scene: root, parser: { associations } }), ...overrides,
  } })
  t.after(() => controller.dispose())
  return { container, statuses, mounted, renderer, controller, input }
}

test('loads and verifies published GLB on demand, mounts the exact primitive with both preset identities', async t => {
  const view = fixture(t)
  assert.equal(view.mounted.length, 0)
  const status = await view.controller.update(view.input)
  assert.equal(status.phase, 'running')
  assert.equal(view.mounted.length, 1)
  assert.equal(view.mounted[0].mesh.userData.gltfPrimitive.gltfNodeIndex, 7)
  assert.equal(view.mounted[0].mesh.userData.gltfPrimitive.primitiveIndex, 2)
  assert.equal(view.mounted[0].presetId, 'preset-draft')
  assert.deepEqual(view.mounted[0].surfacePreset, { id: 'surface-1' })
  assert.deepEqual(status.pose, { eye: [0, 20, 30], target: [0, 5, 0], fov: 55 })
  view.controller.setCamera('mid')
  assert.deepEqual(view.controller.stats().pose.eye, [0, 71, 125])
  view.controller.setCamera('far')
  assert.deepEqual(view.controller.stats().pose.eye, [0, 105, 245])
  assert.deepEqual(view.controller.stats().firstDrawMs, { near: 40 })
  assert.equal(view.controller.stats().pending, 1)
  assert.equal(view.statuses.at(-1).phase, 'running')
})

test('rejects a GLB whose bytes do not match the published SHA-256', async t => {
  const view = fixture(t, { digest: async () => 'b'.repeat(64) })
  const status = await view.controller.update(view.input)
  assert.equal(status.phase, 'error')
  assert.match(status.error, /SHA-256/)
  assert.equal(view.mounted.length, 0)
})

test('superseding update cancels the old fetch and disposes the old cover', async t => {
  let release
  let calls = 0
  const view = fixture(t, { fetchModel: async (_url, signal) => {
    calls++
    if (calls === 1) await new Promise(resolve => { release = resolve; signal.addEventListener('abort', resolve, { once: true }) })
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(4) }
  } })
  const old = view.controller.update(view.input)
  await new Promise(resolve => setImmediate(resolve))
  const current = await view.controller.update({ ...view.input, source: 'saved' })
  release?.()
  assert.equal((await old).phase, 'cancelled')
  assert.equal(current.phase, 'running')
  assert.equal(view.mounted.length, 1)
  const switched = await view.controller.update({ ...view.input, source: 'draft' })
  assert.equal(switched.phase, 'running')
  assert.equal(view.mounted.disposed, 1)
  assert.equal(view.mounted.length, 2)
  view.controller.setCamera('far')
  assert.equal(view.controller.stats().camera, 'far')
})

test('reports unavailable renderer without fetching a model and releases the canvas on dispose', async t => {
  let fetches = 0
  const view = fixture(t, { fetchModel: async () => { fetches++; throw Error('unexpected') } })
  const status = await view.controller.update({ ...view.input, renderer: null })
  assert.equal(status.phase, 'unavailable')
  assert.equal(fetches, 0)
  view.controller.dispose()
  assert.equal(view.renderer.domElement, null, 'an absent renderer must not allocate a WebGL context')
  assert.equal(view.container.children.length, 0)
  assert.equal(view.statuses.at(-1).phase, 'disposed')
})

test('saved and draft leases share verified bytes, borrow independent primitive hosts and dispose on last release', async () => {
  const root = new THREE.Group()
  const node = new THREE.Group()
  node.position.set(7, 13, -31)
  const shared = new THREE.BoxGeometry()
  const material = new THREE.MeshStandardMaterial()
  const left = new THREE.Mesh(shared, material), right = new THREE.Mesh(shared, material)
  const other = new THREE.Mesh(new THREE.SphereGeometry(), material)
  node.add(left, right)
  root.add(node, other)
  const associations = new Map([[node, { nodes: 71 }], [left, { meshes: 61, primitives: 0 }], [right, { meshes: 61, primitives: 1 }]])
  let fetched = 0, geometriesDisposed = 0, materialsDisposed = 0
  shared.addEventListener('dispose', () => geometriesDisposed++)
  material.addEventListener('dispose', () => materialsDisposed++)
  const acquire = createPreviewModelCache({
    fetchModel: async () => { fetched++; return { ok: true, arrayBuffer: async () => new ArrayBuffer(5) } },
    digest: async () => 'a'.repeat(64), parseModel: async () => ({ scene: root, parser: { associations } }),
  })
  const model = { modelId: 1, versionId: 9779, glbUrl: '/terrain', sha256: 'a'.repeat(64) }
  const saved = acquire(model), draft = acquire(model)
  assert.equal(saved.promise, draft.promise)
  const asset = await draft.promise
  const binding = { gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 1 }
  const mesh = asset.primitive(binding), second = asset.primitive(binding)
  assert.notEqual(mesh, second)
  assert.deepEqual(mesh.userData.gltfPrimitive, binding)
  assert.equal(mesh.geometry, shared)
  assert.deepEqual(mesh.matrix.elements.slice(12, 15), [7, 13, -31])
  assert.equal(mesh.children.length, 0)
  assert.throws(() => asset.primitive({ ...binding, primitiveIndex: 2 }), /不存在/)
  saved.release()
  assert.equal(geometriesDisposed, 0)
  draft.release()
  draft.release()
  assert.deepEqual([fetched, geometriesDisposed, materialsDisposed], [1, 1, 1])
})

test('mismatched primitive identity and unreferenced surface presets cannot reach the renderer', async t => {
  const view = fixture(t)
  const result = await view.controller.update({ ...view.input, binding: { ...view.input.binding, versionId: 1 } })
  assert.equal(result.phase, 'error')
  assert.equal(view.mounted.length, 0)
  const updated = await view.controller.update({ ...view.input, config: { enabled: true, surface: { presetId: 'different' } } })
  assert.equal(updated.phase, 'running')
  assert.equal(view.mounted[0].surfacePreset, null)
})
