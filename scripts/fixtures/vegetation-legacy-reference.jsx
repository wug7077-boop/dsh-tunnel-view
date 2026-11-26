// Imports beginning with legacy/ resolve into the pinned upstream checkout.
// The fixture owns the input stores and the canvas; the three renderers run unmodified.
import React from 'react'
import { createRoot } from '@react-three/fiber'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { SeedThreeRenderer } from 'legacy/scene-runtime/material/SeedThreeRenderer'
import MaterialRenderer from 'legacy/scene-runtime/material/MaterialRenderer'
import { GroundTerrainRenderer } from 'legacy/scene-runtime/material/GroundTerrainRenderer'
import { useModelStore } from 'legacy/scene-runtime/store/model'
import { useSeedthreeStore } from 'legacy/scene-runtime/seedthree/store'
import { useShaderStore } from 'legacy/shared/store/shaderStore'
import { PaneContext } from 'legacy/scene-runtime/container/paneContext'
import { SceneEnvironmentContext } from 'legacy/scene-runtime/environment/SceneEnvironmentContext'
import { resolveEnvironmentLightFrame } from 'legacy/scene-runtime/seedthree/environment-light-frame'
import { registerSceneEnvironment } from 'legacy/scene-runtime/environment/registry'
import { DEFAULT_SCENE_ENVIRONMENT_CONFIG } from 'legacy/shared/types/scene-environment'
import { seedthreeFarCardStatusSnapshot } from 'legacy/shared/ws/seedthree-far-card-status'
import { farCardUsedBytes, outerRingUsedBytesOf } from 'legacy/scene-runtime/seedthree/engine'

async function selectPrimitive(binding) {
  const gltf = await new GLTFLoader().loadAsync('/terrain.glb')
  gltf.scene.updateMatrixWorld(true)
  const rows = []
  const associations = gltf.parser.associations
  gltf.scene.traverse(object => {
    if (!object.isMesh) return
    const ref = associations.get(object)
    if (ref?.meshes !== binding.gltfMeshIndex || ref.primitives !== binding.primitiveIndex) return
    let node = object
    while (node && associations.get(node)?.nodes == null) node = node.parent
    if (associations.get(node)?.nodes === binding.gltfNodeIndex) rows.push(object)
  })
  if (rows.length !== 1) throw Error('Expected one bound primitive, received ' + rows.length)
  const mesh = rows[0].clone(false)
  mesh.matrixAutoUpdate = false
  mesh.matrix.copy(rows[0].matrixWorld)
  mesh.updateMatrixWorld(true)
  return mesh
}

function installEnvironment(renderer, scene, environment) {
  const { ambient, hemisphere, directional } = environment.lighting
  const config = structuredClone(DEFAULT_SCENE_ENVIRONMENT_CONFIG)
  config.atmosphere.enabled = true
  config.atmosphere.wind = { enabled: environment.wind.strength !== 0, ...environment.wind }
  Object.assign(config.background, environment.background)
  for (const zone of Object.values(config.lighting.zones)) {
    Object.assign(zone.ambient, ambient)
    Object.assign(zone.hemisphere, hemisphere)
    Object.assign(zone.directional, directional, { direction: { mode: 'offset', offset: directional.direction } })
    Object.assign(zone.shadow, environment.shadow)
    zone.terrainSunOcclusion.enabled = false
  }
  const state = { zone: environment.zone, generation: 1, status: 'ready',
    resolved: { config, presetId: 'reference-environment', source: 'preset', presetRevision: 1, bindingRevision: 1 } }
  const unregister = registerSceneEnvironment(renderer, scene, state)
  scene.background = new THREE.Color(config.background.color)
  if (ambient.enabled) scene.add(new THREE.AmbientLight(ambient.color, ambient.intensity))
  if (hemisphere.enabled) scene.add(new THREE.HemisphereLight(hemisphere.skyColor, hemisphere.groundColor, hemisphere.intensity))
  if (directional.enabled) {
    const sun = new THREE.DirectionalLight(directional.color, directional.intensity)
    sun.position.fromArray(directional.direction)
    scene.add(sun, sun.target)
  }
  return { state, unregister }
}

function layersFor(scene, mesh, item) {
  if (item.layer === 'surface') return [mesh]
  const cover = scene.getObjectByName('SeedthreeCover')
  if (!cover) return []
  const groups = cover.userData.layers?.map(row => row.group) ?? []
  if (item.layer === 'element') return cover.children.filter(child => !groups.includes(child))
  return [groups[['near', 'mid', 'far'].indexOf(item.layer)]].filter(Boolean)
}

