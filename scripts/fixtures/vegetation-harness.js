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
async function settle(covers, timeout = 180000, viewRenderer = renderer, viewScene = scene) {
  const deadline = performance.now() + timeout
  let settledFrames = 0
  while (performance.now() < deadline) {
    for (const cover of covers) cover.update(camera)
    viewRenderer.render(viewScene, camera)
    const stats = covers.map(c => c.stats())
    if (stats.every(s => s.pending === 0)) settledFrames++
    if (settledFrames >= 12) return stats
    await frame()
  }
  throw Error('Vegetation failed to settle: ' + JSON.stringify(covers.map(c => c.stats())))
}

async function realBindings() {
  const input = await (await fetch('/input.json')).json()
  const gltf = await new GLTFLoader().loadAsync('/terrain.glb')
  tagSeedthreePrimitives(gltf)
  const { bindings, diagnostics } = resolveSeedthreeBindings(gltf.scene, input, { modelId: 1, versionId: 9779 })
  if (diagnostics.length || bindings.length !== 5) throw Error(JSON.stringify(diagnostics))
  const dormant = bindings.map(b => mountSeedthreeCover({ ...coverOptions, ...b }))
  if (dormant.some(c => c.stats().slots || c.group.parent)) throw Error('Disabled preset mounted')
  dormant.forEach(c => c.dispose())
  const identities = bindings.map(b => ({ meshNodeId: b.meshNodeId, primitive: b.mesh.userData.seedthreePrimitive, species: b.config.trees.species, enabled: b.config.enabled }))
  const selected = [1718299, 1718569].map(id => bindings.find(binding => binding.meshNodeId === id))
  const enabled = selected.map(b => mountSeedthreeCover({ ...coverOptions, ...b, config: { ...b.config, enabled: true } }))
  const bounds = new THREE.Box3().setFromObject(selected[1].mesh)
  const target = bounds.getCenter(new THREE.Vector3())
  camera.position.copy(target).add(new THREE.Vector3(0, 16, 38))
  camera.lookAt(target)
  const stats = await settle(enabled)
  const image = pixels()
  const triangles = renderer.info.render.triangles
  enabled.forEach(cover => cover.group.visible = false)
  const background = pixels()
  let changed = 0
  for (let i = 0; i < image.length; i += 4) if (image[i] !== background[i] || image[i+1] !== background[i+1]) changed++
  enabled.forEach(cover => cover.dispose())
  if (!changed || !triangles || !stats.every(s => s.slots > 0 && s.farCards.length)) throw Error('Released terrain produced no trees: ' + JSON.stringify(stats))
  return { identities, stats, changed, triangles }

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
