import {
  AmbientLight, Box3, Color, DirectionalLight, Group, HemisphereLight, LoadingManager,
  MathUtils, PerspectiveCamera, Raycaster, Scene, Sphere, Vector2, Vector3, WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { createSceneShadows } from './scene-shadows.js'
import { createSceneFog } from './scene-fog.js'
import { createSceneSky } from './scene-sky.js'
import { createSceneAmbience } from './scene-ambience.js'
import { createSceneClouds } from './scene-clouds.js'
import { createSceneImageAdjustments } from './scene-image-adjustments.js'
import { loadFormalModels } from './formal-scene-models.js'
import { createFormalVegetation } from './formal-vegetation.js'
import { tagGltfPrimitiveIdentities } from './gltf-primitive-identity.js'
export { createBufferLoader } from './formal-scene-downloads.js'
import { createFormalTerrain } from './formal-scene-terrain.js'

function translucentColor(hex, opacity) {
  const color = Number.parseInt(hex.slice(1), 16)
  return `rgba(${color >> 16}, ${(color >> 8) & 255}, ${color & 255}, ${opacity})`
}

const fallbackLighting = {
  enabled: true,
  ambient: { enabled: false },
  hemisphere: { enabled: true, skyColor: '#ffffff', groundColor: '#a1aebd', intensity: 2.3 },
  directional: { enabled: true, color: '#fff3df', intensity: 2.7, direction: [2, 4, 3], followGaze: false },
}

function addSceneLighting(scene, { enabled, ambient, hemisphere, directional }, shadow) {
  const fill = enabled && ambient.enabled ? new AmbientLight(ambient.color, ambient.intensity) : null
  const sky = enabled && hemisphere.enabled
    ? new HemisphereLight(hemisphere.skyColor, hemisphere.groundColor, hemisphere.intensity) : null
  const sun = enabled && directional.enabled && directional.intensity > 0
    ? new DirectionalLight(directional.color, directional.intensity) : null
  const offset = sun ? new Vector3().fromArray(directional.direction) : null
  if (offset && (shadow || directional.distance !== undefined)) {
    const farMargin = Math.max((shadow?.far ?? 500) * 0.8, 1)
    const distance = directional.distance ?? farMargin
    offset.setLength(directional.followGaze ? Math.min(Math.max(distance, 1), farMargin) : distance)
  }
  if (sun && shadow?.canvasEnabled && shadow.castEnabled) {
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    sun.shadow.needsUpdate = true
    sun.shadow.mapSize.set(shadow.mapSize, shadow.mapSize)
    Object.assign(sun.shadow.camera, {
      near: shadow.near, far: shadow.far, left: shadow.left, right: shadow.right, bottom: shadow.bottom, top: shadow.top,
    })
    sun.shadow.camera.updateProjectionMatrix()
    Object.assign(sun.shadow, { bias: shadow.bias, normalBias: shadow.normalBias, radius: shadow.radius })
  }
  for (const light of [fill, sky, sun, sun?.target]) if (light) scene.add(light)
  return {
    get castsShadow() { return sun?.castShadow === true },
    sun,
    sunFrame: sun && { direction: offset.clone().normalize().toArray(), color: sun.color.toArray(), intensity: sun.intensity },
    invalidateShadow() { if (sun?.castShadow) sun.shadow.needsUpdate = true },
    dispose() {
      for (const light of [fill, sky, sun, sun?.target]) if (light) scene.remove(light)
      sun?.dispose()
    },
    update(gaze) {
      if (!sun) return
      if (directional.followGaze && !sun.target.position.equals(gaze)) {
        sun.target.position.copy(gaze)
        if (sun.castShadow) sun.shadow.needsUpdate = true
      }
      sun.position.copy(sun.target.position).add(offset)
    },
    evidence() {
      return {
        ambient: fill && { color: fill.color.getHexString(), intensity: fill.intensity },
        hemisphere: sky && { skyColor: sky.color.getHexString(), groundColor: sky.groundColor.getHexString(), intensity: sky.intensity },
        directional: sun && {
          color: sun.color.getHexString(), intensity: sun.intensity, target: sun.target.position.toArray(),
          direction: sun.position.clone().sub(sun.target.position).normalize().toArray(),
        },
      }
    },
  }
}

function disposeModel(root) {
  if (!root) return
  const textures = new Set()
  const materials = new Set()
  const geometries = new Set()
  root.traverse(node => {
    if (node.geometry) geometries.add(node.geometry)
    if (node.isInstancedMesh) node.dispose()
    if (node.material) {
      for (const material of [].concat(node.material)) materials.add(material)
    }
    node.skeleton?.dispose()
  })
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) {
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value)
    material.dispose()
  }
  for (const texture of textures) {
    texture.dispose()
    texture.source?.data?.close?.()
  }
}

