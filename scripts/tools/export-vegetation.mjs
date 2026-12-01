// Reads the legacy scene, model catalog and GLB through GET only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

const [address, output, containerId = 'scene-s0'] = process.argv.slice(2)
assert.ok(address && output, 'Usage: node scripts/tools/export-vegetation.mjs <legacy URL> <new output file> [container ID]')
const base = new URL(address)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use the local legacy instance')

async function read(path) {
  const reply = await fetch(new URL('/twin/api/' + path, base), { signal: AbortSignal.timeout(60000) })
  assert.ok(reply.ok, path + ' returned HTTP ' + reply.status)
  const body = await reply.json()
  assert.equal(body.code, 0, path)
  return body.data
}

const [scene, presets, tags, versions] = await Promise.all([
  read('scene-containers/' + encodeURIComponent(containerId)), read('seedthree/presets'), read('tags'), read('models/versions'),
])
presets.sort((a, b) => a.id.localeCompare(b.id))
const presetIds = new Set(presets.map(row => row.id))
const { assetRefs } = scene.definition
const parentByTag = new Map(tags.map(tag => [tag.id, tag.parentId]))

function matchesTag(ref, tagId) {
  const visited = new Set()
  while (tagId != null && !visited.has(tagId)) {
    if (ref.tagIds.includes(tagId)) return true
    if (ref.recursive === false) break
    visited.add(tagId)
    tagId = parentByTag.get(tagId)
  }
  return false
}

const reverse = await Promise.all(presets.map(preset =>
  read('models/material-bindings/by-preset?presetId=' + encodeURIComponent(preset.id))))
const candidates = new Set(reverse.flat().map(row => row.modelId))
const models = []
const placements = []
const pathKey = value => value.replace(/^\d+:/, '').replace(/^\/+|\/+$/g, '')

async function captureModel(version, meshRefs) {
  const modelId = version.modelId
  const root = 'models/' + modelId
  const [meshes, effective] = await Promise.all([read(root + '/meshes'), read(root + '/material-bindings')])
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
  const inScope = new Set()
  for (const ref of meshRefs) {
    const prefix = ref.scope === 'pattern'
    const key = pathKey(prefix ? ref.meshPattern : ref.meshKey)
    assert.ok(key, 'Empty mesh selector on model ' + modelId)
    const hits = meshes.filter(mesh => prefix ? pathKey(mesh.nodePath).startsWith(key) : pathKey(mesh.nodePath) === key)
    assert.ok(hits.length, 'Missing mesh selector ' + key)
    for (const mesh of hits) inScope.add(mesh.id)
  }
  const selected = meshes.filter(mesh => meshRefs.length ? inScope.has(mesh.id) : presetIds.has(materialByMesh.get(mesh.id)?.presetId))
  const rows = selected.map(mesh => {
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
  assert.equal(new Set(rows.map(row => row.gltfNodeIndex + '/' + row.primitiveIndex)).size, rows.length)
  const confirmed = await read(root)
  assert.deepEqual(confirmed.versions.filter(row => row.isCurrent).map(row => row.id), [version.id],
    'Published version changed during export')
  return {
    ...(meshRefs.length === 1 && meshRefs[0].scope === 'pattern' ? { meshPattern: meshRefs[0].meshPattern } : {}),
    modelId, modelName: confirmed.name, versionId: version.id, version: version.version,
    filePath: version.filePath, fileSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), meshes: rows,
  }
}

for (const modelId of [...candidates].sort((a, b) => a - b)) {
  const published = versions.filter(row => row.modelId === modelId && row.isCurrent)
  const explicit = (assetRefs.modelRefs ?? []).filter(ref => ref.modelId === modelId ||
    versions.some(row => row.modelId === modelId && row.id === ref.modelVersionId))
  assert.ok(!explicit.some(ref => ref.modelVersionId && ref.modelVersionId !== published[0]?.id),
    'Model-scoped mesh bindings cannot authenticate a pinned historical version')
  if (!published.length || published[0].model?.enabled === false) continue
  assert.equal(published.length, 1, 'Ambiguous current model version')
  const [version] = published
  const assignment = version.tagAssignment
  const tagIds = assignment?.directTagIds ?? (version.tags ?? [])
    .filter(row => row.tag?.metaModelInstance == null).map(row => row.tag.id)
  const selectedTags = [...new Set(tagIds.filter(id => (assetRefs.tagRefs ?? []).some(ref => matchesTag(ref, id))))]
    .sort((a, b) => a - b)
  if (!explicit.length && !selectedTags.length) continue
  const model = await captureModel(version, (assetRefs.meshRefs ?? []).filter(ref => ref.modelId === modelId))
  if (!model.meshes.some(mesh => mesh.presetId)) continue
  models.push(model)
  for (const tagId of selectedTags) {
    const positioning = await read('reference-points/' + tagId + '/positioning')
    assert.equal(positioning.tagId, tagId)
    placements.push({ modelId, versionId: version.id, tagId, positioning })
  }
}

const snapshot = {
  schemaVersion: 2, source: 'legacy-http', containerId, containerRevision: scene.revision,
  assetRefs, placements, presets, models,
}
await writeFile(output, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' })
for (const model of models) {
  console.log(`Model ${model.modelId} vID ${model.versionId}, ${model.meshes.length} primitives, ${model.meshes.filter(row => row.presetId).length} vegetation bindings`)
}