function snapshot(scene, mesh, item, renderer) {
  const cover = scene.getObjectByName('SeedthreeCover')
  const streamers = cover?.userData.streamers ?? []
  const populatedRows = []
  for (const subject of layersFor(scene, mesh, item)) subject.traverseVisible(object => {
    if (!object.isInstancedMesh) return
    const matrices = object.instanceMatrix.array
    let count = 0
    for (let i = 0; i < object.count * 16; i += 16) {
      if (matrices[i] ** 2 + matrices[i + 1] ** 2 + matrices[i + 2] ** 2 > 1e-16) count++
    }
    if (count) populatedRows.push(count)
  })
  return {
    slots: window.__SEEDTHREE_MULTI__?.[mesh.name]?.slots ?? 0,
    tiers: streamers.map(s => s.counts()), outer: streamers.map(s => s.outerCount()),
    farCards: seedthreeFarCardStatusSnapshot().filter(s => s.meshId === mesh.uuid)
      .map(({ species, requested, effective, state, pending, reason, sourceLod }) =>
        ({ species, requested, effective, state, pending, reason, sourceLod })),
    farBytes: farCardUsedBytes(renderer), outerBytes: outerRingUsedBytesOf(renderer),
    pendingBuckets: streamers.reduce((sum, s) => sum + s.pendingCount, 0), populatedRows,
    materialMode: mesh.userData._materialMode ?? null,
    material: [mesh.material].flat().map(m => ({ type: m.type, name: m.name })),
  }
}

function capture(renderer, scene, camera, mesh, original, item) {
  const subjects = layersFor(scene, mesh, item)
  const { width, height } = renderer.domElement
  const gl = renderer.getContext()
  function frame() {
    renderer.render(scene, camera)
    const bytes = new Uint8Array(width * height * 4)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
    return bytes
  }
  const control = frame()
  const hooks = new Map()
  let colorDraws = 0
  const sunlightDraws = []
  for (const subject of subjects) subject.traverseVisible(object => {
    if (!object.isMesh || hooks.has(object)) return
    const previous = object.onAfterRender
    hooks.set(object, previous)
    object.onAfterRender = function (...args) {
      previous.apply(this, args)
      if (args[0] === renderer && !renderer.getRenderTarget() && !scene.overrideMaterial &&
          args[4].colorWrite && [this.material].flat().includes(args[4])) {
        colorDraws++
        const u = args[4].userData.canopyUniforms ?? args[4].userData.farCardUniforms
        if (u) {
          const values = {}
          for (const key of ['uSunDirection', 'uSunColor', 'uSunIntensity', 'uCamLocal', 'uFadeStart',
            'uFadeEnd', 'uFadeGrain', 'uCardYaw', 'uVariantIndex', 'uVariantCount']) {
            const value = u[key]?.value
            if (value != null) values[key] = value.toArray?.() ?? value
          }
          const program = gl.getParameter(gl.CURRENT_PROGRAM)
          const gpu = {}
          if (program) for (const key of Object.keys(values)) {
            const location = gl.getUniformLocation(program, key)
            if (location === null) continue
            const read = gl.getUniform(program, location)
            gpu[key] = ArrayBuffer.isView(read) ? [...read] : read
          }
          sunlightDraws.push({ name: this.name, count: this.count, ...values, gpu })
        }
      }
    }
  })
  let drawn
  try { drawn = frame() }
  finally { for (const [obj, previous] of hooks) obj.onAfterRender = previous }
  const image = renderer.domElement.toDataURL('image/png')
  const material = mesh.material
  const hidden = item.layer === 'surface' ? mesh.children : subjects
  const visibility = hidden.map(o => o.visible)
  let without, baseline
  try {
    if (item.layer === 'surface') mesh.material = original
    hidden.forEach(o => { o.visible = false })
    without = frame()
    baseline = renderer.domElement.toDataURL('image/png')
  } finally {
    mesh.material = material
    hidden.forEach((o, i) => { o.visible = visibility[i] })
  }
  let changedPixels = 0, unstablePixels = 0
  for (let i = 0; i < control.length; i += 4) {
    if (control[i] !== drawn[i] || control[i+1] !== drawn[i+1] || control[i+2] !== drawn[i+2]) unstablePixels++
    else if (drawn[i] !== without[i] || drawn[i+1] !== without[i+1] || drawn[i+2] !== without[i+2]) changedPixels++
  }
  return { image, baseline, changedPixels, unstablePixels, colorDraws, sunlightDraws }
}

