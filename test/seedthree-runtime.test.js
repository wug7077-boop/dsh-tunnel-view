import test from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import { build } from 'esbuild'

const modules = {
  engine: ['assignSlotsToSpecies', 'acquireSeedthreeExemplar', 'releaseSeedthreeExemplar', 'seedthreeExemplarCacheKey', 'updateFarCardRows'],
  streamer: ['assignTreeTiers', 'SeedthreeStreamer', '__testResetBucketBudgetFrame'],
  bindings: ['tagSeedthreePrimitives', 'resolveSeedthreeBindings'],
  '../forest/terrain': ['createTerrainHeightSampler', 'createTerrainSurfaceSampler'],
  'far-cards/budget': ['reserveFarCardBytes', 'farCardBudgetStats'],
  'far-cards/cooperative-work': ['runCooperativeWork'],
  'viewport-admission': ['SeedthreeViewportAdmission'],
  'wind-scope': ['getSeedthreeWind', 'runWithSeedthreeWindScope'],
}
const source = Object.entries(modules).map(([module, names]) =>
  `export { ${names.join(', ')} } from './packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/${module}'`).join('\n')
const compiled = await build({ stdin: { contents: source, resolveDir: process.cwd() }, bundle: true, write: false,
  format: 'esm', platform: 'node', logLevel: 'error', minify: true })
const runtime = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'))

test('共用红枫模板按最终引用释放，包括 TSL 材质加载的贴图', async () => {
  let disposed = 0
  let requested = 0
  const params = { species: 'redMaple', seed: 8812, controls: {}, lod: {}, level: 'LOD2',
    loadTexture: async () => {
      requested++
      const texture = new THREE.DataTexture(new Uint8Array([44, 112, 51, 255]), 1, 1)
      texture.addEventListener('dispose', () => disposed++)
      return texture
    } }
  const key = runtime.seedthreeExemplarCacheKey({ ...params, assetBase: 'assets', sunUuid: 'none' })
  const [a, b] = await Promise.all([runtime.acquireSeedthreeExemplar(params), runtime.acquireSeedthreeExemplar(params)])
  assert.ok(a?.isObject3D)
  assert.equal(a, b)
  let vertices = 0
  a.traverse(o => vertices += o.geometry?.getAttribute('position').count ?? 0)
  assert.ok(vertices > 100)
  runtime.releaseSeedthreeExemplar(key, a)
  assert.equal(disposed, 0)
  runtime.releaseSeedthreeExemplar(key, b)
  assert.ok(requested >= 7)
  assert.equal(disposed, requested)
})

test('三环、地形插值、树位混交和视锥', () => {
  const slots = [3, 12, 33, 110].map(d => new THREE.Matrix4().makeTranslation(0, 0, -d))
  assert.deepEqual([...runtime.assignTreeTiers(slots, new THREE.Vector3(), { nearRadius: 8, middleRadius: 20, farRadius: 80 })], [0, 1, 2, 3])
  assert.deepEqual(runtime.assignSlotsToSpecies(96, [2, 5], 8812), runtime.assignSlotsToSpecies(96, [2, 5], 8812))
  const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 10,2,0, 0,4,10], 3))
  const terrain = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial(), 2)
  terrain.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0, 2, 0))
  const deform = p => { p.y -= p.x ** 2 / 20 }
  const sample = runtime.createTerrainHeightSampler(terrain, 50, deform)
  assert.ok(Math.abs(sample(2, 3) - 2.6) < 1e-9)
  assert.equal(sample(20, 20), null)
  const normal = runtime.createTerrainSurfaceSampler(terrain, 50, deform)(2, 3)
  assert.equal(normal.y, sample(2, 3))
  assert.ok(normal.ny > 0 && normal.nx > 0)
  const view = new runtime.SeedthreeViewportAdmission()
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500)
  view.update({ cameraWorld: camera.matrixWorld, projection: camera.projectionMatrix, widthCss: 640, heightCss: 640 })
  const box = new THREE.Box3(new THREE.Vector3(-1,-1,-20), new THREE.Vector3(1,1,-18))
  assert.equal(view.priority(box), 0)
  assert.equal(view.priority(box.translate(new THREE.Vector3(100,0,0))), 2)
})

