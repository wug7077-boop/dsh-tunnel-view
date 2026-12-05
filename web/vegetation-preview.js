import {
  AmbientLight, Box3, Color, DirectionalLight, HemisphereLight, PerspectiveCamera, Scene, Vector3, WebGLRenderer,
} from 'three'
import { disposeRendererDecoders } from './glb-decoders.js'
import { measurePreviewColor } from './vegetation-preview-color.js'
import { createPreviewModelCache } from './vegetation-preview-model.js'

const sharedModel = createPreviewModelCache()
const previews = new WeakMap()
let nextPreviewId = 0
// Fixed acquisition poses from the released-GLB harness, relative to the bound
// primitive's world-space bounds (not the bounds of the whole terrain model).
const offsets = { near: [0, 15, 30], mid: [0, 66, 125], far: [0, 100, 245] }
const fallbackLighting = {
  enabled: true, ambient: { enabled: false },
  hemisphere: { enabled: true, skyColor: '#ffffff', groundColor: '#546341', intensity: 2 },
  directional: { enabled: true, color: '#fff1c2', intensity: 3, direction: [10, 25, 10] },
}

function localPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return false
  const origin = globalThis.location?.origin ?? 'http://localhost'
  try { return new URL(path, origin).origin === origin } catch { return false }
}

function validateTarget({ model, binding, config }) {
  if (!model || !Number.isSafeInteger(model.modelId) || !Number.isSafeInteger(model.versionId) ||
    !localPath(model.glbUrl) || !/^[a-f\d]{64}$/i.test(model.sha256 ?? ''))
    throw Error('所选模型版本未提供可校验的已发布 GLB。')
  if (!binding || !['meshNodeId', 'gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex'].every(
    key => Number.isSafeInteger(binding[key]) && binding[key] >= 0)) throw Error('缺少完整的 GLB primitive 身份。')
  for (const key of ['modelId', 'versionId', 'sha256']) {
    if (binding[key] !== undefined && binding[key] !== model[key]) throw Error('绑定与已发布模型版本不匹配。')
  }
  if (binding.assetSource !== undefined && binding.assetSource !== (model.assetSource ?? 'assets')) throw Error('绑定与已发布模型版本不匹配。')
  if (!config || typeof config !== 'object') throw Error('缺少植被预览配置。')
}

function addLighting(scene, renderer, environment, target) {
  const lights = []
  const { enabled, ambient, hemisphere, directional } = environment?.lighting ?? fallbackLighting
  if (enabled && ambient?.enabled) lights.push(new AmbientLight(ambient.color, ambient.intensity))
  if (enabled && hemisphere?.enabled)
    lights.push(new HemisphereLight(hemisphere.skyColor, hemisphere.groundColor, hemisphere.intensity))
  const sun = enabled && directional?.enabled ? new DirectionalLight(directional.color, directional.intensity) : null
  const shadow = environment?.shadow
  const direction = new Vector3()
  if (sun) {
    direction.fromArray(directional.direction)
    if (directional.followGaze) sun.target.position.copy(target)
    if (directional.distance != null) direction.setLength(directional.distance)
    sun.position.copy(sun.target.position).add(direction)
    sun.castShadow = shadow ? shadow.castEnabled && shadow.canvasEnabled : true
    if (shadow?.mapSize) sun.shadow.mapSize.set(shadow.mapSize, shadow.mapSize)
    if (shadow) {
      for (const key of ['near', 'far', 'left', 'right', 'bottom', 'top'])
        if (Number.isFinite(shadow[key])) sun.shadow.camera[key] = shadow[key]
      for (const key of ['bias', 'normalBias', 'radius'])
        if (Number.isFinite(shadow[key])) sun.shadow[key] = shadow[key]
      sun.shadow.camera.updateProjectionMatrix()
    }
    lights.push(sun, sun.target)
  }
  if (renderer.shadowMap) renderer.shadowMap.enabled = shadow?.canvasEnabled ?? true
  scene.background = new Color(environment?.background?.color ?? '#90acbf')
  for (const light of lights) scene.add(light)
  return {
    sun, sunFrame: sun && { direction: direction.normalize().toArray(), intensity: sun.intensity, color: sun.color.toArray() },
    treeShadow: { castTiers: sun?.castShadow ? [0] : [], receiveTiers: shadow && !shadow.modelReceiveShadow ? [] : [0, 1] },
    dispose() { for (const light of lights) light.removeFromParent(); sun?.dispose() },
  }
}

