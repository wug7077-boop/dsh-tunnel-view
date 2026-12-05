import {
  AmbientLight, Box3, Color, DirectionalLight, Group, HemisphereLight, LoadingManager,
  MathUtils, PerspectiveCamera, Scene, Sphere, Vector3, WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { configureGltfLoader, disposeRendererDecoders, needsCompressedDecoders, readGlbExtensions } from './glb-decoders.js'
import { createSceneShadows } from './scene-shadows.js'
import { createSceneFog } from './scene-fog.js'
import { createSceneSky } from './scene-sky.js'
import { createSceneAmbience } from './scene-ambience.js'
import { createSceneClouds } from './scene-clouds.js'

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

function addSceneLighting(scene, { enabled, ambient, hemisphere, directional }, shadow, reversedDepth) {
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
    Object.assign(sun.shadow, { bias: reversedDepth ? -shadow.bias : shadow.bias, normalBias: shadow.normalBias, radius: shadow.radius })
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

export function disposeModel(root, options = {}) {
  if (!root) return
  const protectedTextures = options.protectedTextures
  const protectedSources = options.protectedSources
  const textures = new Set()
  const sources = new Set()
  const materials = new Set()
  const geometries = new Set()
  root.traverse(node => {
    if (node.geometry) geometries.add(node.geometry)
    if (node.isInstancedMesh) node.dispose()
    if (node.material) {
      for (const material of [].concat(node.material)) materials.add(material)
    }
    if (node.userData?.wrappedOriginalMaterials) {
      for (const material of [].concat(node.userData.wrappedOriginalMaterials)) if (material) materials.add(material)
    }
    node.skeleton?.dispose()
  })
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) {
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value)
    material.dispose()
  }
  for (const texture of textures) {
    if (protectedTextures?.has(texture)) continue
    if (texture.source && !protectedSources?.has(texture.source)) sources.add(texture.source)
    texture.dispose()
  }
  for (const source of sources) {
    source.data?.close?.()
  }
}

export function nextFrame(signal) {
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

export function parseGlb(buffer, signal, onGltfParsed, options) {
  const manager = new LoadingManager()
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/.test(url)) return url
    throw new Error('模型引用了外部文件，请将模型及贴图打包为独立 GLB。')
  })
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => { manager.abort(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    const loader = new GLTFLoader(manager)
    const extensions = readGlbExtensions(buffer)
    let cleanup = () => {}
    let failed = false
    const parsed = needsCompressedDecoders(extensions)
      ? configureGltfLoader(loader, extensions, options).then(dispose => {
        cleanup = dispose
        if (signal.aborted) throw signal.reason
        return loader.parseAsync(buffer, '')
      })
      : loader.parseAsync(buffer, '')
    parsed.then(gltf => {
      if (signal.aborted) { disposeModel(gltf.scene); return }
      try {
        onGltfParsed?.(gltf)
        resolve(gltf.scene)
      } catch (error) {
        disposeModel(gltf.scene)
        reject(error)
      }
    }, () => {
      failed = !signal.aborted
      reject(new Error('GLB 解析失败，请检查模型内容和所需解码器。'))
    })
      .finally(() => {
        cleanup({ failed })
        signal.removeEventListener('abort', abort)
      })
  })
}