test('多 primitive 绑定只命中对应发布面，保留停用预设并诊断缺失', () => {
  const root = new THREE.Group(), group = new THREE.Group()
  const meshes = [new THREE.Mesh(), new THREE.Mesh()]
  root.add(group); group.add(...meshes)
  const associations = new Map([[group, { nodes: 71, meshes: 8 }]])
  meshes.forEach((m, i) => associations.set(m, { meshes: 8, primitives: i }))
  runtime.tagSeedthreePrimitives({ scene: root, parser: { associations } })
  meshes.forEach(mesh => {
    const expected = { gltfNodeIndex: 71, gltfMeshIndex: 8, primitiveIndex: meshes.indexOf(mesh) }
    assert.deepEqual(mesh.userData.gltfPrimitive, expected)
    assert.deepEqual(mesh.userData.seedthreePrimitive, expected)
  })
  const asset = { modelId: 1, versionId: 9779 }
  const input = { ...asset, presets: [{ id: 'trees', config: { enabled: false } }],
    meshes: [0,1,2].map(i => ({ meshNodeId: i, gltfNodeIndex: 71, gltfMeshIndex: 8, primitiveIndex: i, presetId: i ? 'trees' : null })) }
  const result = runtime.resolveSeedthreeBindings(root, input, asset)
  assert.deepEqual(result.bindings.map(b => b.mesh), [meshes[1]])
  assert.deepEqual(meshes[1].userData.gltfPrimitive, { gltfNodeIndex: 71, gltfMeshIndex: 8, primitiveIndex: 1 })
  for (const mesh of meshes) delete mesh.userData.gltfPrimitive
  assert.deepEqual(runtime.resolveSeedthreeBindings(root, input, asset).bindings.map(b => b.mesh), [meshes[1]])
  assert.equal(result.bindings[0].config.enabled, false)
  assert.match(result.diagnostics[0], /71\/8\/2/)
})

test('旧卡在同帧连续换层留下不相邻的 GPU 更新区间', () => {
  const slots = [1,2,3,4,5].map(d => new THREE.Matrix4().makeTranslation(d, 0, 0))
  const im = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial(), 5)
  im.userData.cards = [new THREE.Matrix4()]
  im.geometry.setAttribute('aTreeOrigin', new THREE.InstancedBufferAttribute(new Float32Array(20), 4))
  for (const slot of [0,4]) runtime.updateFarCardRows({ cards: [{ im, k: 1 }] }, slots, [{ slot, visible: true }])
  assert.deepEqual(im.instanceMatrix.updateRanges, [{ start: 0, count: 16 }, { start: 64, count: 16 }])
  assert.deepEqual(im.geometry.getAttribute('aTreeOrigin').updateRanges, [{ start: 0, count: 4 }, { start: 16, count: 4 }])
})

test('分片取消回收后可重试，风与两个 renderer 的在途预算相互独立', async () => {
  let cleanup = 0, checks = 0
  function* work() { try { yield; return 42 } finally { cleanup++ } }
  assert.equal(await runtime.runCooperativeWork(work(), async () => ++checks < 2), null)
  assert.equal(await runtime.runCooperativeWork(work(), async () => true), 42)
  assert.equal(cleanup, 2)
  const a = {}, b = {}
  const sharedA = [0,1].map(() => runtime.reserveFarCardBytes(a, 'redMaple', 8, 10))
  const uniqueB = runtime.reserveFarCardBytes(b, 'beech', 7, 10)
  assert.equal(runtime.reserveFarCardBytes(a, 'oak', 8, 10), null)
  sharedA[0].release()
  assert.equal(runtime.farCardBudgetStats(a).used, 8)
  sharedA[1].release()
  assert.equal(runtime.farCardBudgetStats(a).used, 0)
  assert.equal(runtime.farCardBudgetStats(b).reserved, 7)
  uniqueB.release()
  const before = runtime.getSeedthreeWind()
  assert.throws(() => runtime.runWithSeedthreeWindScope({ strength: .8, speed: 2 }, () => {
    assert.equal(runtime.getSeedthreeWind().strength, .8)
    throw new Error('draw')
  }), /draw/)
  assert.deepEqual(runtime.getSeedthreeWind(), before)
})

test('暂停视口的分片候选不阻塞其它视口，当恢复时仍可完成', () => {
  function streamer(count, x) {
    const ex = new THREE.Group()
    const source = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial(), count)
    ex.add(source)
    return new runtime.SeedthreeStreamer({
      slots: [new THREE.Matrix4().makeTranslation(x, 0, 0)], chunks: [{ idx: [0], cx: x, cz: 0, r: 1 }],
      exemplars: [ex, ex, ex], farCard: null, layers: [new THREE.Group(),new THREE.Group(),new THREE.Group()],
      seed: 1, nearRadius: 50, middleRadius: 100, farRadius: 150,
    })
  }
  const paused = streamer(4096, 0), active = streamer(1, 15)
  try {
    runtime.__testResetBucketBudgetFrame()
    paused.update(0, 0, 0)
    assert.equal(paused.builtCount, 0)
    assert.ok(paused.pendingCount > 0)
    runtime.__testResetBucketBudgetFrame()
    active.update(0, 0, 0)
    assert.equal(active.builtCount, 1)
    for (let i = 0; i < 100 && paused.pendingCount; i++) {
      runtime.__testResetBucketBudgetFrame()
      paused.update(0, 0, 0)
    }
    assert.equal(paused.builtCount, 1)
  } finally {
    paused.dispose()
    active.dispose()
  }
})