// Diagnose a submitted batch with no visible color. Project one nearest populated
// instance of each batch from its real geometry, instance matrix and world matrix.
function batchBounds(scene, mesh, item, camera) {
  const rows = []
  for (const subject of layersFor(scene, mesh, item)) subject.traverseVisible(object => {
    if (!object.isInstancedMesh) return
    const geometry = object.geometry
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const matrix = new THREE.Matrix4(), center = new THREE.Vector3()
    const localCenter = geometry.boundingBox.getCenter(new THREE.Vector3())
    let nearest = Infinity, instance = null
    for (let i = 0; i < object.count; i++) {
      object.getMatrixAt(i, matrix)
      if (matrix.getMaxScaleOnAxis() < 1e-8) continue
      matrix.premultiply(object.matrixWorld)
      center.copy(localCenter).applyMatrix4(matrix)
      const distance = center.distanceToSquared(camera.position)
      if (distance >= nearest) continue
      nearest = distance
      instance = { center: center.toArray(), ndc: center.clone().project(camera).toArray(), row: i }
    }
    rows.push({ name: object.name, vertices: geometry.attributes.position.count,
      bounds: [geometry.boundingBox.min.toArray(), geometry.boundingBox.max.toArray()], instance,
      materials: [object.material].flat().map(m => ({ type: m.type, side: m.side, alphaTest: m.alphaTest })) })
  })
  return rows
}

window.prepareLegacy = async binding => {
  const mesh = await selectPrimitive(binding)
  const target = new THREE.Box3().setFromObject(mesh).getCenter(new THREE.Vector3())
  target.y += 5
  window.startLegacy = async ({ item, size, pose, environment, fixture }) => {
    const scene = new THREE.Scene()
    const canvas = document.querySelector('canvas')
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
    renderer.setSize(size.width, size.height)
    const camera = new THREE.PerspectiveCamera(pose.fov, size.width / size.height, 0.1, 10000)
    camera.position.fromArray(pose.eye)
    const cameraTarget = new THREE.Vector3().fromArray(pose.target)
    camera.lookAt(cameraTarget)
    camera.updateMatrixWorld()
    const runtime = installEnvironment(renderer, scene, environment)
    const original = mesh.material
    mesh.userData._modelId = fixture.modelId
    mesh.receiveShadow = environment.shadow.modelReceiveShadow
    scene.add(mesh)
    const presetId = fixture.preset
    useModelStore.setState({ meshMaterialMap: new Map([[fixture.modelId,
      new Map([[mesh.name, { presetId, visible: true, pickable: true }]])]]), bindingsVersion: 1 })
    useSeedthreeStore.setState({ presets: [{ id: presetId, config: item.config }], load: async () => {} })
    useShaderStore.setState({ presets: item.surfacePreset ? [item.surfacePreset] : [] })
    const query = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    const root = createRoot(canvas)
    root.configure({ gl: renderer, camera, scene, dpr: 1, flat: true, shadows: false, size: { ...size, top: 0, left: 0 } })
    root.render(<QueryClientProvider client={query}><PaneContext.Provider value={environment.zone}>
      <SceneEnvironmentContext.Provider value={runtime.state}>
        <MaterialRenderer><SeedThreeRenderer /><GroundTerrainRenderer /></MaterialRenderer>
      </SceneEnvironmentContext.Provider>
    </PaneContext.Provider></QueryClientProvider>)
    window.legacyStats = () => snapshot(scene, mesh, item, renderer)
    window.legacyCapture = () => capture(renderer, scene, camera, mesh, original, item)
    window.legacyBatchBounds = () => batchBounds(scene, mesh, item, camera)
    window.stopLegacy = () => { root.unmount(); runtime.unregister(); query.clear() }
    const gl = renderer.getContext(), debug = gl.getExtension('WEBGL_debug_renderer_info')
    return { target: cameraTarget.toArray(), eye: camera.position.toArray(), fov: camera.fov,
      width: canvas.width, height: canvas.height, toneMapping: renderer.toneMapping,
      hostSun: resolveEnvironmentLightFrame(runtime.state.resolved.config, runtime.state.zone).sun,
      renderer: debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) }
  }
  return { target: target.toArray(), vertices: mesh.geometry.attributes.position.count,
    triangles: (mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count) / 3, name: mesh.name }
}
