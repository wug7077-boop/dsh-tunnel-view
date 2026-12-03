import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCatalog } from '../dist/management/store.js'
import { sceneAssets } from '../dist/management/scene-assets.js'

function glb() {
  const document = {
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [3] }],
    nodes: [{}, {}, {}, { name: 'Canopy', mesh: 4 }],
    meshes: [{}, {}, {}, {}, { primitives: [
      { attributes: { POSITION: 0 }, indices: 1 },
      { attributes: { POSITION: 2 }, mode: 5 },
      { attributes: { POSITION: 3 }, mode: 1 },
    ] }],
    accessors: [
      { count: 5, min: [-1, 0, -1], max: [1, 2, 1] }, { count: 9 }, { count: 4 }, { count: 6 },
    ],
  }
  let json = Buffer.from(JSON.stringify(document))
  const paddedSize = Math.ceil(json.length / 4) * 4
  json = Buffer.concat([json, Buffer.alloc(paddedSize - json.length, 0x20)])
  const total = 12 + 8 + json.length
  const header = Buffer.alloc(20)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(total, 8)
  header.writeUInt32LE(json.length, 12)
  header.writeUInt32LE(0x4e4f534a, 16)
  return Buffer.concat([header, json])
}

test('published asset service exposes exact primitive identities from stored GLB for older catalog rows', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-published-assets-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await mkdir(join(dataDir, 'assets'))
  const bytes = glb()
  await writeFile(join(dataDir, 'assets', 'published.glb'), bytes)
  const now = new Date().toISOString()
  await writeFile(join(dataDir, 'catalog.json'), JSON.stringify({
    schemaVersion: 1, nextId: 100,
    templates: [{ id: 6, modelId: 1, name: 'Test canopy', createdAt: now, codePrefix: null, isDecorative: false,
      modules: [{ moduleKey: 'leaf', name: 'Canopy', meshNodeIds: [31], meshPaths: ['Canopy'], resourceVersionId: 11,
        pivot: [1,2,3], axis: [0,0,1], capabilities: [], revision: 3 }] }], placements: [], spaces: [],
    models: [
      { id: 1, name: 'Oak', enabled: false, tagIds: [], createdAt: now, currentVersionId: 11, revision: 1 },
      { id: 2, name: 'Unpublished', enabled: true, tagIds: [], createdAt: now, currentVersionId: null, revision: 1 },
    ],
    resources: [
      { id: 11, modelId: 1, version: 'v2', notes: null, fileSize: bytes.length, sha256: 'confirmed-sha',
        fileToken: 'published', createdAt: now, transform: { upAxis: 'y', forwardAxis: 'z', scale: 1 },
        meshes: [{ id: 31, name: 'Canopy', nodePath: 'Canopy', glbNodePath: 'Canopy', primitiveCount: 3 }] },
      { id: 12, modelId: 2, version: 'v1', notes: null, fileSize: bytes.length, sha256: 'confirmed-sha',
        fileToken: 'published', createdAt: now, transform: { upAxis: 'y', forwardAxis: 'z', scale: 1 } },
    ],
  }))
  const catalog = openCatalog(dataDir)
  let opens = 0
  const service = sceneAssets({ ...catalog, openAsset(resource) { opens++; return catalog.openAsset(resource) } }, () => undefined)
  const [inventory, second] = await Promise.all([service.listPublishedModels(), service.listPublishedModels()])
  assert.deepEqual(second, inventory)
  assert.equal(opens, 1)
  assert.equal(inventory.length, 1)
  const [snapshot] = await service.readModuleSnapshots([6, 404])
  assert.deepEqual(snapshot.modules, [{ moduleKey: 'leaf', meshPaths: ['Canopy'], resourceVersionId: 11, pivot: [1,2,3], axis: [0,0,1], revision: 3 }])
  assert.equal(snapshot.published.sha256, 'confirmed-sha')
  assert.deepEqual(snapshot.published.primitives.map(p => [p.meshPath, p.gltfNodeIndex, p.gltfMeshIndex, p.primitiveIndex]),
    [['Canopy',3,4,0], ['Canopy',3,4,1], ['Canopy',3,4,2]])
  assert.equal(opens, 1)
  assert.deepEqual(inventory[0], {
    modelId: 1, modelName: 'Oak', versionId: 11, version: 'v2', sha256: 'confirmed-sha',
    filePath: 'glb/11', fileSize: bytes.length, glbUrl: '/twin/api/model-versions/assets/11',
    meshes: [
      { assetMeshId: 31, name: 'Canopy', glbNodePath: 'Canopy', gltfNodeIndex: 3, gltfMeshIndex: 4,
        primitiveIndex: 0, vertexCount: 5, triangleCount: 3 },
      { assetMeshId: 31, name: 'Canopy', glbNodePath: 'Canopy', gltfNodeIndex: 3, gltfMeshIndex: 4,
        primitiveIndex: 1, vertexCount: 4, triangleCount: 2 },
      { assetMeshId: 31, name: 'Canopy', glbNodePath: 'Canopy', gltfNodeIndex: 3, gltfMeshIndex: 4,
        primitiveIndex: 2, vertexCount: 6, triangleCount: 0 },
    ],
  })
})

test('模块快照中每个网格的路径读取总量随网格数线性增长', async () => {
  let reads = 0
  const meshes = Array.from({ length: 300 }, (_, id) => ({
    id, get nodePath() { reads++; return 'mesh/' + id }, primitives: [{ primitiveIndex: 0 }],
  }))
  const service = sceneAssets({ read: async () => ({
    templates: [{ id: 1, modelId: 2, modules: [] }], models: [{ id: 2, currentVersionId: 3 }],
    resources: [{ id: 3, modelId: 2, sha256: 'sha', meshes }],
  }) }, () => undefined)
  const [snapshot] = await service.readModuleSnapshots([1])
  assert.deepEqual(snapshot.published.primitives.map(p => [p.meshPath, p.assetMeshId]),
    meshes.map(m => ['mesh/' + m.id, m.id]))
  assert.ok(reads <= meshes.length * 4, String(reads))
})
