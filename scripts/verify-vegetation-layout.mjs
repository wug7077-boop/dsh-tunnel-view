import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as THREE from 'three'
import { build } from 'esbuild'

const [snapshotFile, modelFile, legacyRepo] = process.argv.slice(2)
if (!legacyRepo) throw new Error('Pass terrain.json, its released GLB, and tunnel-view-dsh at febf821b4.')
const root = fileURLToPath(new URL('../', import.meta.url))
const [snapshot, bytes] = await Promise.all([
  readFile(snapshotFile, 'utf8').then(JSON.parse), readFile(modelFile),
])
assert.equal(createHash('sha256').update(bytes).digest('hex'), snapshot.sha256)
assert.equal(bytes.toString('ascii', 0, 4), 'glTF')
const size = bytes.readUInt32LE(12)
const model = JSON.parse(bytes.toString('utf8', 20, 20 + size))
const binary = 28 + size

// This proof reads only POSITION, indices and node transforms from the pinned
// GLB. It uses the original geometry and transform stack without decoding images.
function attribute(index) {
  const a = model.accessors[index]
  const view = model.bufferViews[a.bufferView]
  const ArrayType = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType]
  const n = a.type === 'VEC3' ? 3 : 1
  assert.ok(ArrayType && (!view.byteStride || view.byteStride === n * ArrayType.BYTES_PER_ELEMENT))
  const offset = bytes.byteOffset + binary + (view.byteOffset ?? 0) + (a.byteOffset ?? 0)
  return new THREE.BufferAttribute(new ArrayType(bytes.buffer, offset, a.count * n), n)
}
const nodes = model.nodes.map(n => {
  const obj = new THREE.Group()
  if (n.matrix) {
    obj.matrix.fromArray(n.matrix)
    obj.matrixAutoUpdate = false
  } else {
    if (n.translation) obj.position.fromArray(n.translation)
    if (n.rotation) obj.quaternion.fromArray(n.rotation)
    if (n.scale) obj.scale.fromArray(n.scale)
  }
  return obj
})
model.nodes.forEach((n, i) => n.children?.forEach(j => nodes[i].add(nodes[j])))

async function placementAPI(repo) {
  // The pinned legacy checkout intentionally keeps its original repository layout.
  const scene = resolve(repo, repo === root ? 'packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime' : 'frontend/src/scene-runtime')
  const source = `export { generateSlotsPoisson } from ${JSON.stringify(scene + '/seedthree/engine.ts')};
    export { measureTerrainExtent, createTerrainHeightSampler } from ${JSON.stringify(scene + '/forest/terrain.ts')}`
  const buildResult = await build({ stdin: { contents: source, resolveDir: repo }, logLevel: 'error',
    alias: { '@shared': resolve(repo, repo === root ? 'packages/dsh-seedthree-renderer/src/frontend/src/shared' : 'frontend/src/shared') }, platform: 'node', bundle: true, format: 'esm', write: false, minify: true })
  return import('data:text/javascript;base64,' + Buffer.from(buildResult.outputFiles[0].contents).toString('base64'))
}
const [original, current] = await Promise.all([placementAPI(resolve(legacyRepo)), placementAPI(root)])
function measure(api, mesh, config) {
  const slots = api.generateSlotsPoisson({ ...config.placement, seed: config.seed,
    bounds: api.measureTerrainExtent(mesh), heightAt: api.createTerrainHeightSampler(mesh, 50) })
  const hash = createHash('sha256')
  const row = Buffer.alloc(16 * 8)
  for (const slot of slots) {
    slot.elements.forEach((value, i) => row.writeDoubleLE(value, i * 8))
    hash.update(row)
  }
  return { slots: slots.length, sha256: hash.digest('hex') }
}
for (const m of snapshot.meshes.filter(m => m.presetId)) {
  const prim = model.meshes[m.gltfMeshIndex].primitives[m.primitiveIndex]
  const geometry = new THREE.BufferGeometry().setAttribute('position', attribute(prim.attributes.POSITION))
  if (prim.indices !== undefined) geometry.setIndex(attribute(prim.indices))
  const mesh = new THREE.Mesh(geometry)
  nodes[m.gltfNodeIndex].add(mesh)
  mesh.updateWorldMatrix(true, false)
  const trees = snapshot.presets.find(p => p.id === m.presetId).config.trees
  const candidate = measure(current, mesh, trees)
  assert.deepEqual(candidate, measure(original, mesh, trees), 'Placement differs for ' + m.meshNodeId)
  console.log(JSON.stringify({ meshNodeId: m.meshNodeId, seed: trees.seed, minDist: trees.placement.minDist,
    maxDist: trees.placement.maxDist, ...candidate }))
  mesh.removeFromParent()
  geometry.dispose()
}
