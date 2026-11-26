import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { mountSeedthreeCover, tagSeedthreePrimitives, resolveSeedthreeBindings } from '/seedthree-viewport.js'

const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
renderer.setSize(384, 256)
renderer.shadowMap.enabled = true
document.body.append(renderer.domElement)
const scene = new THREE.Scene()
scene.background = new THREE.Color(0x90acbf)
scene.add(new THREE.HemisphereLight(0xffffff, 0x546341, 2))
const sun = new THREE.DirectionalLight(0xfff1c2, 3)
sun.position.set(10, 25, 10)
sun.castShadow = true
scene.add(sun)
const camera = new THREE.PerspectiveCamera(55, 1.5, 0.1, 10000)
const coverOptions = { renderer, scene, sunLight: sun, treeShadow: { castTiers: [0], receiveTiers: [0,1] }, wind: () => ({ strength: 0.7, speed: 1.2 }) }
const config = {
  enabled: true,
  trees: { enabled: true, species: 'redMaple', seed: 8812, placement: { useMeshBounds: true, minDist: 5, maxDist: 7 },
    rings: { nearRadius: 14, middleRadius: 33, farRadius: 180 }, farCard: { quality: 'low' } },
  grass: { enabled: true, density: .3, fallback: false },
  shrubs: { enabled: true, density: .15, fallback: false },
  rocks: { enabled: true, density: .04, fallback: false },
  fallenLimbs: { enabled: true, density: .04, fallback: false },
}
function terrain(x) {
  const geo = new THREE.PlaneGeometry(20, 20, 2, 2).rotateX(-Math.PI / 2).rotateZ(0.05)
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x6e7356 }))
  mesh.position.x = x
  mesh.receiveShadow = true
  scene.add(mesh)
  return mesh
}
function pixels() {
  renderer.render(scene, camera)
  const gl = renderer.getContext()
  const rgba = new Uint8Array(384 * 256 * 4)
  gl.readPixels(0, 0, 384, 256, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
  return rgba
}
async function settle(covers, timeout = 180000, viewRenderer = renderer, viewScene = scene, ready = () => true) {
  const deadline = performance.now() + timeout
  let settledFrames = 0
  let lastReport = 0
  while (performance.now() < deadline) {
    for (const cover of covers) cover.update(camera)
    viewRenderer.render(viewScene, camera)
    const stats = covers.map(c => c.stats())
    if (performance.now() - lastReport > 10000) {
      console.info('[vegetation]', JSON.stringify(stats.map(s => ({ slots: s.slots, pending: s.pending, firstDrawMs: s.firstDrawMs, errors: s.errors }))))
      lastReport = performance.now()
    }
    if (stats.every(s => s.pending === 0) && ready(stats)) settledFrames++
    else settledFrames = 0
    if (settledFrames >= 12) return stats
    await frame()
  }
  throw Error('Vegetation failed to settle: ' + JSON.stringify(covers.map(c => c.stats())))
}

async function realBindings() {
  const input = await (await fetch('/input.json')).json()
  const gltf = await new GLTFLoader().loadAsync('/terrain.glb')
  tagSeedthreePrimitives(gltf)
  gltf.scene.traverse(mesh => {
    if (!mesh.isMesh) return
    const legacy = mesh.userData.seedthreePrimitive
    if (!legacy) return
    mesh.userData.gltfPrimitive = {
      gltfNodeIndex: legacy.gltfNodeIndex,
      gltfMeshIndex: legacy.gltfMeshIndex,
      primitiveIndex: legacy.primitiveIndex,
    }
    delete mesh.userData.seedthreePrimitive
  })
  const { bindings, diagnostics } = resolveSeedthreeBindings(gltf.scene, input, { modelId: 1, versionId: 9779 })
  if (diagnostics.length || bindings.length !== 5) throw Error(JSON.stringify(diagnostics))
  const dormant = bindings.map(b => mountSeedthreeCover({ ...coverOptions, ...b }))
  if (dormant.some(c => c.stats().slots || c.group.parent)) throw Error('Disabled preset mounted')
  dormant.forEach(c => c.dispose())
  const identities = bindings.map(b => ({ meshNodeId: b.meshNodeId, primitive: b.mesh.userData.gltfPrimitive, species: b.config.trees.species, enabled: b.config.enabled }))
  const selected = bindings
  gltf.scene.updateMatrixWorld(true)
  const terrainGroup = new THREE.Group()
  scene.add(terrainGroup)
  for (const binding of selected) {
    const surface = new THREE.Mesh(binding.mesh.geometry, binding.mesh.material)
    surface.matrixAutoUpdate = false
    surface.matrix.copy(binding.mesh.matrixWorld)
    terrainGroup.add(surface)
  }
  const enabled = selected.map(b => mountSeedthreeCover({ ...coverOptions, ...b, config: { ...b.config, enabled: true } }))
  const index = selected.findIndex(b => b.meshNodeId === 1718569)
  const bounds = new THREE.Box3().setFromObject(selected[index].mesh)
  const target = bounds.getCenter(new THREE.Vector3())
  target.y += 5
  const receipts = []
  let stats
  for (const [tier, delta] of [['near',[0,15,30]], ['mid',[0,66,125]], ['far',[0,100,245]]]) {
    camera.position.copy(target).add(new THREE.Vector3(...delta))
    camera.lookAt(target)
    const tierIndex = ['near','mid','far'].indexOf(tier)
    stats = await settle(enabled, 120000, renderer, scene, rows =>
      rows[index].firstDrawMs[tier] !== null && rows[index].tiers[0]?.[tier] > 0)
    // Only this tier on the target primitive is toggled in this pair; all
    // other covers and real terrain surfaces keep exactly the same settings.
    const layer = enabled[index].group.children.find(obj => obj.name === 'S3Layer_LOD' + tierIndex)
    const image = pixels()
    const triangles = renderer.info.render.triangles
    await window.capture('released-' + tier, renderer.domElement.toDataURL('image/png'))
    layer.visible = false
    const withoutLayer = pixels()
    layer.visible = true
    let changed = 0
    for (let i = 0; i < image.length; i += 4) {
      if (image[i] !== withoutLayer[i] || image[i+1] !== withoutLayer[i+1] || image[i+2] !== withoutLayer[i+2]) changed++
    }
    if (!changed) throw Error('No color pixels for released ' + tier + ' layer')
    receipts.push({ tier, meshNodeId: 1718569, target: target.toArray(), eye: camera.position.toArray(), changed, triangles,
      witnessedMs: stats[index].firstDrawMs[tier], assigned: stats[index].tiers[0][tier] })
  }
  enabled.forEach(cover => cover.dispose())
  terrainGroup.removeFromParent()
  if (!stats.every((s,i) => selected[i].meshNodeId === 1718181 ? s.slots === 0 : s.slots > 0 && s.farCards.length)) throw Error('Released slots or cards unavailable')
  return { identities, stats, receipts }

}

window.verify = async real => {
  const released = real ? await realBindings() : null
  camera.position.set(0, 5, 11)
  camera.lookAt(0, 5, -3)
  const a = mountSeedthreeCover({ ...coverOptions, config, mesh: terrain(0) })
  const b = mountSeedthreeCover({ ...coverOptions, config, mesh: terrain(25) })
  const initial = await settle([a,b])
  const gl = renderer.getContext()
  const extension = gl.getExtension('WEBGL_debug_renderer_info')
  const device = extension && gl.getParameter(extension.UNMASKED_RENDERER_WEBGL)
  const materials = new Set()
  let maxMeshTriangles = 0
  for (const cover of [a,b]) cover.group.traverse(o => {
    if (!o.isInstancedMesh || !o.count) return
    const base = o.material.map?.image?.currentSrc
    if (base) materials.add(new URL(base).pathname)
    maxMeshTriangles = Math.max(maxMeshTriangles, (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3)
  })
  a.group.visible = false
  b.group.visible = false
  const before = pixels()
  a.group.visible = true
  b.group.visible = true
  const after = pixels()
  await window.capture('isolated-near-elements', renderer.domElement.toDataURL('image/png'))
  let changed = 0
  for (let i = 0; i < after.length; i += 4)
    if (Math.abs(after[i]-before[i]) + Math.abs(after[i+1]-before[i+1]) + Math.abs(after[i+2]-before[i+2]) > 6) changed++
  camera.position.set(5, 8, 75)
  camera.lookAt(5, 5, 0)
  const far = await settle([a,b])
  const secondRenderer = new THREE.WebGLRenderer({ antialias: true })
  secondRenderer.setSize(128, 96)
  document.body.append(secondRenderer.domElement)
  const secondScene = new THREE.Scene()
  secondScene.add(new THREE.HemisphereLight())
  const other = mountSeedthreeCover({ ...coverOptions, config, mesh: terrain(0), renderer: secondRenderer,
    scene: secondScene, wind: () => ({ strength: 0, speed: 1 }) })
  const [otherViewport] = await settle([other], 180000, secondRenderer, secondScene)
  const budget = b.stats().farBytes
  a.dispose()
  const shared = b.stats().farBytes
  const lost = new Promise(resolve => renderer.domElement.addEventListener('webglcontextlost', resolve, { once: true }))
  renderer.forceContextLoss()
  await lost
  const restored = new Promise(resolve => renderer.domElement.addEventListener('webglcontextrestored', resolve, { once: true }))
  await new Promise(resolve => setTimeout(resolve, 150))
  renderer.forceContextRestore()
  await restored
  await settle([b])
  const restoredTriangles = renderer.info.render.triangles
  const restoredImage = pixels()
  await window.capture('isolated-restored-far', renderer.domElement.toDataURL('image/png'))
  b.group.visible = false
  const withoutCover = pixels()
  let restoredPixels = 0
  for (let i = 0; i < withoutCover.length; i += 4) if (withoutCover[i] !== restoredImage[i] || withoutCover[i+1] !== restoredImage[i+1]) restoredPixels++
  b.dispose()
  const retainedWhileOtherAlive = b.stats().farBytes
  other.dispose()
  secondRenderer.dispose()
  secondRenderer.forceContextLoss()
  return { device, released, initial, far, changed, materials: [...materials], maxMeshTriangles,
    budget, afterOneRelease: shared, afterLastRelease: b.stats().farBytes, restoredTriangles, restoredPixels,
    retainedWhileOtherAlive, otherViewport, otherAfterRelease: other.stats().farBytes }
}
