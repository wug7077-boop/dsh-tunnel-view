import {
  BackSide, DepthFormat, DepthTexture, DoubleSide, FrontSide, GreaterEqualCompare,
  Layers, LessEqualCompare, LinearFilter, MeshDepthMaterial, NearestFilter, RedFormat,
  UnsignedByteType, UnsignedIntType, Vector4, WebGLRenderTarget,
} from 'three'
import { ATLAS_SLOTS } from './cascade-math.js'

/** 专用阴影深度渲染层（避免通过 Object3D.visible 误隐藏符合条件的子孙节点）。 */
const SHADOW_PASS_LAYER = 31
const shadowPassLayers = new Layers()
shadowPassLayers.set(SHADOW_PASS_LAYER)
const NO_HOOK_BUCKET = Object.freeze({})

function hasAtlasSupport(renderer) {
  return Boolean(
    renderer
    && typeof renderer.setRenderTarget === 'function'
    && typeof renderer.getRenderTarget === 'function'
    && typeof renderer.clearDepth === 'function'
    && renderer.capabilities?.isWebGL2 !== false
    && !renderer.getContext?.()?.isContextLost?.(),
  )
}

function resolveDepthSide(material) {
  if (!material) return FrontSide
  const side = material.shadowSide !== null && material.shadowSide !== undefined
    ? material.shadowSide
    : material.side
  if (side === DoubleSide) return DoubleSide
  if (side === BackSide) return BackSide
  return FrontSide
}

function captureDeviceState(renderer) {
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null
  const canQueryGl = Boolean(gl && typeof gl.getParameter === 'function' && !gl.isContextLost?.())
  const prevGlViewport = canQueryGl ? gl.getParameter(gl.VIEWPORT) : null
  const prevGlScissor = canQueryGl ? gl.getParameter(gl.SCISSOR_BOX) : null
  const prevGlScissorTest = canQueryGl ? Boolean(gl.getParameter(gl.SCISSOR_TEST)) : null
  const prevDepthMask = canQueryGl ? Boolean(gl.getParameter(gl.DEPTH_WRITEMASK)) : true
  return {
    prevTarget: renderer.getRenderTarget(),
    prevCubeFace: typeof renderer.getActiveCubeFace === 'function' ? renderer.getActiveCubeFace() : 0,
    prevMipLevel: typeof renderer.getActiveMipmapLevel === 'function' ? renderer.getActiveMipmapLevel() : 0,
    prevAutoClear: renderer.autoClear,
    prevShadowEnabled: renderer.shadowMap ? renderer.shadowMap.enabled : false,
    prevDepthMask,
    prevGlViewport: prevGlViewport ? new Vector4(prevGlViewport[0], prevGlViewport[1], prevGlViewport[2], prevGlViewport[3]) : null,
    prevGlScissor: prevGlScissor ? new Vector4(prevGlScissor[0], prevGlScissor[1], prevGlScissor[2], prevGlScissor[3]) : null,
    prevGlScissorTest,
  }
}

function restoreDeviceState(renderer, saved) {
  renderer.setRenderTarget(saved.prevTarget, saved.prevCubeFace, saved.prevMipLevel)
  renderer.autoClear = saved.prevAutoClear
  if (renderer.shadowMap) renderer.shadowMap.enabled = saved.prevShadowEnabled
  if (saved.prevGlViewport && renderer.state?.viewport) renderer.state.viewport(saved.prevGlViewport)
  if (saved.prevGlScissor && renderer.state?.scissor) renderer.state.scissor(saved.prevGlScissor)
  if (saved.prevGlScissorTest !== null && renderer.state?.setScissorTest) renderer.state.setScissorTest(saved.prevGlScissorTest)
  renderer.state?.buffers?.depth?.setMask?.(saved.prevDepthMask)
}

/**
 * 2×2 硬件 PCF 深度阴影图集管理器（默认 4096×4096，每象限 2048×2048）：
 * - 直接写入 `target.viewport / target.scissor / target.scissorTest` 物理 texel，完全免疫 DPR 缩放干扰；
 * - 维护已初始化的 1×1 compare-enabled 兜底深度纹理，避免关闭阴影/接收时因绑定 null 触发 GL_INVALID_OPERATION；
 * - 通过专用渲染层（Layer 31）+ `traverseVisible` 精确筛选投射者，绝不修改 `Object3D.visible` 误伤子孙节点；
 * - 完整保留多材质组的 `visible`、`shadowSide/side`、`alphaTest/alphaToCoverage`、`opacity`、原生 `customDepthMaterial`
 *   以及通用 `mesh.userData.shadowDepthHook` 协议。
 */
