import assert from 'node:assert/strict'
import test from 'node:test'
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { loadFormalModels } from '../web/formal-scene-models.js'
import { gltfPrimitiveOf, tagGltfPrimitiveIdentities } from '../web/gltf-primitive-identity.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { createFormalOutline } from '../web/formal-scene-selection.js'

function row(key, id, extra = {}) {
  return { assetKey: key, name: key, ...(extra.assetSource === 'terrain' ? {} : { placementId: id }),
    position: [id, 0, 0], rotation: [0, 0, 0],
    transform: { upAxis: 'y', forwardAxis: 'z' }, ...extra }
}

function mesh() {
  const result = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  result.name = 'surface_01'
  return result
}

test('地形首先装配，等待可见帧后再接纳后台组，同一哈希仍批量实例化', async () => {
  const parent = new Group()
  const admitted = []
  const painted = Promise.withResolvers()
  const reveal = Promise.withResolvers()
  const result = loadFormalModels(parent, [row('objects', 1), row('ground', 2, { assetSource: 'terrain', meshPattern: 'surface' }), row('objects', 3)],
    async key => { admitted.push(key); return mesh() }, new AbortController().signal, assert.fail,
    async (asset, report, terrainMeshes) => {
      if (terrainMeshes) {
        assert.equal(report.count, 1)
        painted.resolve()
        await reveal.promise
      }
      return true
    })
  await painted.promise
  assert.deepEqual(admitted, ['ground'])
  reveal.resolve()
  const report = await result
  assert.deepEqual(admitted, ['ground', 'objects'])
  assert.equal(report.terrainMeshes, 1)
  assert.equal(report.count, 3)
  assert.deepEqual(report.focusBounds.min.toArray(), [.5, -.5, -.5])
  assert.deepEqual(parent.children[1].children[0].userData.placements.map(item => item.placementId), [1, 3])
})

test('空模型回收后允许下一个主体绘制，并保留失败诊断', async () => {
  const empty = new Group()
  const released = []
  const entries = [row('empty', 1), row('valid', 2)]
  const result = await loadFormalModels(new Group(), entries, async key => key === 'empty' ? empty : mesh(),
    new AbortController().signal, root => released.push(root), () => true)
  assert.deepEqual(released, [empty])
  assert.equal(result.count, 1)
  assert.deepEqual(result.failures.map(failure => failure.name), ['empty'])
})

test('解析完成时槽位已取消则释放迟到模型并停止下一项', async () => {
  const controller = new AbortController()
  const released = []
  const parsed = mesh()
  const parent = new Group()
  const result = loadFormalModels(parent, [row('first', 1), row('later', 2)], async key => {
    assert.equal(key, 'first')
    controller.abort()
    return parsed
  }, controller.signal, asset => released.push(asset), assert.fail)
  await assert.rejects(result, { name: 'AbortError' })
  assert.deepEqual(released, [parsed])
  assert.equal(parent.children.length, 0)
})

test('相同哈希的发布版本有独立挂载根，实例批次保留来源图元', async () => {
  const root = new Group()
  const places = [1, 2, 3].map((id, index) => ({
    ...row('shared', id, { assetSource: 'terrain', meshPattern: 'surface' }),
    modelId: 7, versionId: index < 2 ? 8 : 9,
  }))
  const mounts = []
  await loadFormalModels(root, places, async () => {
    const source = mesh()
    source.userData.seedthreePrimitive = { mesh: 2, primitive: 1 }
    return source
  }, new AbortController().signal, assert.fail, asset => {
    mounts.push(asset.userData)
    asset.traverse(node => {
      if (node.isMesh) {
        assert.deepEqual(node.userData.gltfPrimitive, { mesh: 2, primitive: 1 })
        assert.equal(node.userData.seedthreePrimitive, undefined)
      }
    })
    return true
  })
  assert.deepEqual(mounts, [
    { assetKey: 'shared', assetSource: 'terrain', modelId: 7, versionId: 8 },
    { assetKey: 'shared', assetSource: 'terrain', modelId: 7, versionId: 9 },
  ])
  assert.equal(root.children[0].children[0].isInstancedMesh, true)
})

