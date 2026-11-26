// Reads the legacy scene, model catalog and GLB through GET only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

const [address, output, containerId = 'scene-s0'] = process.argv.slice(2)
assert.ok(address && output, 'Usage: node scripts/export-vegetation.mjs <legacy URL> <new output file> [container ID]')
const base = new URL(address)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use the local legacy instance')

async function read(path) {
  const reply = await fetch(new URL('/twin/api/' + path, base), { signal: AbortSignal.timeout(60000) })
  assert.ok(reply.ok, path + ' returned HTTP ' + reply.status)
  const body = await reply.json()
  assert.equal(body.code, 0, path)
  return body.data
}

const scene = await read('scene-containers/' + encodeURIComponent(containerId))
const terrain = scene.definition.assetRefs.meshRefs.filter(ref => ref.role === 'terrain')
assert.equal(terrain.length, 1, 'Expected one terrain model selector')
const [{ modelId, meshPattern, scope }] = terrain
assert.ok(scope === 'pattern' && meshPattern, 'Expected terrain prefix selector')
const root = 'models/' + modelId
const [model, meshes, effective, presets] = await Promise.all([
  read(root), read(root + '/meshes'), read(root + '/material-bindings'), read('seedthree/presets'),
])
const current = model.versions.filter(row => row.isCurrent)
assert.equal(current.length, 1, 'Expected one published version')
const [version] = current
assert.equal(version.modelId, modelId)
const file = await read('model-versions/' + version.id + '/download-url?resourcePath=' + encodeURIComponent(version.filePath))
const response = await fetch(new URL(file.downloadUrl, base), { signal: AbortSignal.timeout(120000) })
assert.ok(response.ok, 'Unable to read published GLB')
const bytes = Buffer.from(await response.arrayBuffer())
assert.equal(bytes.length, version.fileSize)
assert.equal(bytes.toString('ascii', 0, 4), 'glTF')
assert.equal(bytes.readUInt32LE(4), 2)
assert.equal(bytes.readUInt32LE(8), bytes.length)
assert.equal(bytes.toString('ascii', 16, 20), 'JSON')
const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
const materialByMesh = new Map(effective.map(row => [row.meshNodeId, row]))
const presetIds = new Set(presets.map(row => row.id))
const terrainMeshes = meshes.filter(mesh => mesh.name.startsWith(meshPattern)).map(mesh => {
  const material = materialByMesh.get(mesh.id)
  assert.ok(material, 'Incomplete binding directory for mesh ' + mesh.id)
  const node = gltf.nodes[mesh.gltfNodeIndex]
  assert.ok(node, 'Missing GLB node for mesh ' + mesh.id)
  const primitives = gltf.meshes[node.mesh].primitives
  const suffix = /#p(\d+)$/.exec(mesh.glbNodePath)
  assert.ok(primitives.length === 1 || suffix, 'Ambiguous primitive for mesh ' + mesh.id)
  const primitiveIndex = suffix ? Number(suffix[1]) : 0
  const prim = primitives[primitiveIndex]
  assert.ok(prim, 'Missing GLB primitive for mesh ' + mesh.id)
  const vertexCount = gltf.accessors[prim.attributes.POSITION].count
  assert.equal(vertexCount, mesh.vertexCount)
  assert.equal(prim.mode ?? 4, 4, 'Expected GLB triangles')
  assert.equal((prim.indices === undefined ? vertexCount : gltf.accessors[prim.indices].count) / 3, mesh.triangleCount)
  return {
    meshNodeId: mesh.id, name: mesh.name, glbNodePath: mesh.glbNodePath,
    gltfNodeIndex: mesh.gltfNodeIndex, gltfMeshIndex: node.mesh, primitiveIndex,
    vertexCount, triangleCount: mesh.triangleCount,
    materialPresetId: material.presetId, bindingSource: material.source,
    presetId: presetIds.has(material.presetId) ? material.presetId : null,
  }
}).sort((a, b) => a.gltfNodeIndex - b.gltfNodeIndex || a.primitiveIndex - b.primitiveIndex)
assert.ok(terrainMeshes.length > 0)
assert.equal(new Set(terrainMeshes.map(row => row.gltfNodeIndex + '/' + row.primitiveIndex)).size, terrainMeshes.length)
const confirmed = await read(root)
assert.deepEqual(confirmed.versions.filter(row => row.isCurrent).map(row => row.id), [version.id],
  'Published version changed during export')

const snapshot = {
  schemaVersion: 1, source: 'legacy-http', containerId, containerRevision: scene.revision,
  meshPattern, modelId, modelName: model.name, versionId: version.id, version: version.version,
  filePath: version.filePath, fileSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  meshes: terrainMeshes, presets: presets.sort((a, b) => a.id.localeCompare(b.id)),
}
await writeFile(output, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' })
console.log(`Model ${modelId} vID ${version.id}, ${terrainMeshes.length} terrain primitives, ${terrainMeshes.filter(row => row.presetId).length} vegetation bindings`)