function nextFrame(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => {
      cancelAnimationFrame(frame)
      reject(signal.reason)
    }
    const frame = requestAnimationFrame(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    })
    signal.addEventListener('abort', abort, { once: true })
  })
}

function parseGlb(buffer, signal, onGltfParsed) {
  const manager = new LoadingManager()
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/.test(url)) return url
    throw new Error('模型引用了外部文件，请将模型及贴图打包为独立 GLB。')
  })
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => { manager.abort(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    new GLTFLoader(manager).parseAsync(buffer, '').then(gltf => {
      if (signal.aborted) { disposeModel(gltf.scene); return }
      try {
        onGltfParsed?.(gltf)
        resolve(gltf.scene)
      } catch (error) {
        disposeModel(gltf.scene)
        reject(error)
      }
    }, () => reject(new Error('GLB 解析失败，请检查模型内容和所需解码器。')))
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createSceneContainerInstance(host, run, onContextLost) {
  const { baseline } = run
  const formal = Array.isArray(run.geometries)
  if (baseline.slot.containerId !== baseline.container.id) throw new Error('布局槽位与场景容器不匹配，请检查验证基线。')
  const lifetime = new AbortController()
  const scene = new Scene()
  const fog = createSceneFog(scene)
  const sky = createSceneSky(scene, fog.uniforms)
  const ambience = createSceneAmbience(host, run.ambientAudioUrl)
  const clouds = createSceneClouds(scene)
  let lighting
  let shadow
  let vignette
  let cloudConfig
  let wind
  function installEnvironment(environment) {
    wind = environment?.wind ?? { strength: 0, speed: 1 }
    lighting?.dispose()
    const background = environment?.background
    scene.background = !background || background.mode === 'color' ? new Color(background?.color ?? '#243746') : null
    host.style.removeProperty('background-image')
    if (background?.mode === 'gradient') {
      const { centerX, centerY, centerColor, midColor, midOffset, edgeColor, opacity = 1, gradientType, radius = 100 } = background
      const stop = (color, position) => `${opacity < 1 ? translucentColor(color, opacity) : color} ${position}%`
      const scale = gradientType === 'linear' ? 1 : radius / 100
      const stops = [stop(centerColor, 0), ...(midColor ? [stop(midColor, midOffset * scale)] : []), stop(edgeColor, 100 * scale)]
      host.style.backgroundImage = gradientType === 'linear' ? `linear-gradient(180deg, ${stops.join(', ')})`
        : `radial-gradient(ellipse at ${centerX}% ${centerY}%, ${stops.join(', ')})`
    }
    vignette?.remove()
    vignette = undefined
    if (environment?.vignette) {
      const { color, topOpacity, bottomOpacity, topReach, bottomReach } = environment.vignette
      const shade = alpha => translucentColor(color, alpha)
      vignette = document.createElement('div')
      vignette.dataset.skyVignette = ''
      vignette.setAttribute('aria-hidden', 'true')
      Object.assign(vignette.style, {
        position: 'absolute', inset: '0', pointerEvents: 'none',
        backgroundImage: `linear-gradient(130deg, ${shade(topOpacity)} 0%, ${shade(topOpacity * 0.4)} 29%, ${shade(0)} ${topReach}%), linear-gradient(0deg, ${shade(bottomOpacity)} 0%, ${shade(0)} ${bottomReach}%)`,
      })
      host.append(vignette)
    }
    shadow = environment?.shadow
    lighting = addSceneLighting(scene, environment?.lighting ?? fallbackLighting, shadow)
    fog.configure(environment?.fog, environment?.lighting)
    forest?.configureFog(environment?.fog, environment?.lighting?.enabled ? lighting.sunFrame : null)
    sky.configure(environment?.sky)
    cloudConfig = environment?.cloud
  }
  let renderer
  try { renderer = new WebGLRenderer({ antialias: true, alpha: true, logarithmicDepthBuffer: formal }) }
  catch { throw new Error('无法创建 3D 视口，请启用浏览器的 WebGL 2 后重试。') }
  const canvas = renderer.domElement
  canvas.setAttribute('aria-label', '隧道模型，可拖动旋转或滚轮缩放')
  host.replaceChildren(canvas)
  host.dataset.runId = run.id
  host.dataset.instanceId = run.id
  host.dataset.containerId = baseline.container.id
  host.dataset.slotId = baseline.slot.id
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  // The published formal camera poses were framed with a 45-degree vertical field of view.
  const camera = new PerspectiveCamera(formal ? 45 : 46, 1, 0.01, 1e6)
  canvas.dataset.verticalFov = String(camera.fov)
  camera.position.fromArray(baseline.camera.position)
  const controls = new OrbitControls(camera, canvas)
  controls.enabled = !formal
  controls.target.fromArray(baseline.camera.target)
  controls.update()
  const placement = new Group()
  placement.position.fromArray(baseline.model.position)
  placement.rotation.set(...baseline.model.rotation)
  placement.scale.fromArray(baseline.model.scale)
  scene.add(placement)
  const bounds = new Box3()
  const sphere = new Sphere()
  const loadedBounds = new Box3()
  const clippingSphere = formal ? new Sphere() : sphere
  let model
  let terrain
  let backgroundFrame
  let interactive = false
  let awaitingRestoredFrame = false
  let deferredDraw = false
  let disposed = false
  let pointerStart
  let imageAdjustmentConfig = run.imageAdjustments
  const imageAdjustments = createSceneImageAdjustments(renderer, draw, run.onImageAdjustmentsIssue)
  imageAdjustments.configure(imageAdjustmentConfig)
  let keepInFrame = formal && run.autoFrame
  const shadows = createSceneShadows(renderer, scene)
  const forestAssets = new Set(run.geometries?.filter(row => row.vegetationEnabled).map(row => row.assetKey))
  const forest = formal && forestAssets.size ? createFormalVegetation({
    inputs: run.vegetationInputs, surfacePresets: run.surfacePresets, vegetationRenderer: run.vegetationRenderer,
    signal: lifetime.signal, scene, renderer, camera, draw,
    report: message => run.onVegetationIssue?.(message),
    options: () => ({
      sunLight: lighting.sun, wind: () => wind, terrainBend: () => terrain?.bend() ?? null,
      treeShadow: { castTiers: lighting.castsShadow ? [0] : [], receiveTiers: shadow?.canvasEnabled && shadow.modelReceiveShadow ? [0, 1] : [] },
    }),
  }) : null
  installEnvironment(baseline)
  shadows.configure(shadow, lighting.castsShadow, bounds)

  function draw() {
    if (lifetime.signal.aborted || renderer.getContext().isContextLost()) return
    deferredDraw = Boolean(forest && !forest.canDraw())
    if (deferredDraw) return
    if (clippingSphere.radius > 0) updateClipping(clippingSphere.center, clippingSphere.radius)
    let lightTarget = controls.target
    if (terrain) {
      const bend = String(terrain.update(camera.position.y))
      if (canvas.dataset.terrainBend !== bend) {
        canvas.dataset.terrainBend = bend
        lighting.invalidateShadow()
      }
      if (lighting.castsShadow) lightTarget = terrain.shadowTarget(controls.target, bounds)
    }
    lighting.update(lightTarget)
    shadows.beforeDraw()
    sky.beforeDraw()
    clouds.beforeDraw()
    forest?.beforeDraw(lighting.sunFrame)
    const sceneTriangles = imageAdjustments.render(scene, camera)
    forest?.afterDraw()
    const shadowFrame = shadows.evidence()
    canvas.dataset.cameraPosition = JSON.stringify(camera.position.toArray())
    canvas.dataset.cameraTarget = JSON.stringify(controls.target.toArray())
    const cloudFrame = clouds.evidence()
    canvas.dataset.triangles = String(sceneTriangles - sky.drawnTriangles() - cloudFrame.drawn * 12 - (shadowFrame.receiverDrawn ? 2 : 0))
    canvas.dataset.cloud = JSON.stringify(cloudFrame)
    canvas.dataset.sky = String(sky.drawnTriangles() > 0)
    canvas.dataset.shadow = JSON.stringify(shadowFrame)
    canvas.dataset.fog = JSON.stringify(fog.evidence())
    canvas.dataset.lighting = JSON.stringify(lighting.evidence())
    canvas.dataset.lightCount = String(scene.children.filter(node => node.isLight).length)
    if (awaitingRestoredFrame && !renderer.getContext().isContextLost()) {
      awaitingRestoredFrame = false
      controls.enabled = true
      canvas.dataset.contextState = 'restored'
      run.onContextState?.('restored')
    }
  }

  async function finishDeferredDraw(signal) {
    while (deferredDraw && !renderer.getContext().isContextLost()) {
      await nextFrame(signal)
      if (deferredDraw) draw()
    }
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = host
    if (!width || !height) return
    renderer.setSize(width, height, false)
    imageAdjustments.resize()
    camera.aspect = width / height
    canvas.dataset.aspect = String(camera.aspect)
    camera.updateProjectionMatrix()
    if (keepInFrame && sphere.radius > 0) frameBounds()
    draw()
  }

  function updateClipping(center, radius) {
    const distance = camera.position.distanceTo(center)
    camera.near = Math.max(0.001, (distance - radius) / 4)
    camera.far = Math.max(distance + radius * 10, distance * 3, camera.near + 1, run.terrain ? 45000 : 0)
    if (cloudConfig?.count) {
      const { x, y, z } = camera.position
      camera.far = Math.max(camera.far, Math.hypot(x - center.x, y - cloudConfig.altitude, z - center.z) + 240)
    }
    camera.updateProjectionMatrix()
  }

  function contextLost(event) {
    event.preventDefault()
    imageAdjustments.dispose()
    if (forest && interactive) {
      awaitingRestoredFrame = false
      controls.enabled = false
      pointerStart = undefined
      canvas.dataset.contextState = 'lost'
      run.onContextState?.('lost')
      return
    }
    lifetime.abort(new Error('3D 视口已中断，请重新验证。'))
    onContextLost()
  }
  function startPick(event) {
    pointerStart = interactive && controls.enabled && event.button === 0 ? [event.clientX, event.clientY] : undefined
  }

  function selectPick(event) {
    const start = pointerStart
    pointerStart = undefined
    if (!start || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 4 || !model) return
    const rect = canvas.getBoundingClientRect()
    const ray = new Raycaster()
    ray.setFromCamera(new Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2), camera)
    const hit = ray.intersectObject(model).find(row => row.object.userData.placements &&
      !(canvas.dataset.terrainBend === 'true' && row.object.userData.formalTerrain))
    if (!hit) return
    const place = hit.object.userData.placements[hit.instanceId ?? 0]
    if (place) run.onPick({ name: place.name, placementId: place.placementId, modelId: place.modelId,
      versionId: place.versionId, meshName: hit.object.name })
  }

  if (formal && run.onPick) {
    canvas.addEventListener('pointerdown', startPick)
    canvas.addEventListener('pointerup', selectPick)
  }
  canvas.addEventListener('webglcontextlost', contextLost)
  canvas.addEventListener('webglcontextrestored', () => {
    if (canvas.dataset.contextState !== 'lost') return
    awaitingRestoredFrame = true
    imageAdjustments.configure(imageAdjustmentConfig)
    lighting.invalidateShadow()
    draw()
  }, { signal: lifetime.signal })
  const stopAutoFrame = () => { keepInFrame = false }
  const drawOnCameraChange = forest?.drawOnCameraChange ?? draw
  controls.addEventListener('start', stopAutoFrame)
  controls.addEventListener('change', drawOnCameraChange)
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()

  function corners() {
    const { min, max } = bounds
    return [min.x, max.x].flatMap(x => [min.y, max.y].flatMap(y =>
      [min.z, max.z].map(z => new Vector3(x, y, z))))
  }

  function frameBounds() {
    const { center, radius } = sphere
    const direction = camera.position.clone().sub(controls.target).normalize()
    if (!direction.lengthSq()) direction.set(1, 0.7, 1).normalize()
    const halfY = MathUtils.degToRad(camera.fov / 2)
    const halfFov = Math.min(halfY, Math.atan(Math.tan(halfY) * camera.aspect))
    let distance = radius * 1.12 / Math.sin(halfFov)
    if (formal) {
      const right = new Vector3().crossVectors(camera.up, direction).normalize()
      if (right.lengthSq() > 0.01) {
        const up = new Vector3().crossVectors(direction, right)
        const tanY = Math.tan(halfY)
        const tanX = tanY * camera.aspect
        distance = Math.max(radius * .1, ...corners().map(point => {
          const delta = point.sub(center)
          const margin = Math.max(Math.abs(delta.dot(right)) / tanX, Math.abs(delta.dot(up)) / tanY)
          return delta.dot(direction) + margin * 1.18
        }))
      }
    }
    controls.target.copy(center)
    camera.position.copy(center).addScaledVector(direction, distance)
    controls.update()
  }

  function recordBounds() {
    canvas.dataset.boundsCenter = JSON.stringify(sphere.center.toArray())
    canvas.dataset.boundsMin = JSON.stringify(bounds.min.toArray())
    canvas.dataset.boundsMax = JSON.stringify(bounds.max.toArray())
  }

  function drawFirstAsset(asset) {
    // 只记录主渲染通道实际提交的业务网格，排除天空、阴影接收面等环境几何。
    let witness
    const restore = []
    asset.traverse(mesh => {
      if (!mesh.isMesh) return
      const previous = mesh.onAfterRender
      mesh.onAfterRender = function (...args) {
        previous.apply(this, args)
        if (!witness || mesh.userData.formalTerrain) witness = mesh
      }
      restore.push(() => { mesh.onAfterRender = previous })
    })
    try { draw() }
    finally { for (const reset of restore) reset() }
    return witness
  }

  async function attachFormalAsset(asset, report, terrainMeshes, signal) {
    shadows.registerModel(asset)
    fog.registerModel(asset)
    if (terrain) terrain.attach(asset)
    else if (run.terrain && terrainMeshes) {
      const center = new Box3().setFromObject(asset).getCenter(new Vector3())
      terrain = createFormalTerrain(model, run.terrain, center)
    }

    loadedBounds.expandByObject(asset).getBoundingSphere(clippingSphere)
    if (report.focusBounds.isEmpty()) bounds.copy(loadedBounds)
    else bounds.copy(report.focusBounds)
    bounds.getBoundingSphere(sphere)
    canvas.dataset.mountedCount = String(report.count)
    canvas.dataset.terrainMeshes = String(report.terrainMeshes)
    if (bounds.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) return false

    recordBounds()
    const notifyTerrain = () => {
      if (asset.userData.vegetationBound && forestAssets.has(asset.userData.assetKey)) void forest.attach({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId,
      })
      if (terrainMeshes) run.onTerrainMounted?.({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId,
        scene, renderer, camera, signal: lifetime.signal, draw,
      })
    }
    if (interactive) {
      notifyTerrain()
      backgroundFrame ??= nextFrame(signal).then(() => {
        shadows.updateBounds(bounds)
        lighting.invalidateShadow()
        draw()
      }).finally(() => { backgroundFrame = undefined })
      await backgroundFrame
      return true
    }
    if (keepInFrame) frameBounds()
    clouds.configure(cloudConfig, sphere.center)
    shadows.updateBounds(bounds)
    lighting.invalidateShadow()
    const witness = drawFirstAsset(asset)
    if (witness && Number(canvas.dataset.triangles) > 0 && !renderer.getContext().isContextLost()) {
      canvas.dataset.firstFrameMesh = witness.name
      canvas.dataset.firstFrameModel = String(witness.userData.placements[0].modelId)
      canvas.dataset.firstFrameTerrain = String(Boolean(witness.userData.formalTerrain))
      canvas.dataset.firstFrameAt = String(performance.now())
      canvas.dataset.firstFrameTriangles = canvas.dataset.triangles
      // 让合成器提交主体画面，再放行交互和后台任务。
      await nextFrame(signal)
      interactive = true
      controls.enabled = true
      run.onInteractive?.()
      canvas.dataset.interactiveAt = String(performance.now())
    }
    notifyTerrain()
    await nextFrame(signal)
    return interactive
  }

  return {
    setImageAdjustments(settings) {
      if (lifetime.signal.aborted) return
      imageAdjustmentConfig = settings
      if (renderer.getContext().isContextLost()) return
      imageAdjustments.configure(settings)
      draw()
    },
    async setEnvironment(environment) {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      await nextFrame(signal)
      await ambience.configure(environment?.ambience, signal)
      installEnvironment(environment)
      clouds.configure(cloudConfig, sphere.center)
      shadows.configure(shadow, lighting.castsShadow, bounds)
      draw()
      await finishDeferredDraw(signal)
      if (Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
        throw new Error('环境切换后视口未绘制模型。')
      }
    },
    async mount() {
      const signal = formal ? lifetime.signal : AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)])
      if (formal) {
        model = new Group()
        placement.add(model)
        // 下载按字节进度和尝试次数限时；各次解析与绘制从实际开始时单独计时。
        const phaseSignal = () => AbortSignal.any([signal, AbortSignal.timeout(90000)])
        const report = await loadFormalModels(model, run.geometries, async (key, current) => {
          const bytes = await run.assetBuffer(key, current)
          return parseGlb(bytes, phaseSignal(), gltf => {
            if (forestAssets.has(key)) tagGltfPrimitiveIdentities(gltf)
            run.onGltfParsed?.(gltf)
          })
        }, signal, disposeModel, (asset, current, terrainMeshes) =>
          attachFormalAsset(asset, current, terrainMeshes, phaseSignal()))
        if (!report.count) {
          const failure = report.failures[0]
          throw new Error('没有可绘制的模型。' + (failure ? failure.name + ' · ' + failure.message : '请检查场景资产。'))
        }
        if (!interactive) throw new Error('初始镜头未绘制模型三角面，请核对模型摆放和基线镜头。')
        await finishDeferredDraw(phaseSignal())
        await ambience.configure(baseline.ambience, phaseSignal())
        signal.throwIfAborted()
        canvas.dataset.modelId = baseline.model.id
        canvas.dataset.allReadyAt = String(performance.now())
        return report
      } else {
        const modelUrl = run.modelUrl ?? '/twin/api/scene-verification/model?' + new URLSearchParams({ runId: run.id })
        const response = await fetch(modelUrl, { signal })
        if (!response.ok) {
          const result = await response.json().catch(() => ({}))
          const reason = result.message || result.error || ('HTTP ' + response.status)
          throw new Error('模型「' + baseline.model.name + '」加载失败。' + reason)
        }
        const parsed = await parseGlb(await response.arrayBuffer(), signal)
        if (signal.aborted) { disposeModel(parsed); signal.throwIfAborted() }
        model = parsed
        placement.add(model)
        scene.updateMatrixWorld(true)
        bounds.setFromObject(placement, true)
      }
      bounds.getBoundingSphere(sphere)
      if (bounds.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) {
        throw new Error('模型没有可定位的几何，请检查基线模型。')
      }
      shadows.registerModel(model)
      fog.registerModel(model)
      if (run.autoFrame) frameBounds()
      clouds.configure(cloudConfig, sphere.center)
      lighting.invalidateShadow()
      shadows.configure(shadow, lighting.castsShadow, bounds)
      await nextFrame(signal)
      draw()
      if (Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
        throw new Error('初始镜头未绘制模型三角面，请核对模型摆放和基线镜头。')
      }
      await ambience.configure(baseline.ambience, signal)
      canvas.dataset.modelId = baseline.model.id
      recordBounds()
      const source = baseline.environmentPreset ?? baseline.source?.lightingPreset
      const description = source ? ' 灯光使用旧预设「' + source.name + '」修订 ' + source.revision + '。' : ''
      return '「' + baseline.model.name + '」首帧已绘制 ' + canvas.dataset.triangles + ' 个三角面。' + description
    },

    setCamera(preset) {
      keepInFrame = false
      camera.position.fromArray(preset.position)
      controls.target.fromArray(preset.target)
      controls.update()
      draw()
    },

    async focus() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      const { center, radius } = sphere.clone()
      const targetCorners = corners()
      keepInFrame = formal
      frameBounds()
      await nextFrame(signal)
      draw()
      await finishDeferredDraw(signal)
      // 校验真实视口的投影及目标，防止用户移动镜头后收到上一帧的落位回执。
      for (const corner of targetCorners) {
        const point = corner.project(camera)
        if (![point.x, point.y, point.z].every(n => Number.isFinite(n) && Math.abs(n) <= 1.0001)) {
          throw new Error('聚焦后模型仍超出视口，请重新验证。')
        }
      }
      if (controls.target.distanceTo(center) > Math.max(1e-6, radius * 1e-5)
          || Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
        throw new Error('镜头落位时未能核实目标模型，请重新验证。')
      }
      return '「' + baseline.model.name + '」已在目标视口完整入镜。'
    },

    dispose() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      observer.disconnect()
      canvas.removeEventListener('webglcontextlost', contextLost)
      canvas.removeEventListener('pointerdown', startPick)
      canvas.removeEventListener('pointerup', selectPick)
      controls.removeEventListener('change', drawOnCameraChange)
      controls.removeEventListener('start', stopAutoFrame)
      controls.dispose()
      imageAdjustments.dispose()
      terrain?.dispose()
      disposeModel(model)
      shadows.dispose()
      fog.configure()
      sky.dispose()
      ambience.dispose()
      clouds.dispose()
      vignette?.remove()
      lighting.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
      canvas.remove()
      host.style.removeProperty('background-image')
      delete host.dataset.runId
      delete host.dataset.instanceId
      delete host.dataset.containerId
      delete host.dataset.slotId
    },
  }
}