/**
 * 纯 3D 视口内核：渲染器、相机与轨道控制、尺寸、基础环境栈、取景、环境切换，以及 WebGL 上下文丢失与恢复。
 * 内核不认识具体场景：模型怎么装、镜头取多远由入口以策略注入，逐帧的附加行为由扩展经钩子参与。
 *
 * createRenderer(options, size) 可提供视口私有的 renderer、主绘制 draw(scene, camera) 和输出资源 dispose()。
 * createShadows(renderer, scene) 可替换默认的阴影策略（默认使用单阴影图 createSceneShadows）。
 * 选项：verticalFov 为垂直视场角（度）；logarithmicDepthBuffer 启用对数深度缓冲；autoFrame 启用自动取景，
 * 即尺寸变化时保持模型入镜，直到用户移动镜头或 setCamera；minFar 为远裁剪面下限。
 *
 * 挂载策略 mountModel(signal) 负责下载、解析并把模型根节点放进 placement，返回值即 mount() 的结果。
 * 未提供时按 modelUrl 下载并解析单个 GLB。取景距离策略 frameDistance(view) 收到按包围球算出的默认距离，
 * 返回实际采用的距离；未提供时沿用默认距离。
 *
 * 扩展经 extensions 传入，在首帧之前就位，随内核一起释放；钩子均可省略。
 * - onInit(core)：就位时调用，用来读取内核句柄或创建自己的资源。
 * - canDraw()：每帧绘制前询问，返回 false 时本帧推迟。
 * - beforeDraw(frame)、afterDraw(frame)：主通道绘制前后。frame 携带相机、场景等句柄，
 *   改写 frame.lightTarget 可指定本帧灯光的注视点。
 * - render(scene, camera, drawScene)：包裹主通道。drawScene() 执行下一层并返回业务三角数，
 *   返回值记为本帧的业务三角数。
 * - onResize()：渲染尺寸随宿主更新之后。
 * - onEnvironmentChanged(environment, core)：环境安装完成之后；onInit 之后先对基线环境触发一次。
 * - onCameraChange(defaultDraw)：镜头移动后的重绘请求，由第一个提供该钩子的扩展接管。
 * - survivesContextLoss()：上下文丢失时询问。返回 true 表示扩展能在恢复后重建资源，
 *   内核转而等待恢复；没有扩展能挺过时中断视口并调用 onContextLost。
 * - onContextLost()、onContextRestored()：WebGL 上下文丢失与恢复。
 * - dispose()：内核释放时调用。
 */
