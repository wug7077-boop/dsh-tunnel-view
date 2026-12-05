import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as THREE from 'three'
import { build } from 'esbuild'

const modules = {
  engine: ['assignSlotsToSpecies', 'acquireSeedthreeExemplar', 'releaseSeedthreeExemplar', 'seedthreeExemplarCacheKey', 'updateFarCardRows',
    'createTreesExemplar', 'prepareNearSourceCapture', 'createStaticTreeBucketSet', 'updateStaticTreeBucketSet', 'rebinTreeBucketSet', 'buildStaticTreeBucketSetSteps', 'disposeTreeBucketSet'],
  streamer: ['assignTreeTiers', 'SeedthreeStreamer', '__testResetBucketBudgetFrame'],
  bindings: ['tagSeedthreePrimitives', 'resolveSeedthreeBindings'],
  '../forest/poisson': ['poissonDiscSampler'],
  '../forest/terrain': ['createTerrainSamplers', 'createTerrainHeightSampler', 'createTerrainSurfaceSampler'],
  'far-cards/budget': ['reserveFarCardBytes', 'farCardBudgetStats'],
  'far-cards/cooperative-work': ['runCooperativeWork'],
  'viewport-admission': ['SeedthreeViewportAdmission'],
  'wind-scope': ['getSeedthreeWind', 'runWithSeedthreeWindScope'],
}
const source = Object.entries(modules).map(([module, names]) =>
  `export { ${names.join(', ')} } from './${module}'`).join('\n')
const compiled = await build({ stdin: { contents: source, resolveDir: fileURLToPath(new URL('../src/frontend/src/scene-runtime/seedthree', import.meta.url)) },
  bundle: true, write: false,
  format: 'esm', platform: 'node', logLevel: 'error', minify: true })
const runtime = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'))

test('巨人柱近源捕获同时包含实体茎和透明刺片，共用单株栽植矩阵', async () => {
  const { exemplar } = await runtime.createTreesExemplar({ species: 'saguaro', seed: 8812, controls: {}, lod: {}, level: 'LOD0' })
  const sources = []
  exemplar.traverse(node => { if (node.isMesh) sources.push(node) })
  assert.equal(sources.length, 2)
  const capture = runtime.prepareNearSourceCapture(exemplar)
  const meshes = [...capture.source.children]
  const disposed = []
  for (const mesh of meshes) {
    for (const resource of [mesh.geometry, mesh, mesh.material]) {
      resource.addEventListener('dispose', () => disposed.push(resource))
    }
  }
  for (const source of sources) {
    source.material.addEventListener('dispose', () => assert.fail('shared material released'))
    source.geometry.addEventListener('dispose', () => assert.fail('shared geometry released'))
  }
  try {
    assert.deepEqual(meshes.map(mesh => mesh.geometry.index.count), [29184, 12096])
    assert.ok(meshes.every(mesh => mesh.isInstancedMesh && mesh.count === 1))
    assert.equal(meshes[0].material.alphaTest, 0)
    assert.ok(meshes[1].material.alphaTest > 0)
  } finally { capture.release() }
  capture.release()
  assert.equal(capture.source.children.length, 0)
  assert.equal(disposed.length, 6)
  assert.equal(new Set(disposed).size, 6)
})

