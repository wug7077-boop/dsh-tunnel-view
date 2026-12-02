// CPU replay of the largest balanced far-card cover in the fixed formal bridge workload.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import * as THREE from 'three'
import { clipPolygon, pixelArea } from '../fixtures/bridge-clip.mjs'
import { loadPackedAtlas, packedSampleProbe } from '../fixtures/bridge-packed-samples.mjs'

const { values } = parseArgs({
  options: Object.fromEntries(
    ['layout', 'glb', 'bridge', 'near', 'output', 'atlas'].map((key) => [key, { type: 'string' }]),
  ),
})
assert.ok(
  ['layout', 'glb', 'bridge', 'near', 'output'].every((k) => values[k]),
  'Pass --layout --glb --bridge --near --output, optionally --atlas',
)
const atlas = values.atlas ? await loadPackedAtlas(values.atlas) : null
const dir = fileURLToPath(
  new URL('../../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/', import.meta.url),
)
const bundle = await build({
  stdin: {
    contents: `
  export { generateSlotsPoisson, partitionSlots, chunkCellForSlotCount, createTreesExemplar, prepareNearSourceCapture, applyFarCardCulling } from './engine'
  export { createTerrainHeightSampler, measureTerrainExtent } from '../forest/terrain'
  export { computeFarCardLayout } from './far-cards/layout'
  export { nearSourceCaptureViews } from './far-cards/near-source'
  export { makeFarCardDescriptor } from './far-cards/types'
  export { assignTreeTiers } from './streamer'
  export { normalizeSeedthreePresetConfig } from '../../shared/types/seedthree-config'
`,
    resolveDir: dir,
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  minify: true,
  write: false,
  logLevel: 'error',
})
const rt = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)
const manifest = JSON.parse(await readFile(values.layout, 'utf8'))
const input = manifest.vegetationInputs['assets:1/9779'] ?? manifest.vegetationInputs['1/9779']
const glb = await readFile(values.glb)
assert.equal(createHash('sha256').update(glb).digest('hex'), input.sha256)
const header = 20 + glb.readUInt32LE(12)
const gltf = JSON.parse(glb.toString('utf8', 20, header))
const data = header + 8
function attribute(index, components) {
  const a = gltf.accessors[index],
    v = gltf.bufferViews[a.bufferView]
  const ArrayType = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType]
  assert.ok(ArrayType && !a.sparse && !v.byteStride && !v.buffer)
  return new THREE.BufferAttribute(
    new ArrayType(
      glb.buffer,
      glb.byteOffset + data + (v.byteOffset ?? 0) + (a.byteOffset ?? 0),
      a.count * components,
    ),
    components,
  )
}
const binding = input.meshes.find((m) => m.meshNodeId === 1718567)
const node = gltf.nodes[binding.gltfNodeIndex]
assert.equal(node.mesh, binding.gltfMeshIndex)
assert.ok(
  !gltf.nodes.some((n) => n.children?.includes(binding.gltfNodeIndex)),
  'A parent transform has to be included',
)
const primitive = gltf.meshes[node.mesh].primitives[binding.primitiveIndex]
const mesh = new THREE.Mesh(
  new THREE.BufferGeometry()
    .setAttribute('position', attribute(primitive.attributes.POSITION, 3))
    .setIndex(attribute(primitive.indices, 1)),
)
mesh.position.fromArray(node.translation)
mesh.quaternion.fromArray(node.rotation)
if (node.scale) mesh.scale.fromArray(node.scale)
mesh.updateMatrixWorld(true)
const placement = manifest.slots[0].geometries.filter((m) => m.modelId === 1 && m.versionId === 9779)
assert.equal(placement.length, 1)
assert.deepEqual(placement[0].position, [0, 0, 0])
assert.deepEqual(placement[0].rotation, [0, 0, 0])
assert.deepEqual(placement[0].transform, { scale: 1, offset: [0, 0, 0], upAxis: 'y', forwardAxis: 'z' })
const { trees } = rt.normalizeSeedthreePresetConfig(
  input.presets.find((p) => p.id === binding.presetId).config,
)
assert.equal(trees.farCard.quality, 'balanced')
assert.equal(trees.speciesMix.length, 0)
const slots = rt.generateSlotsPoisson({
  ...trees.placement,
  seed: trees.seed,
  bounds: rt.measureTerrainExtent(mesh),
  heightAt: rt.createTerrainHeightSampler(mesh, 50),
})
assert.equal(slots.length, 74299)
const chunks = rt.partitionSlots(slots, rt.chunkCellForSlotCount(slots.length))
const { exemplar } = await rt.createTreesExemplar({ ...trees, level: 'LOD0' })
const capture = rt.prepareNearSourceCapture(exemplar, trees.seed + 1)
const box = new THREE.Box3().setFromObject(capture.source)
const layout = rt.computeFarCardLayout(box)
const center = box.getCenter(new THREE.Vector3())
const span = rt.nearSourceCaptureViews(center, layout.frameSize, box)[0].extent
capture.release()