export function createShadowAtlas(renderer, { preferredAtlasSize = 4096 } = {}) {
  let target = null
  let depthTexture = null
  let fallbackTarget = null
  let fallbackTexture = null
  let atlasSize = 0
  let tileSize = 0
  let reversed = false
  let ready = false

  // 按 hook 对象引用身份建两级缓存（避免同 key 更换闭包时残留旧深度材质），并用 Set 托管统一释放。
  const depthMaterialBuckets = new WeakMap()
  const ownedDepthMaterials = new Set()
  const hookRevisionIds = new WeakMap()
  const clipSourceIds = new WeakMap()
  let nextHookId = 1
  let nextClipSourceId = 1
  const slotRenders = [0, 0, 0, 0]

  function resolveAtlasSize() {
    const maxTex = renderer?.capabilities?.maxTextureSize
    const limit = Number.isFinite(maxTex) && maxTex > 0 ? maxTex : preferredAtlasSize
    if (limit >= 4096 && preferredAtlasSize >= 4096) return 4096
    if (limit >= 2048) return 2048
    return 1024
  }

  function hookIdOf(hook) {
    if (!hook) return 0
    let id = hookRevisionIds.get(hook)
    if (!id) {
      id = nextHookId++
      hookRevisionIds.set(hook, id)
    }
    return id
  }

  function clipSourceIdOf(source) {
    let id = clipSourceIds.get(source)
    if (!id) {
      id = nextClipSourceId++
      clipSourceIds.set(source, id)
    }
    return id
  }

  function createDepthMaterial({
    hook = null,
    side = FrontSide,
    visible = true,
    alphaTest = 0,
    opacity = 1,
    map = null,
    alphaMap = null,
    displacementMap = null,
    displacementScale = 1,
    displacementBias = 0,
    clipShadows = false,
    clippingPlanes = null,
    clipIntersection = false,
    wireframe = false,
  }) {
    const material = new MeshDepthMaterial({
      side,
      visible,
      wireframe: Boolean(wireframe),
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      opacity: Number.isFinite(opacity) ? opacity : 1,
      alphaTest: alphaTest > 0 ? alphaTest : 0,
      map: alphaTest > 0 ? map : null,
      alphaMap: alphaTest > 0 ? alphaMap : null,
      displacementMap: displacementMap && displacementScale !== 0 ? displacementMap : null,
      displacementScale,
      displacementBias,
    })
    material.allowOverride = false
    material.clipShadows = Boolean(clipShadows)
    material.clippingPlanes = clipShadows && Array.isArray(clippingPlanes) ? clippingPlanes : null
    material.clipIntersection = Boolean(clipIntersection)
    if (hook?.apply) {
      const hookKey = String(hook.key ?? 'custom-depth-hook')
      const hookId = hookIdOf(hook)
      material.customProgramCacheKey = () => `formal-shadow-depth:${hookKey}#${hookId}`
      material.onBeforeCompile = shader => hook.apply(shader)
      material.needsUpdate = true
    }
    ownedDepthMaterials.add(material)
    return material
  }

  function getHiddenDepthMaterial() {
    const bucketKey = NO_HOOK_BUCKET
    let mapBySpec = depthMaterialBuckets.get(bucketKey)
    if (!mapBySpec) {
      mapBySpec = new Map()
      depthMaterialBuckets.set(bucketKey, mapBySpec)
    }
    let hiddenMat = mapBySpec.get('__hidden__')
    if (!hiddenMat) {
      hiddenMat = createDepthMaterial({ visible: false })
      mapBySpec.set('__hidden__', hiddenMat)
    }
    return hiddenMat
  }

  function deriveSingleDepthMaterial(source, hook) {
    if (!source || source.visible === false) return getHiddenDepthMaterial()

    const side = resolveDepthSide(source)
    const alphaTest = source.alphaToCoverage === true ? 0.5 : (source.alphaTest > 0 ? source.alphaTest : 0)
    const opacity = alphaTest > 0 && Number.isFinite(source.opacity) ? source.opacity : 1
    const map = alphaTest > 0 ? (source.map ?? null) : null
    const alphaMap = alphaTest > 0 ? (source.alphaMap ?? null) : null
    const displacementMap = source.displacementMap && source.displacementScale !== 0 ? source.displacementMap : null
    const displacementScale = displacementMap ? source.displacementScale : 1
    const displacementBias = displacementMap ? (source.displacementBias ?? 0) : 0
    const clipShadows = Boolean(source.clipShadows && Array.isArray(source.clippingPlanes) && source.clippingPlanes.length)
    const wireframe = Boolean(source.wireframe)
    // 启用局部裁剪时按源材质实例身份分桶，避免平面数相同但平面方程不同的材质互相覆盖 clippingPlanes。
    const clipKey = clipShadows
      ? `${clipSourceIdOf(source)}:${source.clippingPlanes.length}:${source.clipIntersection ? 1 : 0}`
      : '0'

    const bucketKey = hook ?? NO_HOOK_BUCKET
    let mapBySpec = depthMaterialBuckets.get(bucketKey)
    if (!mapBySpec) {
      mapBySpec = new Map()
      depthMaterialBuckets.set(bucketKey, mapBySpec)
    }
    const specKey = [
      side,
      alphaTest,
      opacity,
      map?.uuid ?? '',
      alphaMap?.uuid ?? '',
      displacementMap?.uuid ?? '',
      displacementScale,
      displacementBias,
      clipKey,
      wireframe ? 1 : 0,
    ].join('|')

    let cached = mapBySpec.get(specKey)
    if (!cached) {
      cached = createDepthMaterial({
        hook,
        side,
        visible: true,
        alphaTest,
        opacity,
        map,
        alphaMap,
        displacementMap,
        displacementScale,
        displacementBias,
        clipShadows,
        clippingPlanes: source.clippingPlanes,
        clipIntersection: source.clipIntersection,
        wireframe,
      })
      mapBySpec.set(specKey, cached)
    } else if (clipShadows) {
      cached.clippingPlanes = source.clippingPlanes
    }
    return cached
  }

  function resolveCasterDepthMaterial(mesh) {
    const hook = mesh.userData?.shadowDepthHook ?? null
    // 若网格挂了原生 customDepthMaterial 且没有通用 shadowDepthHook 覆写，优先复用原生深度材质，同时严格保留多材质组可见性。
    if (!hook && mesh.customDepthMaterial) {
      if (Array.isArray(mesh.material)) {
        let hasVisibleSlot = false
        const slots = mesh.material.map(slotMat => {
          if (!slotMat || slotMat.visible === false) return getHiddenDepthMaterial()
          hasVisibleSlot = true
          return mesh.customDepthMaterial
        })
        return {
          material: slots,
          nativeCustomMaterial: hasVisibleSlot ? mesh.customDepthMaterial : null,
        }
      }
      if (!mesh.material || mesh.material.visible === false) {
        return { material: getHiddenDepthMaterial(), nativeCustomMaterial: null }
      }
      return { material: mesh.customDepthMaterial, nativeCustomMaterial: mesh.customDepthMaterial }
    }
    if (Array.isArray(mesh.material)) {
      return {
        material: mesh.material.map(slotMat => deriveSingleDepthMaterial(slotMat, hook)),
        nativeCustomMaterial: null,
      }
    }
    return {
      material: deriveSingleDepthMaterial(mesh.material, hook),
      nativeCustomMaterial: null,
    }
  }

  function releaseFallback() {
    if (fallbackTexture) {
      fallbackTexture.dispose()
      fallbackTexture = null
    }
    if (fallbackTarget) {
      fallbackTarget.dispose()
      fallbackTarget = null
    }
  }

  function releaseTarget() {
    if (depthTexture) {
      depthTexture.dispose()
      depthTexture = null
    }
    if (target) {
      target.dispose()
      target = null
    }
    atlasSize = 0
    tileSize = 0
    ready = false
  }

  /**
   * 分配并初始化 1×1 compare-enabled 兜底深度纹理，确保即使关闭阴影或关闭接收，
   * PBR 着色器中的 `sampler2DShadow` 始终绑定合法的 compare 纹理，零 `GL_INVALID_OPERATION`。
   */
  function ensureFallbackTexture() {
    if (!hasAtlasSupport(renderer)) return null
    const isReversed = Boolean(renderer.capabilities?.reversedDepthBuffer)
    if (fallbackTarget && fallbackTexture && reversed === isReversed) return fallbackTexture
    releaseFallback()
    reversed = isReversed
    fallbackTexture = new DepthTexture(1, 1, UnsignedIntType)
    fallbackTexture.name = 'FormalShadowFallbackDepth'
    fallbackTexture.format = DepthFormat
    fallbackTexture.minFilter = LinearFilter
    fallbackTexture.magFilter = LinearFilter
    fallbackTexture.generateMipmaps = false
    fallbackTexture.compareFunction = isReversed ? GreaterEqualCompare : LessEqualCompare
    fallbackTarget = new WebGLRenderTarget(1, 1, {
      format: RedFormat,
      type: UnsignedByteType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: fallbackTexture,
    })
    fallbackTarget.texture.name = 'FormalShadowFallbackColorStub'
    fallbackTarget.viewport.set(0, 0, 1, 1)
    fallbackTarget.scissor.set(0, 0, 1, 1)
    fallbackTarget.scissorTest = false

    const saved = captureDeviceState(renderer)
    try {
      renderer.autoClear = false
      renderer.setRenderTarget(fallbackTarget)
      renderer.state?.buffers?.depth?.setMask?.(true)
      renderer.clearDepth()
    } finally {
      restoreDeviceState(renderer, saved)
    }
    return fallbackTexture
  }

  function ensureTarget() {
    if (!hasAtlasSupport(renderer)) return false
    const desiredSize = resolveAtlasSize()
    const isReversed = Boolean(renderer.capabilities?.reversedDepthBuffer)
    if (target && atlasSize === desiredSize && reversed === isReversed) return true
    releaseTarget()
    ensureFallbackTexture()
    atlasSize = desiredSize
    tileSize = desiredSize / 2
    reversed = isReversed
    depthTexture = new DepthTexture(atlasSize, atlasSize, UnsignedIntType)
    depthTexture.name = 'FormalShadowAtlasDepth'
    depthTexture.format = DepthFormat
    depthTexture.minFilter = LinearFilter
    depthTexture.magFilter = LinearFilter
    depthTexture.generateMipmaps = false
    depthTexture.compareFunction = reversed ? GreaterEqualCompare : LessEqualCompare
    target = new WebGLRenderTarget(atlasSize, atlasSize, {
      format: RedFormat,
      type: UnsignedByteType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture,
    })
    target.texture.name = 'FormalShadowAtlasColorStub'
    // 首次创建即清整张深度图，确保未渲染象限处于已初始化的干净远深度状态。
    target.viewport.set(0, 0, atlasSize, atlasSize)
    target.scissor.set(0, 0, atlasSize, atlasSize)
    target.scissorTest = false
    const saved = captureDeviceState(renderer)
    try {
      renderer.autoClear = false
      renderer.setRenderTarget(target)
      renderer.state?.buffers?.depth?.setMask?.(true)
      renderer.clearDepth()
      ready = true
    } finally {
      restoreDeviceState(renderer, saved)
    }
    return true
  }

  /**
   * 仅渲染指定象限（0..3）的阴影深度，不影响其它象限已缓存的深度像素。
   * - 使用 `target.viewport / target.scissor / target.scissorTest` 直接下发物理 texel，不受 DPR 影响；
   * - 使用 Layer 31 + `traverseVisible` 筛选投射者，绝不修改任何 `Object3D.visible`；
   * - 所有场景与渲染器变更均受 `try / finally` 完整保护与恢复。
   */
  function renderSlot(slotIndex, scene, shadowCamera, shouldCast, mainCamera = null) {
    if (!ensureTarget()) return false
    const slot = ATLAS_SLOTS[slotIndex]
    if (!slot) return false
    const px = slot.col * tileSize
    const py = slot.row * tileSize

    const prevCameraLayerMask = shadowCamera.layers.mask
    const layerRestores = []
    const materialRestores = []
    const callbackRestores = []
    const customMaterialRestores = new Map()
    const saved = captureDeviceState(renderer)
    const prevBackground = scene.background
    const prevFog = scene.fog
    const prevOverride = scene.overrideMaterial

    try {
      shadowCamera.layers.set(SHADOW_PASS_LAYER)
      scene.traverseVisible(node => {
        const eligible = Boolean(node.isMesh && node.castShadow && (!shouldCast || shouldCast(node)))
        if (!eligible) {
          // 若非投射对象本身已位于 Layer 31，临时清掉该位并在 finally 完整恢复，防止无关物体渗入深度通道。
          if (node.layers.test(shadowPassLayers)) {
            layerRestores.push([node, node.layers.mask])
            node.layers.disable(SHADOW_PASS_LAYER)
          }
          return
        }
        const { material: depthMat, nativeCustomMaterial } = resolveCasterDepthMaterial(node)
        layerRestores.push([node, node.layers.mask])
        node.layers.enable(SHADOW_PASS_LAYER)
        materialRestores.push([node, node.material])
        node.material = depthMat
        if (nativeCustomMaterial && !customMaterialRestores.has(nativeCustomMaterial)) {
          customMaterialRestores.set(nativeCustomMaterial, {
            colorWrite: nativeCustomMaterial.colorWrite,
            allowOverride: nativeCustomMaterial.allowOverride,
          })
          nativeCustomMaterial.colorWrite = false
          nativeCustomMaterial.allowOverride = false
        }
        // 在实际绘制阶段按 Three 原生 WebGLShadowMap 契约桥接 onBeforeShadow / onAfterShadow，同时避免非阴影 onBeforeRender 误触发。
        const hasOwnBefore = Object.prototype.hasOwnProperty.call(node, 'onBeforeRender')
        const prevBeforeRender = node.onBeforeRender
        const hasOwnAfter = Object.prototype.hasOwnProperty.call(node, 'onAfterRender')
        const prevAfterRender = node.onAfterRender
        callbackRestores.push([node, hasOwnBefore, prevBeforeRender, hasOwnAfter, prevAfterRender])
        node.onBeforeRender = function (activeRenderer, _activeScene, activeCamera, geometry, material, group) {
          const currentWrapper = this.onBeforeRender
          this.onBeforeRender = prevBeforeRender
          try {
            this.onBeforeShadow(
              activeRenderer,
              this,
              mainCamera ?? activeCamera,
              activeCamera,
              geometry,
              material,
              group,
            )
          } finally {
            this.onBeforeRender = currentWrapper
          }
        }
        node.onAfterRender = function (activeRenderer, _activeScene, activeCamera, geometry, material, group) {
          const currentWrapper = this.onAfterRender
          this.onAfterRender = prevAfterRender
          try {
            this.onAfterShadow(
              activeRenderer,
              this,
              mainCamera ?? activeCamera,
              activeCamera,
              geometry,
              material,
              group,
            )
          } finally {
            this.onAfterRender = currentWrapper
          }
        }
      })

      scene.overrideMaterial = null
      scene.background = null
      scene.fog = null
      renderer.autoClear = false
      if (renderer.shadowMap) renderer.shadowMap.enabled = false

      target.viewport.set(px, py, tileSize, tileSize)
      target.scissor.set(px, py, tileSize, tileSize)
      target.scissorTest = true
      renderer.setRenderTarget(target)
      renderer.state?.buffers?.depth?.setMask?.(true)
      renderer.clearDepth()
      renderer.render(scene, shadowCamera)
      slotRenders[slotIndex]++
      return true
    } finally {
      shadowCamera.layers.mask = prevCameraLayerMask
      for (const [mat, savedFlags] of customMaterialRestores) {
        mat.colorWrite = savedFlags.colorWrite
        mat.allowOverride = savedFlags.allowOverride
      }
      for (const [node, hasOwnBefore, prevBeforeRender, hasOwnAfter, prevAfterRender] of callbackRestores) {
        if (hasOwnBefore) node.onBeforeRender = prevBeforeRender
        else delete node.onBeforeRender
        if (hasOwnAfter) node.onAfterRender = prevAfterRender
        else delete node.onAfterRender
      }
      for (const [node, material] of materialRestores) node.material = material
      for (const [node, prevMask] of layerRestores) node.layers.mask = prevMask
      scene.overrideMaterial = prevOverride
      scene.background = prevBackground
      scene.fog = prevFog
      restoreDeviceState(renderer, saved)
    }
  }

  return {
    get texture() { return depthTexture },
    get fallbackTexture() { return ensureFallbackTexture() },
    get ready() { return Boolean(ready && depthTexture) },
    get atlasSize() { return atlasSize || resolveAtlasSize() },
    get tileSize() { return tileSize || resolveAtlasSize() / 2 },
    get reversedDepth() { return Boolean(renderer?.capabilities?.reversedDepthBuffer) },
    get supported() { return hasAtlasSupport(renderer) },
    ensureFallbackTexture,
    ensureTarget,
    renderSlot,
    stats() { return { atlasSize: this.atlasSize, tileSize: this.tileSize, slotRenders: [...slotRenders] } },
    onContextLost() {
      releaseTarget()
      releaseFallback()
    },
    dispose() {
      releaseTarget()
      releaseFallback()
      for (const material of ownedDepthMaterials) material.dispose()
      ownedDepthMaterials.clear()
    },
  }
}