test('复合子网格保留局部姿态和材质，共同重采地高、分层和释放', () => {
  const tree = new THREE.Group(), branch = new THREE.Group()
  const stem = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
  const materials = [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()]
  const spines = new THREE.Mesh(new THREE.BoxGeometry(), materials)
  tree.position.set(80, 2, 0)
  tree.add(stem, branch)
  branch.position.set(1, 3, 0)
  branch.rotation.z = Math.PI / 2
  spines.position.x = 2
  branch.add(spines)
  const slots = [0, 1].map(x => new THREE.Matrix4().makeTranslation(x * 10, x, 0))
  const buckets = runtime.createStaticTreeBucketSet(tree, slots, 7)
  const centers = []
  for (const part of buckets.meshParts) {
    part.geometry.computeBoundingBox()
    centers.push(part.geometry.boundingBox.getCenter(new THREE.Vector3()).toArray())
    assert.equal(part.count, 2)
    assert.ok(part.frustumCulled)
  }
  assert.deepEqual(centers, [[0, 0, 0], [1, 5, 0]])
  assert.equal(buckets.meshParts[0].material, stem.material)
  assert.equal(buckets.meshParts[1].material, materials)
  assert.notEqual(buckets.meshParts[1].geometry, spines.geometry)
  const high = new THREE.Matrix4().makeTranslation(10, 200, 0)
  slots[1] = high
  assert.ok(runtime.updateStaticTreeBucketSet(buckets, slots, [1]))
  const matrix = new THREE.Matrix4()
  for (const part of buckets.meshParts) {
    part.getMatrixAt(1, matrix)
    assert.ok(matrix.equals(high))
    assert.deepEqual(part.instanceMatrix.updateRanges, [{ start: 16, count: 16 }])
    assert.ok(part.boundingSphere.containsPoint(new THREE.Vector3(10, 201, 0)))
  }
  runtime.rebinTreeBucketSet(buckets, [1], slots)
  const group = new THREE.Group()
  let freed = 0
  for (const part of buckets.meshParts) {
    group.add(part)
    part.getMatrixAt(0, matrix)
    assert.ok(matrix.equals(high))
    assert.equal(part.count, 1)
    for (const resource of [part, part.geometry]) resource.addEventListener('dispose', () => freed++)
  }
  runtime.disposeTreeBucketSet(buckets)
  assert.equal(group.children.length, 0)
  assert.equal(freed, 4)
})

test('多子网格的实际行数触发分片建桶，取消时只释放已分配的私有缓冲', () => {
  const tree = new THREE.Group()
  let clones = 0, freed = 0
  for (let i = 0; i < 2; i++) {
    const geometry = new THREE.BoxGeometry()
    const clone = geometry.clone.bind(geometry)
    geometry.clone = () => {
      const copy = clone()
      clones++
      copy.addEventListener('dispose', () => freed++)
      return copy
    }
    tree.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()))
  }
  const slots = Array.from({ length: 600 }, () => new THREE.Matrix4())
  const steps = runtime.buildStaticTreeBucketSetSteps(tree, slots, 0)
  assert.equal(steps.next().done, false)
  assert.equal(steps.next().done, false)
  assert.equal(clones, 2)
  assert.equal(freed, 0)
  steps.return()
  assert.equal(freed, 2)
})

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
  const capture = runtime.prepareNearSourceCapture(a)
  assert.equal(capture.source.children.filter(mesh => !mesh.userData.isTreeCard).length, 1)
  capture.release()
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

test('反向深度视口将远裁面以外的树桶排在预加载区之外', () => {
  const view = new runtime.SeedthreeViewportAdmission()
  const camera = new THREE.PerspectiveCamera(45, 1, 1, 30)
  camera._reversedDepth = true
  camera.updateProjectionMatrix()
  view.update({ projection: camera.projectionMatrix, cameraWorld: camera.matrixWorld,
    widthCss: 640, heightCss: 640, reversedDepth: camera.reversedDepth })
  const box = new THREE.Box3(new THREE.Vector3(-1, -1, -25), new THREE.Vector3(1, 1, -24))
  assert.equal(view.priority(box), 0)
  assert.equal(view.priority(box.translate(new THREE.Vector3(0, 0, -10))), 2)
})

test('泊松邻域加速保留旧仓在矩形与窄条地形上的种植序列', () => {
  for (const [width, depth, expected] of [
    [16, 12, 'e1900446fdac966af4e56042df0ef4a9e7232d987b98d70a3de5059b5fe58929'],
    [2, 12, 'dcb554b9d7c7b8d6992e3b12c9e7963239d7babbbb464c9322efa781b1e269d4'],
    [12, 2, '072789eb5434ca1b27fb8618cdecbb91c1343c9d3e82d80bd7baeff92dc08599'],
  ]) {
    let seed = 777
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
    const points = runtime.poissonDiscSampler(width, depth, 1, random, 2)
    // 量化到微米以容纳不同平台上三角函数的末位舍入。
    const coordinates = points.map(({ x, z }) => [Math.round(x * 1e6), Math.round(z * 1e6)])
    assert.equal(createHash('sha256').update(JSON.stringify(coordinates)).digest('hex'), expected)
  }
})