function groups(blocks) {
  const result = []
  for (let i = 0; i < blocks.length; i += 8) {
    const indices = blocks.slice(i, i + 8).flatMap((b) => b.idx)
    const im = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial(), 0)
    rt.applyFarCardCulling(
      { meshParts: [], cards: [{ im, k: 1 }] },
      indices.map((idx) => slots[idx]),
      { w: span, h: span },
    )
    result.push({ indices, sphere: im.boundingSphere })
    im.dispose()
    im.geometry.dispose()
    im.material.dispose()
  }
  return result
}
const actual = groups(chunks)
// A spatially contiguous alternative for quantifying whole-pool over-submission only.
const minX = Math.min(...chunks.map((c) => c.cx)),
  minZ = Math.min(...chunks.map((c) => c.cz))
function morton(c) {
  const x = Math.round((c.cx - minX) / c.w),
    z = Math.round((c.cz - minZ) / c.d)
  let code = 0
  for (let b = 0; b < 15; b++) code |= (((x >> b) & 1) << (2 * b)) | (((z >> b) & 1) << (2 * b + 1))
  return code
}
const spatial = groups([...chunks].sort((a, b) => morton(a) - morton(b)))
function countPools(pools, frustum) {
  const shown = pools.filter((group) => frustum.intersectsSphere(group.sphere))
  return {
    total: pools.length,
    submitted: shown.length,
    rows: shown.reduce((n, g) => n + g.indices.length, 0),
    maxRows: Math.max(...shown.map((g) => g.indices.length), 0),
  }
}
async function replay(path) {
  const events = (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const loss = events.findIndex((row) => row.type === 'webgl-context' && row.data.name === 'webglcontextlost')
  const healthy = loss < 0 ? events : events.slice(0, loss)
  const s = healthy
    .filter((row) => row.type === 'snapshot' && row.data.views?.length && row.data.coverage?.length)
    .at(-1).data
  const v = s.views[0],
    info = v.veg.covers.find((c) => c.meshNodeId === binding.meshNodeId)
  assert.equal(info.slots, slots.length)
  const camera = new THREE.PerspectiveCamera(v.optics.fov, v.width / v.height, 0.001, 45000)
  camera.position.fromArray(v.position)
  camera.lookAt(...v.target)
  camera.updateMatrixWorld(true)
  const sun = new THREE.Vector3()
    .fromArray(manifest.slots[0].baseline.lighting.directional.direction)
    .normalize()
  const probe =
    atlas &&
    packedSampleProbe(
      atlas,
      camera,
      v.width,
      v.height,
      sun,
      rt.makeFarCardDescriptor({ sourceKey: 'probe', quality: 'balanced' }).alphaCutoff,
    )
  const clip = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const frustum = new THREE.Frustum().setFromProjectionMatrix(clip)
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0)
  // The host raises the terrain far plane from 45 km when fitting the full scene. Validate that
  // the lower bound already contains every card and its submitted pool, so clipping is identical.
  const forward = camera.getWorldDirection(new THREE.Vector3())
  const farthestPool = Math.max(
    ...actual.map(({ sphere }) => forward.dot(sphere.center.clone().sub(camera.position)) + sphere.radius),
  )
  assert.ok(farthestPool < camera.far)
  let farthestVertex = -Infinity
  const middle = new THREE.Vector3(),
    view = new THREE.Vector3(),
    rx = new THREE.Vector3(),
    up = new THREE.Vector3(),
    pt = new THREE.Vector3()
  const corners = Array.from({ length: 4 }, () => new THREE.Vector4())
  const winding = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]
  const tiers = rt.assignTreeTiers(slots, camera.position, {
    ...trees.rings,
    nearMidForward: camera.getWorldDirection(new THREE.Vector3()),
  })
  let centerVisible = 0,
    potentialQuads = 0,
    quadPixels = 0,
    largestQuad = 0,
    far = 0
  for (let i = 0; i < slots.length; i++) {
    if (tiers[i] !== 2) continue
    far++
    const m = slots[i]
    middle.copy(center).applyMatrix4(m)
    if (frustum.containsPoint(middle)) centerVisible++
    view.subVectors(camera.position, middle).normalize()
    rx.copy(right).addScaledVector(view, -right.dot(view))
    if (rx.length() < 1e-5)
      rx.crossVectors(Math.abs(view.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0), view)
    rx.normalize()
    up.crossVectors(view, rx).normalize()
    const e = m.elements,
      half = span * 0.5
    const hx = half * Math.hypot(e[0], e[1], e[2]),
      hy = half * Math.hypot(e[4], e[5], e[6])
    winding.forEach(([x, y], j) => {
      pt.copy(middle)
        .addScaledVector(rx, x * hx)
        .addScaledVector(up, y * hy)
      corners[j].set(pt.x, pt.y, pt.z, 1).applyMatrix4(clip)
      farthestVertex = Math.max(farthestVertex, corners[j].w)
    })
    const clipped = clipPolygon(corners)
    const area = pixelArea(clipped, v.width, v.height)
    if (area > 0) {
      probe?.sampleCard(m, middle, view, rx, up, 2 * hx, 2 * hy, clipped)
      potentialQuads++
      quadPixels += area
      largestQuad = Math.max(largestQuad, area)
    }
  }
  assert.equal(
    far,
    info.tiers.reduce((n, t) => n + t.far, 0),
  )
  assert.ok(farthestVertex < camera.far)
  return {
    pose: { eye: v.position, target: v.target, fov: v.optics.fov, width: v.width, height: v.height },
    placements: v.mounted,
    totalTriangles: v.triangles,
    shadow: JSON.parse(v.optics.shadow),
    rendererState: v.state,
    atMs: s.now,
    coverage: info,
    actualPools: countPools(actual, frustum),
    clipCheck: { near: camera.near, terrainFarMinimum: camera.far, farthestPool, farthestVertex },
    spatialPools: countPools(spatial, frustum),
    centerVisible,
    potentialQuads,
    projectedQuadPixels: Math.round(quadPixels),
    largestProjectedQuadPixels: Math.round(largestQuad),
    packedSamples: probe?.result,
    fullScreenEquivalents: quadPixels / (v.width * v.height),
  }
}
const result = {
  meshNodeId: binding.meshNodeId,
  glbSha256: input.sha256,
  slots: slots.length,
  chunks: chunks.length,
  cardSpan: span,
  note: 'CPU camera frustum and clipped billboard polygon areas on the frozen terrain; optional original packed atlas is sampled on a fixed screen grid before MSAA or occlusion. Driver time and VRAM are separate measurements.',
  bridge: await replay(values.bridge),
  near: await replay(values.near),
}
await writeFile(values.output, JSON.stringify(result, null, 2) + '\n')