test('GLTF 标记只写通用身份，读取端兼容旧绑定', () => {
  const root = new Group()
  const node = new Group()
  const primitive = mesh()
  root.add(node)
  node.add(primitive)
  const associations = new Map([[node, { nodes: 4 }], [primitive, { meshes: 2, primitives: 1 }]])
  tagGltfPrimitiveIdentities({ scene: root, parser: { associations } })
  assert.deepEqual(primitive.userData.gltfPrimitive,
    { gltfNodeIndex: 4, gltfMeshIndex: 2, primitiveIndex: 1 })
  assert.equal(primitive.userData.seedthreePrimitive, undefined)
  assert.deepEqual(gltfPrimitiveOf({ seedthreePrimitive: { legacy: true } }), { legacy: true })
})

test('同哈希普通摆放跨模型版本只解析一次，射线命中仍对应原始发布身份', async () => {
  const root = new Group()
  const places = [[1, 8], [2, 9], [1, 10]].map(([modelId, versionId], i) =>
    ({ ...row('shared', i + 1), modelId, versionId }))
  let parses = 0
  await loadFormalModels(root, places, async () => { parses++; return mesh() },
    new AbortController().signal, assert.fail, () => true)
  assert.equal(parses, 1)
  assert.equal(root.children.length, 1)
  const batch = root.children[0].children[0]
  assert.equal(batch.isInstancedMesh, true)
  for (const [index, place] of places.entries()) {
    const ray = new Raycaster(new Vector3(place.position[0], 0, 3), new Vector3(0, 0, -1))
    const [hit] = ray.intersectObject(root)
    assert.equal(hit.instanceId, index)
    assert.deepEqual(hit.object.userData.placements[hit.instanceId], place)
  }
})

test('同一哈希下普通、植被绑定和地形各自成批，绑定的同版本摆放共享实例根', async () => {
  const root = new Group()
  const place = (id, versionId, extra = {}) => ({ ...row('shared', id, extra), modelId: 7, versionId })
  const entries = [place(1, 8), place(2, 8, { vegetationBound: true }), place(3, 8, { vegetationBound: true }),
    place(4, 9, { vegetationBound: true }), place(5, 8, { assetSource: 'terrain', meshPattern: 'surface' }), place(6, 9)]
  const batches = []
  await loadFormalModels(root, entries, async () => mesh(), new AbortController().signal, assert.fail,
    (asset, report, terrainMeshes) => {
      asset.traverse(node => {
        if (node.isMesh) batches.push([node.userData.placements.map(row => row.placementId), terrainMeshes,
          asset.userData.modelId, asset.userData.versionId, asset.userData.vegetationBound])
      })
      return true
    })
  assert.deepEqual(batches, [
    [[undefined], 1, 7, 8, undefined], [[1, 6], 0, undefined, undefined, undefined],
    [[2, 3], 0, 7, 8, true], [[4], 0, 7, 9, true],
  ])
})

test('地形先绘制，启用的林带随后接纳；停用时保留目录顺序和实例拾取身份', async () => {
  for (const enabled of [true, false]) {
    const root = new Group()
    const forest = { modelId: 9757, versionId: 9764, vegetationBound: true, vegetationEnabled: enabled }
    const entries = [row('building', 1), { ...row('disabled', 2), vegetationBound: true, vegetationEnabled: false },
      row('terrain', 3, { assetSource: 'terrain', meshPattern: 'surface' }), row('bridge', 4), ...[5, 6].map(id => ({ ...row('forest', id), ...forest }))]
    const requests = []
    await loadFormalModels(root, entries, async key => { requests.push(key); return mesh() },
      new AbortController().signal, assert.fail, () => true)
    assert.deepEqual(requests, enabled ? ['terrain', 'forest', 'building', 'disabled', 'bridge']
      : ['terrain', 'building', 'disabled', 'bridge', 'forest'])
    const [hit] = new Raycaster(new Vector3(6, 0, 3), new Vector3(0, 0, -1)).intersectObject(root)
    assert.equal(hit.instanceId, 1)
    assert.deepEqual(hit.object.userData.placements[hit.instanceId], entries.at(-1))
  }
})