function whileCurrent(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

/** Look up the live controller for an inspection of this pane's actual color buffer. */
export const vegetationPreviewFor = container => previews.get(container) ?? null

export function createVegetationPreview({ container, onStatus = () => {}, dependencies = {} }) {
  if (!container?.ownerDocument) throw TypeError('预览需要一个 DOM 容器。')
  previews.get(container)?.dispose()
  const id = ++nextPreviewId
  const doc = container.ownerDocument
  const canvas = doc.createElement('canvas')
  canvas.setAttribute('aria-label', '植被预览')
  canvas.dataset.vegetationPreview = 'true'
  const scene = new Scene()
  const camera = new PerspectiveCamera(55, 1, 0.1, 10000)
  const loadRuntime = dependencies.loadRenderer ?? (url => import(url))
  const acquire = dependencies.acquireModel ?? (dependencies.fetchModel || dependencies.parseModel || dependencies.digest
    ? createPreviewModelCache(dependencies) : sharedModel)
  const requestFrame = dependencies.requestFrame ?? (callback => requestAnimationFrame(callback))
  const cancelFrame = dependencies.cancelFrame ?? (frame => cancelAnimationFrame(frame))
  let renderer, frame, view, lastInput, lastReport
  let disposed = false
  let state = { phase: 'idle', source: null, camera: 'near', model: null, binding: null, error: null }

  function resources() {
    const info = renderer?.info
    return {
      geometries: info?.memory.geometries ?? 0, textures: info?.memory.textures ?? 0,
      programs: info?.programs?.length ?? 0, calls: info?.render.calls ?? 0, triangles: info?.render.triangles ?? 0,
      primitiveMounted: !!view?.mesh, coverMounted: !!view?.cover?.group.parent,
      contextLost: renderer?.getContext().isContextLost() ?? false,
    }
  }

  function stats() {
    const raw = view?.cover?.stats() ?? {}
    const surface = raw.surface ? { ...raw.surface } : null
    if (surface && surface.presetId === view?.registryKey) surface.presetId = lastInput?.presetId ?? null
    return { ...state, slots: raw.slots ?? 0, pending: raw.pending ?? 0, tiers: raw.tiers ?? [],
      firstDrawMs: raw.firstDrawMs ?? null, farCards: raw.farCards ?? [], outer: raw.outer ?? [], surface,
      errors: raw.errors ?? [], resources: { ...resources(), farBytes: raw.farBytes ?? 0, outerBytes: raw.outerBytes ?? 0 },
      pose: view?.target ? { eye: camera.position.toArray(), target: view.target.toArray(), fov: camera.fov } : null }
  }

  function publish(patch) {
    state = { ...state, ...patch }
    const status = stats()
    onStatus(status)
    const event = dependencies.makeEvent?.(status) ?? new CustomEvent('vegetation-preview-status', { detail: status })
    container.dispatchEvent(event)
    return status
  }

  function releaseView() {
    if (frame !== undefined) cancelFrame(frame)
    frame = undefined
    if (!view) return
    const old = view
    view = null
    old.controller.abort()
    old.cover?.dispose()
    old.unregister?.()
    old.mesh?.removeFromParent()
    if (old.mesh?.isInstancedMesh) old.mesh.dispose()
    old.lighting?.dispose()
    old.lease?.release()
  }

  function applyCamera() {
    if (!view?.target) return
    camera.position.fromArray(offsets[state.camera]).add(view.target)
    camera.lookAt(view.target)
    camera.updateMatrixWorld()
  }

  function draw() {
    const width = Math.max(1, container.clientWidth), height = Math.max(1, container.clientHeight)
    const ratio = renderer.getPixelRatio()
    if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio))
      renderer.setSize(width, height, false)
    if (camera.aspect !== width / height) {
      camera.aspect = width / height
      camera.updateProjectionMatrix()
    }
    view.cover.update(camera, view.lighting.sunFrame)
    renderer.render(scene, camera)
  }

  function tick(time) {
    frame = undefined
    if (!view?.cover || renderer.getContext().isContextLost()) return
    try {
      draw()
      if (time - lastReport >= 250) {
        lastReport = time
        publish({})
      }
      if (view?.cover && state.phase === 'running') frame = requestFrame(tick)
    } catch (error) {
      if (renderer.getContext().isContextLost()) return
      releaseView()
      publish({ phase: 'error', error: error.message || String(error) })
    }
  }

  function onLost(event) {
    event.preventDefault()
    if (disposed) return
    view?.controller.abort()
    if (frame !== undefined) cancelFrame(frame)
    frame = undefined
    publish({ phase: 'lost', error: 'WebGL 设备暂不可用，恢复后将重新挂载当前预览。' })
    // Let every registered GPU owner invalidate its resources before removing
    // its listener. A recovered device receives a fresh cover and current input.
    queueMicrotask(() => { if (state.phase === 'lost') releaseView() })
  }
  function onRestored() {
    if (!disposed && lastInput) void update(lastInput)
  }

  async function update(input) {
    if (disposed) return stats()
    releaseView()
    const current = { controller: new AbortController() }
    const { signal } = current.controller
    view = current
    lastInput = structuredClone(input)
    const { renderer: descriptor, model, binding, config, environment } = lastInput
    publish({ phase: 'loading', source: input.source === 'saved' ? 'saved' : 'draft',
      camera: Object.hasOwn(offsets, input.camera) ? input.camera : 'near', model: null, binding: null, error: null })
    try {
      if (!descriptor || descriptor.apiMajor !== 1 || !localPath(descriptor.moduleUrl) ||
          !localPath(descriptor.textureRoot) || typeof descriptor.version !== 'string' || !descriptor.version.trim())
        return publish({ phase: 'unavailable', error: '当前没有可用的植被渲染器。' })
      validateTarget(lastInput)
      const runtime = await whileCurrent(loadRuntime(descriptor.moduleUrl), signal)
      signal.throwIfAborted()
      if (runtime.apiMajor !== descriptor.apiMajor || runtime.version !== descriptor.version ||
          typeof runtime.mountSeedthreeCover !== 'function')
        return publish({ phase: 'unavailable', error: '植被渲染器与当前目录描述不兼容。' })
      if (!renderer) {
        try { renderer = dependencies.rendererFactory?.(canvas) ?? new WebGLRenderer({ canvas, antialias: true }) }
        catch { return publish({ phase: 'unavailable', error: '无法创建植被预览，请检查浏览器的 WebGL 2 支持。' }) }
        renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, 2))
        container.replaceChildren(canvas)
        canvas.addEventListener('webglcontextlost', onLost)
        canvas.addEventListener('webglcontextrestored', onRestored)
      }
      if (renderer.getContext().isContextLost()) return publish({ phase: 'lost', error: 'WebGL 设备暂不可用。' })
      current.lease = acquire(model, { renderer })
      const asset = await whileCurrent(current.lease.promise, signal)
      signal.throwIfAborted()
      const mesh = current.mesh = asset.primitive(binding)
      current.originalMaterial = mesh.material
      mesh.receiveShadow = environment?.shadow?.modelReceiveShadow ?? true
      scene.add(mesh)
      mesh.updateMatrixWorld(true)
      const bounds = new Box3().setFromObject(mesh)
      if (bounds.isEmpty()) throw Error('所选 primitive 没有可预览的几何体。')
      current.target = bounds.getCenter(new Vector3())
      current.target.y += 5
      applyCamera()
      current.lighting = addLighting(scene, renderer, environment, current.target)
      if (environment?.resolved) current.unregister = runtime.registerSceneEnvironment(renderer, scene,
        { zone: environment.zone ?? 'detail', resolved: environment.resolved })
      const presetId = lastInput.presetId ?? binding.presetId ?? null
      // The runtime shares contact/leaf registries by this key. A saved pane
      // and an unsaved draft of the same preset can have different species.
      current.registryKey = config.surfaceCoordination?.enabled ? 'preview:' + id + ':' + (presetId ?? 'draft') : presetId
      const surfacePreset = lastInput.surfacePreset?.id === config.surface?.presetId ? lastInput.surfacePreset : null
      current.cover = runtime.mountSeedthreeCover({ renderer, scene, mesh, config,
        presetId: current.registryKey, surfacePreset, textureRoot: descriptor.textureRoot,
        sunLight: current.lighting.sun, treeShadow: current.lighting.treeShadow,
        wind: () => environment?.wind ?? { strength: 0.7, speed: 1.2 } })
      draw()
      lastReport = performance.now()
      frame = requestFrame(tick)
      return publish({ phase: 'running', model: { assetSource: model.assetSource ?? 'assets', modelId: model.modelId, versionId: model.versionId,
        sha256: asset.sha256, bytes: asset.bytes }, binding: { meshNodeId: binding.meshNodeId, ...mesh.userData.gltfPrimitive } })
    } catch (error) {
      if (signal.aborted || view !== current) return { ...stats(), phase: 'cancelled' }
      releaseView()
      return publish({ phase: 'error', error: error.message || String(error) })
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    releaseView()
    lastInput = null
    canvas.removeEventListener('webglcontextlost', onLost)
    canvas.removeEventListener('webglcontextrestored', onRestored)
    doc.defaultView?.removeEventListener('pagehide', dispose)
    disposeRendererDecoders(renderer)
    renderer?.dispose()
    renderer?.forceContextLoss?.()
    if (previews.get(container) === controller) {
      previews.delete(container)
      container.replaceChildren()
    }
    publish({ phase: 'disposed', error: null })
    renderer = null
  }
  const controller = {
    update, stats, dispose,
    setCamera(name) {
      if (disposed || !Object.hasOwn(offsets, name)) return
      state.camera = name
      if (lastInput) lastInput.camera = name
      applyCamera()
      publish({})
    },
    measureColor(layer) {
      if (!view?.cover || state.phase !== 'running' || renderer.getContext().isContextLost()) return null
      return measurePreviewColor({ ...view, scene, renderer, camera }, layer)
    },
  }
  previews.set(container, controller)
  doc.defaultView?.addEventListener('pagehide', dispose)
  return controller
}