test('同一地形面的高度和法线共享一次建格及实例移动后的重建', t => {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0, 0, 0, 10], 3))
  geometry.setIndex([0, 1, 2])
  const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial(), 1)
  const readIndex = t.mock.method(geometry.index, 'getX')
  const { heightAt, surfaceAt } = runtime.createTerrainSamplers(mesh)
  assert.equal(readIndex.mock.callCount(), 3)
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(100, 7, 0))
  mesh.instanceMatrix.needsUpdate = true
  assert.ok(Math.abs(surfaceAt(102, 2).y - 7) < 1e-9)
  assert.ok(Math.abs(heightAt(102, 2) - 7) < 1e-9)
  assert.equal(heightAt(2, 2), null)
  assert.equal(readIndex.mock.callCount(), 6)
})

test('TypedArray CSR 紧凑空间哈希支持负坐标、多面重叠、峭壁最近点及 32 万面大地形高速建格', () => {
  // 1) 负坐标 + 上下双层重叠（取最高面）+ 垂直峭壁最近点回退。
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    // 底板 y=0（负象限）
    -100, 0, -100,  -80, 0, -100,  -100, 0, -80,
    // 顶面 y=12（覆盖同一 XZ）
    -100, 12, -100,  -80, 12, -100,  -100, 12, -80,
    // 垂直峭壁面（XZ 投影退化为线段，x=50, z∈[0,10], y∈[0,20]）
    50, 0, 0,  50, 0, 10,  50, 20, 0,
  ], 3))
  geo.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8])
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial())
  const { heightAt, surfaceAt } = runtime.createTerrainSamplers(mesh, 10)
  assert.equal(heightAt(-96, -96), 12)
  const topSample = surfaceAt(-96, -96)
  assert.equal(topSample.y, 12)
  assert.equal(topSample.ny, 1)
  const cliffSample = surfaceAt(50.5, 2)
  assert.ok(cliffSample !== null, '垂直峭壁应命中最近点 pass')
  assert.ok(Math.abs(cliffSample.x - 50) < 1e-6)
  assert.ok(Math.abs(cliffSample.nx) > 0.99)
  assert.equal(heightAt(999, 999), null)

  // 2) 320,000 面（400×400×2）索引地形网格建格 + 1000 次采样性能与精度验证。
  const N = 400
  const verts = new Float32Array((N + 1) * (N + 1) * 3)
  for (let z = 0; z <= N; z++) {
    for (let x = 0; x <= N; x++) {
      const i = (z * (N + 1) + x) * 3
      const wx = x * 5 - 1000
      const wz = z * 5 - 1000
      verts[i] = wx
      verts[i + 1] = 0.02 * wx + 0.03 * wz + 50
      verts[i + 2] = wz
    }
  }
  const indices = new Uint32Array(N * N * 6)
  let ptr = 0
  for (let z = 0; z < N; z++) {
    for (let x = 0; x < N; x++) {
      const a = z * (N + 1) + x
      const b = a + 1
      const c = a + (N + 1)
      const d = c + 1
      indices[ptr++] = a; indices[ptr++] = c; indices[ptr++] = b
      indices[ptr++] = b; indices[ptr++] = c; indices[ptr++] = d
    }
  }
  const bigGeo = new THREE.BufferGeometry()
  bigGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3))
  bigGeo.setIndex(new THREE.BufferAttribute(indices, 1))
  const bigMesh = new THREE.Mesh(bigGeo, new THREE.MeshBasicMaterial())

  const t0 = performance.now()
  const bigSampler = runtime.createTerrainSamplers(bigMesh, 50)
  const buildMs = performance.now() - t0
  assert.ok(buildMs < 2000, `32 万面建格耗时应远低于 2s，实际 ${buildMs.toFixed(1)} ms`)

  const t1 = performance.now()
  for (let k = 0; k < 1000; k++) {
    const x = -900 + (k * 1.7) % 1800
    const z = -900 + (k * 2.3) % 1800
    const y = bigSampler.heightAt(x, z)
    const expected = 0.02 * x + 0.03 * z + 50
    assert.ok(y !== null && Math.abs(y - expected) < 1e-3, `(${x},${z}) 采样误差过大: ${y} vs ${expected}`)
  }
  const queryMs = performance.now() - t1
  assert.ok(queryMs < 1500, `1000 次采样耗时应低于 1.5s，实际 ${queryMs.toFixed(1)} ms`)
})