test('省略网格前缀时只有地形根下的全部网格着色和扩大裁剪范围', async () => {
  const root = new Group()
  const entries = [row('shared', 1), row('shared', 100, { assetSource: 'terrain' })]
  const extension = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 10, radius: 1000, fadeStart: 200, fadeEnd: 300 },
  })
  try {
    const report = await loadFormalModels(root, entries, async () => new Group().add(mesh(), mesh()),
      new AbortController().signal, assert.fail, () => true, extension)
    assert.equal(report.terrainMeshes, 2)
    assert.equal(report.focusBounds.max.x, 1.5)
    assert.equal(report.loadedBounds.max.x, 100.5)
    for (const asset of root.children) asset.traverse(node => {
      if (node.isMesh) assert.equal(node.material.customProgramCacheKey().includes(':terrain-bend'),
        asset.userData.assetSource === 'terrain')
    })
  } finally { extension.dispose() }
})

test('远距模型实例移位后，拾取身份和描边包围盒使用相同位置', async () => {
  const root = new Group()
  const placements = [110, 130].map((x, index) => ({ ...row('bridge', index + 1), position: [x, 0, 0] }))
  const terrain = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 10, radius: 100, fadeStart: 200, fadeEnd: 300 },
  })
  try {
    await loadFormalModels(root, placements, async () => mesh(), new AbortController().signal,
      assert.fail, () => true, terrain)
    const batch = root.children[0].children[0]
    assert.equal(batch.isInstancedMesh, true)
    const matrix = new Matrix4()
    batch.getMatrixAt(0, matrix)
    assert.equal(matrix.elements[13], -50)
    batch.getMatrixAt(1, matrix)
    assert.equal(matrix.elements[13], -72)

    const outline = createFormalOutline(root, [1])
    try {
      assert.deepEqual(outline.placementIds, [1])
      const bounds = outline.bounds()
      assert.equal(bounds.min.y, -50.5)
      const ray = new Raycaster(new Vector3(110, -50, 3), new Vector3(0, 0, -1))
      const [hit] = ray.intersectObject(root)
      assert.equal(hit.instanceId, 0)
      assert.equal(hit.object.userData.placements[hit.instanceId].placementId, 1)
      const line = outline.root.children[0]
      assert.deepEqual(new Vector3().setFromMatrixPosition(line.matrix).toArray(), [110, -50, 0])
    } finally {
      outline.dispose()
    }
  } finally {
    terrain.dispose()
  }
})

test('原生 GLB 内嵌实例按摆放根变换后的世界坐标弯曲', async () => {
  const root = new Group()
  const placement = { ...row('native', 9), position: [100, 0, 0] }
  const terrain = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 0, radius: 100, fadeStart: 200, fadeEnd: 300 },
  })
  try {
    await loadFormalModels(root, [placement], async () => {
      const scene = new Group()
      const native = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 1)
      native.setMatrixAt(0, new Matrix4().makeTranslation(20, 0, 0))
      native.instanceMatrix.needsUpdate = true
      scene.add(native, mesh())
      return scene
    }, new AbortController().signal, assert.fail, () => true, terrain)
    let native
    root.traverse(node => { if (node.isInstancedMesh) native = node })
    assert.equal(native.isInstancedMesh, true)
    const matrix = new Matrix4()
    native.getMatrixAt(0, matrix)
    assert.equal(matrix.elements[12], 20)
    assert.equal(matrix.premultiply(native.matrixWorld).elements[13], -72)
    const outline = createFormalOutline(root, [9])
    try {
      assert.equal(outline.bounds().min.y, -72.5)
      assert.equal(outline.bounds().max.y, -49.5)
    } finally { outline.dispose() }
    const ray = new Raycaster(new Vector3(120, -72, 3), new Vector3(0, 0, -1))
    const [hit] = ray.intersectObject(root)
    assert.equal(hit.instanceId, 0)
    assert.equal(hit.object.userData.placements[hit.instanceId].placementId, 9)
  } finally {
    terrain.dispose()
  }
})
