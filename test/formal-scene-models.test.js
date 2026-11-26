import assert from 'node:assert/strict'
import test from 'node:test'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { loadFormalModels } from '../web/formal-scene-models.js'

function row(key, id, terrainPattern) {
  return { assetKey: key, name: key, placementId: id, position: [id, 0, 0], rotation: [0, 0, 0],
    transform: { upAxis: 'y', forwardAxis: 'z' }, terrainPattern }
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
  const result = loadFormalModels(parent, [row('objects', 1), row('ground', 2, 'surface'), row('objects', 3)],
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
    ...row('shared', id, 'surface'), modelId: 7, versionId: index < 2 ? 8 : 9,
  }))
  const mounts = []
  await loadFormalModels(root, places, async () => {
    const source = mesh()
    source.userData.seedthreePrimitive = { mesh: 2, primitive: 1 }
    return source
  }, new AbortController().signal, assert.fail, asset => {
    mounts.push(asset.userData)
    asset.traverse(node => {
      if (node.isMesh) assert.deepEqual(node.userData.seedthreePrimitive, { mesh: 2, primitive: 1 })
    })
    return true
  })
  assert.deepEqual(mounts, [{ assetKey: 'shared', modelId: 7, versionId: 8 }, { assetKey: 'shared', modelId: 7, versionId: 9 }])
  assert.equal(root.children[0].children[0].isInstancedMesh, true)
})
