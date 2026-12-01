// Replay the frozen host's model grouping and Three's frustum tests without creating a WebGL context.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clipPolygon, pixelArea } from '../fixtures/bridge-clip.mjs'
import { traceBridgeGlass } from '../fixtures/bridge-glass-occlusion.mjs'
import { loadFormalModels } from '../../web/formal-scene-models.js'

const { values } = parseArgs({
  options: Object.fromEntries(
    ['evidence', 'native-dir', 'near-dir', 'output'].map((k) => [k, { type: 'string' }]),
  ),
})
assert.equal(Object.keys(values).length, 4, 'Pass --evidence --native-dir --near-dir --output')
const json = async (file) => JSON.parse(await readFile(file, 'utf8'))
const root = values.evidence
const files = new Map((await json(join(root, 'snapshot/objects.json'))).map((file) => [file.sha256, file]))
const nearIds = new Set((await json(join(root, 'near.json'))).new.workloadFilter.placementIds)
async function geometryOnly(sha) {
  const file = files.get(sha)
  const bytes = await readFile(join(root, 'snapshot', file.file))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha)
  const jsonLength = bytes.readUInt32LE(12)
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength))
  // Retain primitive counts/groups, original transforms, geometry, material transparency and sides.
  // Only remove texture I/O; the normal host still creates all instances and bounding spheres.
  delete doc.images
  delete doc.textures
  delete doc.samplers
  doc.materials = doc.materials?.map((m) => ({
    name: m.name,
    alphaMode: m.alphaMode,
    doubleSided: m.doubleSided,
    alphaCutoff: m.alphaCutoff,
    pbrMetallicRoughness: {
      metallicFactor: m.pbrMetallicRoughness?.metallicFactor,
      roughnessFactor: m.pbrMetallicRoughness?.roughnessFactor,
    },
    extensions: m.extensions?.KHR_materials_transmission
      ? { KHR_materials_transmission: m.extensions.KHR_materials_transmission }
      : undefined,
  }))
  const jsonBytes = Buffer.from(JSON.stringify(doc)),
    length = (jsonBytes.length + 3) & ~3
  const head = Buffer.from(bytes.subarray(0, 20))
  head.writeUInt32LE(length, 12)
  const raw = Buffer.concat([
    head,
    jsonBytes,
    Buffer.alloc(length - jsonBytes.length, 32),
    bytes.subarray(20 + jsonLength),
  ])
  raw.writeUInt32LE(raw.byteLength, 8)
  return (
    await new GLTFLoader().parseAsync(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length), '')
  ).scene
}
async function healthy(file) {
  const rows = (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  const loss = rows.findIndex((r) => r.type === 'webgl-context' && r.data.name === 'webglcontextlost')
  const healthy = loss < 0 ? rows : rows.slice(0, loss)
  return healthy.filter((r) => r.type === 'snapshot' && r.data.views?.length).at(-1).data.views
}
function inspectFrustum(scene, frustum, shadow) {
  const empty = {
    calls: 0,
    triangles: 0,
    instanceRows: 0,
    rowsIndividuallyIntersecting: 0,
    trianglesAfterIndividualSphereTests: 0,
  }
  const all = { ...empty }
  const assets = new Map()
  for (const asset of scene.children) {
    const summary = { ...empty }
    asset.traverseVisible((mesh) => {
      if (!mesh.isMesh || !frustum.intersectsObject(mesh)) return
      const geometry = mesh.geometry,
        count = mesh.isInstancedMesh ? mesh.count : 1
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      const draws = Array.isArray(mesh.material)
        ? geometry.groups
        : [{ start: 0, count: geometry.index?.count ?? geometry.attributes.position.count, materialIndex: 0 }]
      const m = new THREE.Matrix4(),
        sphere = new THREE.Sphere()
      let intersecting = count
      if (mesh.isInstancedMesh) {
        intersecting = 0
        if (!geometry.boundingSphere) geometry.computeBoundingSphere()
        for (let i = 0; i < count; i++) {
          mesh.getMatrixAt(i, m)
          m.premultiply(mesh.matrixWorld)
          if (frustum.intersectsSphere(sphere.copy(geometry.boundingSphere).applyMatrix4(m))) intersecting++
        }
      }
      for (const draw of draws) {
        const mat = mats[draw.materialIndex]
        if (!mat?.visible) continue
        const passes =
          !shadow && mat.transparent && mat.side === THREE.DoubleSide && !mat.forceSinglePass ? 2 : 1
        const triangles = (passes * draw.count) / 3
        summary.calls += passes
        summary.triangles += triangles * count
        summary.instanceRows += count * passes
        summary.rowsIndividuallyIntersecting += intersecting * passes
        summary.trianglesAfterIndividualSphereTests += triangles * intersecting
      }
    })
    assets.set(asset.userData.assetKey, summary)
    for (const key of Object.keys(all)) all[key] += summary[key]
  }
  return { ...all, largest: [...assets].sort((a, b) => b[1].triangles - a[1].triangles).slice(0, 5) }
}
function glassProjection(scene, camera, width, height) {
  const projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const frustum = new THREE.Frustum().setFromProjectionMatrix(projection)
  const overall = new THREE.Box2(),
    point = new THREE.Vector3()
  const list = []
  scene.traverseVisible((mesh) => {
    if (!mesh.isMesh || !mesh.material?.transmission) return
    assert.ok(
      !mesh.isInstancedMesh,
      'Expected individual glass primitives for the real management-center model',
    )
    const full = new THREE.Matrix4().multiplyMatrices(projection, mesh.matrixWorld)
    const geo = mesh.geometry,
      vertices = geo.attributes.position
    const count = geo.index?.count ?? vertices.count
    const raster = new THREE.Box2()
    let trianglesIntersecting = 0,
      area = 0
    for (let i = 0; i < count; i += 3) {
      const corners = [i, i + 1, i + 2].map((index) => {
        point.fromBufferAttribute(vertices, geo.index ? geo.index.getX(index) : index)
        return new THREE.Vector4(point.x, point.y, point.z, 1).applyMatrix4(full)
      })
      const clipped = clipPolygon(corners)
      const clippedArea = pixelArea(clipped, width, height)
      if (clippedArea === 0) continue
      trianglesIntersecting++
      area += clippedArea
      for (const v of clipped) {
        raster.expandByPoint(new THREE.Vector2(((v.x / v.w + 1) * width) / 2, ((1 - v.y / v.w) * height) / 2))
      }
    }
    if (trianglesIntersecting) overall.union(raster)
    list.push({
      mesh: mesh.name,
      material: mesh.material.name,
      transmission: mesh.material.transmission,
      thickness: mesh.material.thickness,
      roughness: mesh.material.roughness,
      metalness: mesh.material.metalness,
      totalTriangles: count / 3,
      boundingSphereInFrustum: frustum.intersectsObject(mesh),
      trianglesIntersecting,
      projectedPixelArea: area,
      boundsPx: raster.isEmpty() ? null : [raster.min.toArray(), raster.max.toArray()],
    })
  })
  return {
    primitiveCount: list.length,
    frustumPrimitives: list.filter((row) => row.boundingSphereInFrustum).length,
    trianglesIntersecting: list.reduce((n, r) => n + r.trianglesIntersecting, 0),
    boundsPx: overall.isEmpty() ? null : [overall.min.toArray(), overall.max.toArray()],
    projectedTrianglePixelArea: list.reduce((n, r) => n + r.projectedPixelArea, 0),
    primitives: list,
  }
}
async function scenario(layout, views, filter = new Set()) {
  const results = []
  for (const [idx, slot] of layout.slots.entries()) {
    const v = views[idx],
      scene = new THREE.Group()
    const rows = slot.geometries.filter((g) => !filter.has(g.placementId))
    const r = await loadFormalModels(
      scene,
      rows,
      geometryOnly,
      new AbortController().signal,
      () => {},
      () => false,
    )
    assert.equal(r.count, rows.length)
    const bounds = new THREE.Box3().setFromObject(scene),
      sphere = bounds.getBoundingSphere(new THREE.Sphere())
    const camera = new THREE.PerspectiveCamera(v.optics.fov, v.width / v.height, 0.001, 45000)
    camera.position.fromArray(v.position)
    camera.lookAt(...v.target)
    const dist = camera.position.distanceTo(sphere.center)
    camera.near = Math.max(0.001, (dist - sphere.radius) / 4)
    camera.far = Math.max(dist + sphere.radius * 10, dist * 3, camera.near + 1, slot.terrain ? 45000 : 0)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld(true)
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    )
    const shadow = slot.baseline.shadow,
      directional = slot.baseline.lighting.directional
    const sun = new THREE.DirectionalLight()
    sun.target.position.fromArray(v.target)
    const distance = directional.distance ?? shadow.far * 0.8
    sun.position
      .copy(sun.target.position)
      .add(
        new THREE.Vector3()
          .fromArray(directional.direction)
          .setLength(directional.followGaze ? Math.min(Math.max(distance, 1), shadow.far * 0.8) : distance),
      )
    sun.updateMatrixWorld()
    sun.target.updateMatrixWorld()
    Object.assign(
      sun.shadow.camera,
      Object.fromEntries(['left', 'right', 'top', 'bottom', 'near', 'far'].map((k) => [k, shadow[k]])),
    )
    sun.shadow.camera.updateProjectionMatrix()
    sun.shadow.updateMatrices(sun)
    const glass = glassProjection(scene, camera, v.width, v.height)
    glass.opaqueDepthTest = traceBridgeGlass(scene, camera, v.width, v.height, glass.boundsPx)
    results.push({
      slot: v.slot,
      loaded: r.count,
      lastObservedMounted: v.mounted,
      observedTriangles: v.triangles,
      camera: { near: camera.near, far: camera.far },
      glass,
      color: inspectFrustum(scene, frustum, false),
      shadow: inspectFrustum(scene, sun.shadow.getFrustum(), true),
    })
  }
  return results
}
const overview = await json(join(root, 'inputs/B-before-overview.json'))
const triple = await json(join(root, 'inputs/B-before-triple.json'))
const native = (name) => healthy(join(values['native-dir'], name + '.jsonl'))
const output = {
  bridge: await scenario(overview, await native('new-overview')),
  near: await scenario(overview, await healthy(join(values['near-dir'], '3-new-overview.jsonl')), nearIds),
  triple: await scenario(triple, await native('new-triple')),
}
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n')