export function createViewportCore(host, run, onContextLost, {
  verticalFov = 46, logarithmicDepthBuffer = false, autoFrame = false, minFar = 0,
  createRenderer = options => ({ renderer: new WebGLRenderer(options) }),
  createShadows = createSceneShadows,
  modelUrl, mountModel, frameDistance = view => view.distance, extensions = [],
} = {}) {
  const { baseline } = run
  if (baseline.slot.containerId !== baseline.container.id) throw new Error('布局槽位与场景容器不匹配，请检查验证基线。')
  const lifetime = new AbortController()
  const scene = new Scene()
  const ambience = createSceneAmbience(host, run.ambientAudioUrl)
  const clouds = createSceneClouds(scene)
  let lighting
  let shadow
  let vignette
  let cloudConfig
  let wind
  let environment
  function installEnvironment(next) {
    environment = next
    wind = next?.wind ?? { strength: 0, speed: 1 }
    lighting?.dispose()
    const background = next?.background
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
    if (next?.vignette) {
      const { color, topOpacity, bottomOpacity, topReach, bottomReach } = next.vignette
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
    shadow = next?.shadow
    lighting = addSceneLighting(scene, next?.lighting ?? fallbackLighting, shadow, renderer.capabilities?.reversedDepthBuffer)
    fog.configure(next?.fog, next?.lighting)
    sky.configure(next?.sky)
    cloudConfig = next?.cloud
  }
  const pixelRatio = Math.min(window.devicePixelRatio, 2)
  let output
  try {
    output = createRenderer({ antialias: true, alpha: true, logarithmicDepthBuffer },
      { width: host.clientWidth, height: host.clientHeight, pixelRatio })
  } catch { throw new Error('无法创建 3D 视口，请启用浏览器的 WebGL 2 后重试。') }
  const { renderer } = output
  const canvas = renderer.domElement
  canvas.setAttribute('aria-label', '隧道模型，可拖动旋转或滚轮缩放')
  host.replaceChildren(canvas)
  host.dataset.runId = run.id
  host.dataset.instanceId = run.id
  host.dataset.containerId = baseline.container.id
  host.dataset.slotId = baseline.slot.id
  renderer.setPixelRatio(pixelRatio)
  const camera = new PerspectiveCamera(verticalFov, 1, 0.01, 1e6)
  canvas.dataset.verticalFov = String(camera.fov)
  camera.position.fromArray(baseline.camera.position)
  const controls = new OrbitControls(camera, canvas)
  controls.target.fromArray(baseline.camera.target)
  controls.update()
  // 模型摆放组按基线摆放参数变换，挂载策略把模型根节点放进其中，内核释放时一并释放其下资源。
  const placement = new Group()
  placement.position.fromArray(baseline.model.position)
  placement.rotation.set(...baseline.model.rotation)
  placement.scale.fromArray(baseline.model.scale)
  scene.add(placement)
  const bounds = new Box3()
  const worldBounds = new Box3()
  const sphere = new Sphere()
  const clippingSphere = new Sphere()
  let awaitingRestoredFrame = false
  let deferredDraw = false
  let disposed = false
  let keepInFrame = autoFrame
  const shadows = createShadows(renderer, scene)
  const fog = createSceneFog(scene, renderer)
  const sky = createSceneSky(scene, fog.uniforms)
  installEnvironment(baseline)
  shadows.configure(shadow, lighting.castsShadow, bounds, worldBounds)

  function drawScene() {
    if (output.draw) return output.draw(scene, camera)
    renderer.render(scene, camera)
    return renderer.info.render.triangles
  }
  // render 钩子由外到内依次包裹，最内层是内核的直接绘制。
  const renderScene = extensions.filter(extension => extension.render)
    .reduceRight((inner, extension) => () => extension.render(scene, camera, inner), drawScene)

  function draw() {
    if (lifetime.signal.aborted || renderer.getContext().isContextLost()) return
    deferredDraw = extensions.some(extension => extension.canDraw?.() === false)
    if (deferredDraw) return
    if (clippingSphere.radius > 0) updateClipping()
    const frame = { camera, scene, renderer, canvas, controls, lightTarget: controls.target, sunFrame: lighting.sunFrame }
    for (const extension of extensions) extension.beforeDraw?.(frame)
    lighting.update(frame.lightTarget)
    shadows.beforeDraw(frame)
    sky.beforeDraw()
    clouds.beforeDraw()
    const sceneTriangles = renderScene()
    for (const extension of extensions) extension.afterDraw?.(frame)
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
    for (const extension of extensions) extension.onResize?.()
    camera.aspect = width / height
    canvas.dataset.aspect = String(camera.aspect)
    camera.updateProjectionMatrix()
    if (keepInFrame && sphere.radius > 0) frameBounds()
    draw()
  }

  function updateClipping() {
    const { center, radius } = clippingSphere
    const distance = camera.position.distanceTo(center)
    camera.near = Math.max(0.001, (distance - radius) / 4)
    camera.far = Math.max(distance + radius * 10, distance * 3, camera.near + 1, minFar)
    if (cloudConfig?.count) {
      const { x, y, z } = camera.position
      camera.far = Math.max(camera.far, Math.hypot(x - center.x, y - cloudConfig.altitude, z - center.z) + 240)
    }
    camera.updateProjectionMatrix()
  }

  function contextLost(event) {
    event.preventDefault()
    shadows.onContextLost?.()
    for (const extension of extensions) extension.onContextLost?.()
    if (extensions.some(extension => extension.survivesContextLoss?.())) {
      awaitingRestoredFrame = false
      controls.enabled = false
      canvas.dataset.contextState = 'lost'
      run.onContextState?.('lost')
      return
    }
    lifetime.abort(new Error('3D 视口已中断，请重新验证。'))
    onContextLost()
  }

  let orbitGesture = false
  let framing = false
  function startOrbit() { orbitGesture = true }
  function endOrbit() { orbitGesture = false }
  const cameraChange = extensions.find(extension => extension.onCameraChange)?.onCameraChange
  function onCameraChange() {
    // 单击拾取也会触发 start/end。仅当手势真的改变镜头时退出自动取景。
    if (orbitGesture && !framing) keepInFrame = false
    cameraChange ? cameraChange(draw) : draw()
  }
  function contextRestored() {
    if (canvas.dataset.contextState !== 'lost') return
    awaitingRestoredFrame = true
    for (const extension of extensions) extension.onContextRestored?.()
    lighting.invalidateShadow()
    shadows.invalidate?.()
    draw()
  }
  const observer = new ResizeObserver(resize)

  function corners({ min, max }) {
    return [min.x, max.x].flatMap(x => [min.y, max.y].flatMap(y =>
      [min.z, max.z].map(z => new Vector3(x, y, z))))
  }

  function boundsInView(target) {
    return corners(target).every(corner => {
      const point = corner.project(camera)
      return [point.x, point.y, point.z].every(n => Number.isFinite(n) && Math.abs(n) <= 1.0001)
        && (!camera.reversedDepth || point.z >= -0.0001)
    })
  }

  function frameBounds(target = bounds) {
    if (target !== bounds) keepInFrame = false
    const { center, radius } = target === bounds ? sphere : target.getBoundingSphere(new Sphere())
    const direction = camera.position.clone().sub(controls.target).normalize()
    if (!direction.lengthSq()) direction.set(1, 0.7, 1).normalize()
    const halfY = MathUtils.degToRad(camera.fov / 2)
    const halfFov = Math.min(halfY, Math.atan(Math.tan(halfY) * camera.aspect))
    const distance = frameDistance({ camera, center, radius, direction, corners: corners(target),
      distance: radius * 1.12 / Math.sin(halfFov) })
    controls.target.copy(center)
    camera.position.copy(center).addScaledVector(direction, distance)
    framing = true
    try { controls.update() } finally { framing = false }
  }

  function recordBounds() {
    canvas.dataset.boundsCenter = JSON.stringify(sphere.center.toArray())
    canvas.dataset.boundsMin = JSON.stringify(bounds.min.toArray())
    canvas.dataset.boundsMax = JSON.stringify(bounds.max.toArray())
  }

  /** 环境栈登记已挂进场景的模型：阴影和山地雾着色器按它的材质生效。 */
  function registerModel(root, options) {
    shadows.registerModel(root, options)
    fog.registerModel(root)
  }

  /** 登记取景包围盒，取景、阴影接收面和聚焦核对都按它计算；clip 为裁剪范围，省略时同取景包围盒。 */
  function setBounds(framed, clip = framed) {
    bounds.copy(framed)
    worldBounds.copy(clip)
    bounds.getBoundingSphere(sphere)
    clip.getBoundingSphere(clippingSphere)
  }

  // 默认挂载策略：下载并解析单个 GLB，放进摆放组，首帧出图后播放环境声。
  async function loadModel(signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const response = await fetch(modelUrl, { signal: deadline })
    if (!response.ok) {
      const result = await response.json().catch(() => ({}))
      const reason = result.message || result.error || ('HTTP ' + response.status)
      throw new Error('模型「' + baseline.model.name + '」加载失败。' + reason)
    }
    const parsed = await parseGlb(await response.arrayBuffer(), deadline, undefined, { renderer })
    if (deadline.aborted) { disposeModel(parsed); deadline.throwIfAborted() }
    placement.add(parsed)
    scene.updateMatrixWorld(true)
    setBounds(new Box3().setFromObject(placement, true))
    if (bounds.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) {
      throw new Error('模型没有可定位的几何，请检查基线模型。')
    }
    registerModel(parsed)
    // 单模型流程只在挂载时按 run.autoFrame 取景一次，尺寸变化后不跟随。
    if (run.autoFrame) frameBounds()
    clouds.configure(cloudConfig, sphere.center)
    lighting.invalidateShadow()
    shadows.configure(shadow, lighting.castsShadow, bounds, worldBounds)
    await nextFrame(deadline)
    draw()
    if (Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
      throw new Error('初始镜头未绘制模型三角面，请核对模型摆放和基线镜头。')
    }
    await ambience.configure(baseline.ambience, deadline)
    canvas.dataset.modelId = baseline.model.id
    recordBounds()
  }

  const core = {
    host, run, scene, renderer, canvas, camera, controls, placement, bounds, worldBounds, sphere,
    shadows, fog, sky, clouds, ambience,
    get signal() { return lifetime.signal },
    get lighting() { return lighting },
    get environment() { return environment },
    get cloudConfig() { return cloudConfig },
    get wind() { return wind },
    /** 是否仍在自动取景：尺寸变化时保持模型入镜，用户移动镜头或 setCamera 后关闭。 */
    get autoFrame() { return keepInFrame },

    // 参数默认值里看不到函数体内的声明，默认挂载策略在这里回退。
    async mount() { return (mountModel ?? loadModel)(lifetime.signal) },
    registerModel, setBounds, recordBounds, boundsInView,
    draw, finishDeferredDraw,
    setCamera(preset) {
      keepInFrame = false
      camera.position.fromArray(preset.position)
      controls.target.fromArray(preset.target)
      controls.update()
      draw()
    },
    frameBounds,
    async focus() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      keepInFrame = autoFrame
      frameBounds()
      await nextFrame(signal)
      draw()
      await finishDeferredDraw(signal)
      // 校验真实视口的投影及目标，防止用户移动镜头后收到上一帧的落位回执。
      // 渐进挂载可能在等待绘制期间扩大取景范围，核对本帧的目标。
      const { center, radius } = sphere
      if (!boundsInView(bounds)) {
        throw new Error('聚焦后模型仍超出视口，请重新验证。')
      }
      if (controls.target.distanceTo(center) > Math.max(1e-6, radius * 1e-5)
          || Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
        throw new Error('镜头落位时未能核实目标模型，请重新验证。')
      }
      return '「' + baseline.model.name + '」已在目标视口完整入镜。'
    },
    updateClipping,
    async setEnvironment(environment) {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)])
      await nextFrame(signal)
      await ambience.configure(environment?.ambience, signal)
      installEnvironment(environment)
      for (const extension of extensions) extension.onEnvironmentChanged?.(environment, core)
      clouds.configure(cloudConfig, sphere.center)
      shadows.configure(shadow, lighting.castsShadow, bounds, worldBounds)
      draw()
      await finishDeferredDraw(signal)
      if (Number(canvas.dataset.triangles) <= 0 || renderer.getContext().isContextLost()) {
        throw new Error('环境切换后视口未绘制模型。')
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      for (const extension of extensions) extension.dispose?.()
      observer.disconnect()
      canvas.removeEventListener('webglcontextlost', contextLost)
      controls.removeEventListener('change', onCameraChange)
      controls.removeEventListener('start', startOrbit)
      controls.removeEventListener('end', endOrbit)
      controls.dispose()
      disposeModel(placement)
      shadows.dispose()
      fog.configure()
      fog.dispose?.()
      sky.dispose()
      ambience.dispose()
      clouds.dispose()
      vignette?.remove()
      lighting.dispose()
      disposeRendererDecoders(renderer)
      output.dispose?.()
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

  // 扩展在首帧之前就位，首帧即经过它们的钩子。
  for (const extension of extensions) extension.onInit?.(core)
  for (const extension of extensions) extension.onEnvironmentChanged?.(environment, core)
  canvas.addEventListener('webglcontextlost', contextLost)
  canvas.addEventListener('webglcontextrestored', contextRestored, { signal: lifetime.signal })
  controls.addEventListener('start', startOrbit)
  controls.addEventListener('end', endOrbit)
  controls.addEventListener('change', onCameraChange)
  observer.observe(host)
  resize()
  return core
}