test('TypedArray CSR 保护跨越 2^31 单元边界、过滤更近共线退化面、支持多次哈希扩容及重入采样', () => {
  // 1) 跨越 2^31 单元边界（cellSize=1，高度 7）不得因 Int32 按位截断丢失采样。
  const bigShift = 2147483647.5
  const shiftGeo = new THREE.BufferGeometry()
  shiftGeo.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 7, 0,  4, 7, 0,  0, 7, 4,
  ], 3))
  const shiftMesh = new THREE.Mesh(shiftGeo, new THREE.MeshBasicMaterial())
  shiftMesh.position.set(bigShift, 0, bigShift)
  const shiftSamplers = runtime.createTerrainSamplers(shiftMesh, 1)
  assert.ok(Math.abs(shiftSamplers.heightAt(bigShift + 1, bigShift + 1) - 7) < 1e-6)
  assert.ok(Math.abs(shiftSamplers.surfaceAt(bigShift + 1, bigShift + 1).y - 7) < 1e-6)
  assert.equal(shiftSamplers.heightAt(0, 0), null)

  // 2) 更近的共线退化三角形不得压掉后续有效垂直峭壁。
  const cliffGeo = new THREE.BufferGeometry()
  cliffGeo.setAttribute('position', new THREE.Float32BufferAttribute([
    // 共线退化三角形：离探测点 (10.1, *, 2) 极近（x=10.1），面积为 0
    10.1, 0, 2,  10.1, 5, 2,  10.1, 10, 2,
    // 有效垂直峭壁：稍远（x=12），法线沿 X 轴
    12, 0, 0,  12, 0, 10,  12, 10, 0,
  ], 3))
  const cliffMesh = new THREE.Mesh(cliffGeo, new THREE.MeshBasicMaterial())
  const cliffSamplers = runtime.createTerrainSamplers(cliffMesh, 20)
  const hit = cliffSamplers.surfaceAt(10.1, 2)
  assert.ok(hit !== null, '共线退化面后方的有效峭壁应正常命中')
  assert.ok(Math.abs(hit.x - 12) < 1e-6)
  assert.ok(Math.abs(hit.nx) > 0.99)

  // 3) 触发多次 growTable() 扩容（100 个分散三角形跨越 >2000 独立单元，远超初始容量 128）。
  const count = 200
  const spreadPos = new Float32Array(count * 9)
  for (let i = 0; i < count; i++) {
    const ox = i * 25
    const oz = (i % 10) * 25
    const off = i * 9
    spreadPos[off] = ox; spreadPos[off + 1] = i + 1; spreadPos[off + 2] = oz
    spreadPos[off + 3] = ox + 5; spreadPos[off + 4] = i + 1; spreadPos[off + 5] = oz
    spreadPos[off + 6] = ox; spreadPos[off + 7] = i + 1; spreadPos[off + 8] = oz + 5
  }
  const spreadGeo = new THREE.BufferGeometry()
  spreadGeo.setAttribute('position', new THREE.BufferAttribute(spreadPos, 3))
  const spreadMesh = new THREE.Mesh(spreadGeo, new THREE.MeshBasicMaterial())
  const spreadSamplers = runtime.createTerrainSamplers(spreadMesh, 1)
  for (let i = 0; i < count; i++) {
    const ox = i * 25 + 1
    const oz = (i % 10) * 25 + 1
    assert.ok(Math.abs(spreadSamplers.heightAt(ox, oz) - (i + 1)) < 1e-9)
  }

  // 4) deform 回调重入 heightAt/surfaceAt 时不得破坏外层临时向量。
  const flatGeo = new THREE.BufferGeometry()
  flatGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 3, 0, 10, 3, 0, 0, 3, 10], 3))
  const flatMesh = new THREE.Mesh(flatGeo, new THREE.MeshBasicMaterial())
  let nested = false
  let innerY = null
  const reentrant = runtime.createTerrainSamplers(flatMesh, 20, p => {
    if (!nested) {
      nested = true
      innerY = reentrant.heightAt(2, 2)
    }
    p.y += 1
  })
  assert.equal(reentrant.heightAt(1, 1), 4)
  assert.equal(innerY, 4)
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
