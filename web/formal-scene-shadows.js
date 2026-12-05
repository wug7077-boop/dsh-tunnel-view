import { Box3, Matrix4, Sphere, Vector3 } from 'three'
import {
  CASCADE_DEFAULTS,
  computeCascadeBias,
  computeCascadeSliceRange,
  computeFarCacheKey,
  computeFrustumSliceBoundingSphere,
  createShadowCamera,
  fitBoundsCamera,
  fitCascadeCamera,
  resolveShadowStrategy,
} from './shadows/cascade-math.js'
import { createShadowAtlas } from './shadows/shadow-atlas.js'
import {
  createFormalShadowShaderPatcher,
  createFormalShadowUniforms,
  supportsFormalShadowMaterial,
} from './shadows/shadow-shader.js'

const _sunDir = new Vector3()
const _scale = new Vector3()
const _instanceMatrix = new Matrix4()
const _sliceSphere = new Sphere()
const _activeWorldBounds = new Box3()
const _scratchMatrix = new Matrix4()

function maxScaleOf(matrix) {
  _scale.setFromMatrixScale(matrix)
  return Math.max(Math.abs(_scale.x), Math.abs(_scale.y), Math.abs(_scale.z), 1e-4)
}

function estimateMeshRadius(mesh) {
  if (mesh.isBatchedMesh) {
    if (!mesh.boundingSphere && typeof mesh.computeBoundingSphere === 'function') mesh.computeBoundingSphere()
    const batchRadius = mesh.boundingSphere?.radius ?? 0
    if (batchRadius > 0 && Number.isFinite(batchRadius)) return batchRadius * maxScaleOf(mesh.matrixWorld)
  }
  const geometry = mesh.geometry
  if (!geometry) return 0
  if (!geometry.boundingSphere) geometry.computeBoundingSphere()
  const baseRadius = geometry.boundingSphere?.radius ?? 0
  if (!(baseRadius > 0) || !Number.isFinite(baseRadius)) return 0
  if (mesh.isInstancedMesh && mesh.count > 0) {
    const step = Math.max(1, Math.floor(mesh.count / 32))
    let maxInstanceScale = 0
    for (let i = 0; i < mesh.count; i += step) {
      mesh.getMatrixAt(i, _instanceMatrix)
      const s = maxScaleOf(_instanceMatrix)
      if (s > maxInstanceScale) maxInstanceScale = s
    }
    return baseRadius * Math.max(maxInstanceScale, 1e-4) * maxScaleOf(mesh.matrixWorld)
  }
  return baseRadius * maxScaleOf(mesh.matrixWorld)
}

function sameBox(a, b, epsilon = 0.25) {
  if (a.isEmpty() && b.isEmpty()) return true
  if (a.isEmpty() !== b.isEmpty()) return false
  return Math.abs(a.min.x - b.min.x) <= epsilon
    && Math.abs(a.min.y - b.min.y) <= epsilon
    && Math.abs(a.min.z - b.min.z) <= epsilon
    && Math.abs(a.max.x - b.max.x) <= epsilon
    && Math.abs(a.max.y - b.max.y) <= epsilon
    && Math.abs(a.max.z - b.max.z) <= epsilon
}

function isEffectivelyVisible(node) {
  for (let current = node; current; current = current.parent) {
    if (!current.visible) return false
  }
  return true
}

function snapshotMaterials(material) {
  return Array.isArray(material) ? [...material] : [material]
}

function materialsChanged(prevList, nextMaterial) {
  if (Array.isArray(nextMaterial)) {
    if (prevList.length !== nextMaterial.length) return true
    for (let i = 0; i < nextMaterial.length; i++) {
      if (prevList[i] !== nextMaterial[i]) return true
    }
    return false
  }
  return prevList.length !== 1 || prevList[0] !== nextMaterial
}

function matrixChanged(prevElements, nextElements) {
  for (let i = 0; i < 16; i++) {
    if (Math.abs(prevElements[i] - nextElements[i]) > 1e-5) return true
  }
  return false
}

function morphHashOf(influences) {
  if (!influences?.length) return 0
  let hash = 0
  for (let i = 0; i < influences.length; i++) {
    hash += Math.round((influences[i] || 0) * 1000) * (i + 1)
  }
  return hash
}

function clippingPlanesSignature(planes) {
  if (!Array.isArray(planes) || !planes.length) return ''
  let out = ''
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i]
    if (!p?.normal) continue
    out += `${Math.round(p.normal.x * 1e4)},${Math.round(p.normal.y * 1e4)},${Math.round(p.normal.z * 1e4)},${Math.round(p.constant * 1e4)};`
  }
  return out
}

function singleMaterialDepthSignature(m) {
  if (!m) return 'none'
  const visible = m.visible !== false ? 1 : 0
  const side = m.shadowSide !== null && m.shadowSide !== undefined ? m.shadowSide : m.side
  const alphaTest = m.alphaToCoverage === true ? 0.5 : (m.alphaTest > 0 ? m.alphaTest : 0)
  const opacity = alphaTest > 0 && Number.isFinite(m.opacity) ? Math.round(m.opacity * 1e4) : 10000
  const mapSig = alphaTest > 0
    ? `${m.map?.uuid ?? ''}:${m.map?.version ?? 0}|${m.alphaMap?.uuid ?? ''}:${m.alphaMap?.version ?? 0}`
    : ''
  const dispSig = m.displacementMap && m.displacementScale !== 0
    ? `${m.displacementMap.uuid}:${m.displacementMap.version ?? 0}:${Math.round((m.displacementScale ?? 1) * 1e4)}:${Math.round((m.displacementBias ?? 0) * 1e4)}`
    : ''
  const clipSig = m.clipShadows && Array.isArray(m.clippingPlanes) && m.clippingPlanes.length
    ? `${m.clipIntersection ? 1 : 0}:${clippingPlanesSignature(m.clippingPlanes)}`
    : ''
  return `${m.uuid}|${visible}|${side}|${alphaTest}|${opacity}|${m.wireframe ? 1 : 0}|${mapSig}|${dispSig}|${clipSig}`
}

function materialDepthSignatureOf(material) {
  if (Array.isArray(material)) {
    let out = ''
    for (let i = 0; i < material.length; i++) {
      if (i > 0) out += '#'
      out += singleMaterialDepthSignature(material[i])
    }
    return out
  }
  return singleMaterialDepthSignature(material)
}

function geometrySignatureOf(geometry) {
  if (!geometry) return ''
  const posVer = geometry.attributes?.position?.version ?? 0
  const idxVer = geometry.index?.version ?? 0
  const dr = geometry.drawRange
  let groupsSig = ''
  if (Array.isArray(geometry.groups) && geometry.groups.length) {
    for (let i = 0; i < geometry.groups.length; i++) {
      const g = geometry.groups[i]
      groupsSig += `${g.start},${g.count},${g.materialIndex};`
    }
  }
  return `${geometry.uuid}|${posVer}|${idxVer}|${dr?.start ?? 0}:${dr?.count ?? 0}|${groupsSig}`
}

function batchedSignatureOf(node) {
  if (!node.isBatchedMesh) return ''
  let infoHash = 0
  const info = node._instanceInfo
  if (Array.isArray(info)) {
    for (let i = 0; i < info.length; i++) {
      const entry = info[i]
      if (!entry) continue
      const bits = (entry.active ? 1 : 0) | (entry.visible ? 2 : 0) | ((entry.geometryIndex & 0x3fff) << 2)
      infoHash = (Math.imul(infoHash, 31) + bits) | 0
    }
  }
  const geoInfo = node._geometryInfo
  if (Array.isArray(geoInfo)) {
    for (let i = 0; i < geoInfo.length; i++) {
      const g = geoInfo[i]
      if (!g) continue
      const gBits = (g.active ? 1 : 0) ^ ((g.start | 0) << 1) ^ ((g.count | 0) << 5)
      infoHash = (Math.imul(infoHash, 31) + gBits) | 0
    }
  }
  // 仅追踪源矩阵纹理与成员/显隐元数据，不纳入渲染器逐帧刷新的 _indirectTexture.version。
  return `${node.instanceCount ?? 0}|${node._matricesTexture?.version ?? 0}|${infoHash}`
}

function skeletonSignatureOf(node) {
  if (!node.isSkinnedMesh || !node.skeleton) return ''
  const bones = node.skeleton.bones
  const inverses = node.skeleton.boneInverses
  // 仅追踪骨骼世界矩阵、逆绑定矩阵与 bindMatrix，不纳入 Skeleton.update() 每帧递增的 boneTexture.version。
  let hash = 0
  if (Array.isArray(bones)) {
    for (let i = 0; i < bones.length; i++) {
      const bone = bones[i]
      if (!bone) continue
      if (!bone.parent && bone.matrixAutoUpdate) bone.updateMatrixWorld(false)
      const e = bone.matrixWorld?.elements
      if (e) {
        for (let k = 0; k < 16; k++) {
          hash = (Math.imul(hash, 31) + Math.round(e[k] * 1000)) | 0
        }
      }
      const inv = inverses?.[i]?.elements
      if (inv) {
        for (let k = 0; k < 16; k++) {
          hash = (Math.imul(hash, 31) + Math.round(inv[k] * 1000)) | 0
        }
      }
    }
  }
  const bm = node.bindMatrix?.elements
  if (bm) {
    for (let k = 0; k < 16; k++) {
      hash = (Math.imul(hash, 31) + Math.round(bm[k] * 1000)) | 0
    }
  }
  return `${bones?.length ?? 0}|${hash}`
}

function customDepthSignatureOf(node) {
  if (!node.customDepthMaterial) return ''
  return singleMaterialDepthSignature(node.customDepthMaterial)
}

function hasMeshDepthChanged(prevMeta, nextMeta) {
  if (!prevMeta) return true
  return prevMeta.visible !== nextMeta.visible
    || prevMeta.castShadow !== nextMeta.castShadow
    || prevMeta.instanceVersion !== nextMeta.instanceVersion
    || prevMeta.instanceCount !== nextMeta.instanceCount
    || prevMeta.morphHash !== nextMeta.morphHash
    || prevMeta.materialDepthSig !== nextMeta.materialDepthSig
    || prevMeta.customDepthSig !== nextMeta.customDepthSig
    || prevMeta.geometrySig !== nextMeta.geometrySig
    || prevMeta.batchedSig !== nextMeta.batchedSig
    || prevMeta.skeletonSig !== nextMeta.skeletonSig
    || prevMeta.lastHook !== nextMeta.lastHook
    || matrixChanged(prevMeta.matrixElements, nextMeta.matrixElements)
}

/**
 * 正式场景大面积阴影控制器（与 `createSceneShadows` 同构）：
 * - 场景仅保持 1 盏真实 `DirectionalLight`（禁用 Three 内置单图 shadowMap，杜绝植被过曝与重复渲染）；
 * - 组合 `cascade-math` + `shadow-atlas`（4096×4096 2×2 硬件 PCF + 1×1 compare 兜底纹理）+ `shadow-shader`；
 * - 动态投射者修订与静态 Far 修订彻底分离：近景设备动画、实例移动、显隐切换即时更新 CSM 且不惊动静态 Far；
 * - 自动感知外部扩展热替换材质（设备联动、植被地表着色器）与 `shadowDepthHook` 变更并补齐阴影接收/投射。
 */
export function createFormalSceneShadows(renderer, scene, options = {}) {
  const atlas = createShadowAtlas(renderer, { preferredAtlasSize: options.preferredAtlasSize ?? 4096 })
  const uniforms = createFormalShadowUniforms()
  const patcher = createFormalShadowShaderPatcher(renderer, uniforms)
  const slotCameras = [createShadowCamera(), createShadowCamera(), createShadowCamera(), createShadowCamera()]

  const meshes = new Set()
  const meshMeta = new WeakMap()
  const focusBounds = new Box3()
  const worldBounds = new Box3()
  const expandedBounds = new Box3()
  const depthBoundsHooks = new Set()
  const slotKeys = ['', '', '', '']
  const farSunDir = new Vector3()

  let shadowConfig = null
  let enabled = false
  let receives = false
  let dynamicCasterVersion = 1
  let farCasterVersion = 1
  let farSnapshotVersion = 0
  let externalCasterSignature = ''
  let farReady = false
  let strategy = resolveShadowStrategy(null, null, options)

  function clearDynamicSlotKeys() {
    slotKeys[0] = slotKeys[1] = slotKeys[2] = ''
  }

  function clearAllSlotKeys() {
    slotKeys[0] = slotKeys[1] = slotKeys[2] = slotKeys[3] = ''
    farReady = false
    farSnapshotVersion++
  }

  function rebuildDepthBoundsHooks() {
    depthBoundsHooks.clear()
    for (const mesh of meshes) {
      const expand = mesh.userData?.shadowDepthHook?.expandBounds
      if (typeof expand === 'function') depthBoundsHooks.add(expand)
    }
  }

  function effectiveBounds() {
    const base = !worldBounds.isEmpty() ? worldBounds : focusBounds
    if (base.isEmpty() || !depthBoundsHooks.size) return base
    expandedBounds.copy(base)
    for (const expand of depthBoundsHooks) expand(expandedBounds)
    return expandedBounds
  }

  function refreshStrategy() {
    const next = resolveShadowStrategy(effectiveBounds(), shadowConfig, options)
    const changed = next.mode !== strategy.mode
      || next.cascadeCount !== strategy.cascadeCount
      || next.farEnabled !== strategy.farEnabled
      || Math.abs(next.csmFar - strategy.csmFar) > 1
    strategy = next
    if (changed) clearAllSlotKeys()
    const splits = strategy.splits
    uniforms.uFormalShadowSplits.value.set(
      splits[0] ?? strategy.csmFar,
      splits[1] ?? strategy.csmFar,
      splits[2] ?? strategy.csmFar,
      0,
    )
  }

  function syncUniformFlags() {
    const atlasReady = Boolean(atlas.supported && atlas.ready && atlas.texture)
    const active = Boolean(enabled && receives && atlasReady)
    const strength = active ? (shadowConfig?.modelShadowStrength ?? 1) : 0
    // 关闭阴影、关闭接收或图集未就绪时，始终绑定已初始化的 1×1 compare 兜底纹理，杜绝 GL_INVALID_OPERATION。
    const samplerTexture = active ? atlas.texture : atlas.fallbackTexture
    uniforms.uFormalShadowAtlas.value = samplerTexture
    uniforms.uFormalShadowMeta.value.set(
      active && strength > 0 && Boolean(samplerTexture) ? 1 : 0,
      strength,
      strategy.cascadeCount,
      active && strategy.farEnabled && farReady ? 1 : 0,
    )
    const radiusSetting = Number.isFinite(shadowConfig?.radius) ? shadowConfig.radius : 1
    const radiusTexels = Math.min(Math.max(radiusSetting * 1.4, 0.75), 3.5)
    uniforms.uFormalShadowFilter.value.set(
      atlas.tileSize,
      radiusTexels,
      CASCADE_DEFAULTS.blendFraction,
      0.06,
    )
  }

  function setSlotBias(slotIndex, bias, normalBias) {
    const comp = ['x', 'y', 'z', 'w'][slotIndex]
    uniforms.uFormalShadowBias.value[comp] = bias
    uniforms.uFormalShadowNormalBias.value[comp] = normalBias
  }

  function qualifiesForFar(meta) {
    const farMinRadius = CASCADE_DEFAULTS.casterMinRadii[3] ?? 4.0
    return Boolean(meta && (meta.isTerrain || meta.radius >= farMinRadius))
  }

  function casterFilterForSlot(slotIndex) {
    const minRadius = CASCADE_DEFAULTS.casterMinRadii[slotIndex] ?? 0
    if (minRadius <= 0) return null
    return mesh => {
      const meta = meshMeta.get(mesh)
      if (!meta) return slotIndex <= 1
      return meta.isTerrain || meta.radius >= minRadius
    }
  }

  function captureMeshMeta(node) {
    return {
      radius: estimateMeshRadius(node),
      isTerrain: Boolean(node.userData?.formalTerrain),
      visible: isEffectivelyVisible(node),
      castShadow: Boolean(node.castShadow),
      matrixElements: Float64Array.from(node.matrixWorld.elements),
      instanceVersion: node.isInstancedMesh ? (node.instanceMatrix?.version ?? 0) : -1,
      instanceCount: node.isInstancedMesh ? node.count : -1,
      morphHash: morphHashOf(node.morphTargetInfluences),
      materials: snapshotMaterials(node.material),
      materialDepthSig: materialDepthSignatureOf(node.material),
      customDepthSig: customDepthSignatureOf(node),
      geometrySig: geometrySignatureOf(node.geometry),
      batchedSig: batchedSignatureOf(node),
      skeletonSig: skeletonSignatureOf(node),
      lastHook: node.userData?.shadowDepthHook ?? null,
    }
  }

  function patchMeshMaterials(node) {
    let patchedAny = false
    for (const material of [].concat(node.material)) {
      if (supportsFormalShadowMaterial(material) && patcher.patchMaterial(material)) patchedAny = true
    }
    return patchedAny
  }

  /**
   * 每帧绘制前轻巡检已注册模型与外部投射/接收者变化：
   * - 检测矩阵、InstancedMesh、BatchedMesh、SkinnedMesh 骨骼、形态目标、几何体与原地材质深度属性变动；
   * - 检测热替换材质（含地表协调、设备联动）与外部场景 `receiveShadow` 网格（如植被 Lambert 材质），统一接入同一套阴影图集；
   * - 精准分离动态 CSM 修订与静态 Far 修订，普通近景动画不触发静态 Far 重烘。
   */
  function syncSceneMutations() {
    if (!scene) return
    scene.updateMatrixWorld(false)
    let dynamicChanged = false
    let farChanged = false
    let hooksChanged = false

    for (const node of meshes) {
      const meta = meshMeta.get(node)
      if (!meta) continue

      const wasFar = qualifiesForFar(meta)
      let meshDynamicChanged = false
      let meshHookChanged = false

      if (materialsChanged(meta.materials, node.material)) {
        patchMeshMaterials(node)
        meta.materials = snapshotMaterials(node.material)
        meta.materialDepthSig = materialDepthSignatureOf(node.material)
        meshDynamicChanged = true
      } else {
        const nextMatSig = materialDepthSignatureOf(node.material)
        if (nextMatSig !== meta.materialDepthSig) {
          meta.materialDepthSig = nextMatSig
          meshDynamicChanged = true
        }
      }

      const nextHook = node.userData?.shadowDepthHook ?? null
      if (nextHook !== meta.lastHook) {
        meta.lastHook = nextHook
        meshHookChanged = true
        hooksChanged = true
        meshDynamicChanged = true
      }

      const nextVisible = isEffectivelyVisible(node)
      const nextCast = Boolean(node.castShadow)
      const nextInstanceVer = node.isInstancedMesh ? (node.instanceMatrix?.version ?? 0) : -1
      const nextInstanceCount = node.isInstancedMesh ? node.count : -1
      const nextMorphHash = morphHashOf(node.morphTargetInfluences)
      const nextCustomDepthSig = customDepthSignatureOf(node)
      const nextGeometrySig = geometrySignatureOf(node.geometry)
      const nextBatchedSig = batchedSignatureOf(node)
      const nextSkeletonSig = skeletonSignatureOf(node)

      if (
        nextVisible !== meta.visible
        || nextCast !== meta.castShadow
        || nextInstanceVer !== meta.instanceVersion
        || nextInstanceCount !== meta.instanceCount
        || nextMorphHash !== meta.morphHash
        || nextCustomDepthSig !== meta.customDepthSig
        || nextGeometrySig !== meta.geometrySig
        || nextBatchedSig !== meta.batchedSig
        || nextSkeletonSig !== meta.skeletonSig
        || matrixChanged(meta.matrixElements, node.matrixWorld.elements)
      ) {
        meta.visible = nextVisible
        meta.castShadow = nextCast
        meta.instanceVersion = nextInstanceVer
        meta.instanceCount = nextInstanceCount
        meta.morphHash = nextMorphHash
        meta.customDepthSig = nextCustomDepthSig
        meta.geometrySig = nextGeometrySig
        meta.batchedSig = nextBatchedSig
        meta.skeletonSig = nextSkeletonSig
        meta.matrixElements.set(node.matrixWorld.elements)
        meta.radius = estimateMeshRadius(node)
        meshDynamicChanged = true
      }

      if (meshDynamicChanged) {
        dynamicChanged = true
        if (meshHookChanged || wasFar || qualifiesForFar(meta)) farChanged = true
      }
    }

    // 巡检未登记在 meshes 中的外部网格：
    // 1) receiveShadow=true 的受光内置材质（如植被/外部 Lambert 网格）自动接入同一图集；
    // 2) castShadow=true 的外部投射者变化触发动态 CSM 修订。
    const externalParts = []
    scene.traverseVisible(node => {
      if (!node.isMesh || meshes.has(node)) return
      if (node.receiveShadow) patchMeshMaterials(node)
      if (!node.castShadow) return
      const e = node.matrixWorld.elements
      const iv = node.isInstancedMesh ? `${node.count}:${node.instanceMatrix?.version ?? 0}` : ''
      const bv = node.isBatchedMesh ? batchedSignatureOf(node) : ''
      const sv = node.isSkinnedMesh ? skeletonSignatureOf(node) : ''
      externalParts.push(
        `${node.id}:${Math.round(e[12] * 10)},${Math.round(e[13] * 10)},${Math.round(e[14] * 10)}:${iv}:${bv}:${sv}:${materialDepthSignatureOf(node.material)}:${customDepthSignatureOf(node)}:${geometrySignatureOf(node.geometry)}`,
      )
    })
    const nextExternalSig = externalParts.join(';')
    if (nextExternalSig !== externalCasterSignature) {
      externalCasterSignature = nextExternalSig
      dynamicChanged = true
    }

    if (hooksChanged) {
      rebuildDepthBoundsHooks()
      refreshStrategy()
    }
    if (dynamicChanged) dynamicCasterVersion++
    if (farChanged) farCasterVersion++
  }

  function registerModel(root) {
    if (!root) return
    root.updateMatrixWorld?.(false)
    let added = false
    let dynamicAffected = false
    let materialUpdated = false
    let farAffected = false
    let hookAdded = false
    root.traverse(node => {
      if (!node.isMesh) return
      const isNew = !meshes.has(node)
      if (isNew) {
        meshes.add(node)
        added = true
        node.castShadow = enabled
        node.receiveShadow = receives
      }
      const prevMeta = meshMeta.get(node)
      const nextMeta = captureMeshMeta(node)
      const depthChanged = isNew || hasMeshDepthChanged(prevMeta, nextMeta)
      meshMeta.set(node, nextMeta)
      if (nextMeta.lastHook !== prevMeta?.lastHook) hookAdded = true
      if (depthChanged) {
        dynamicAffected = true
        if (qualifiesForFar(prevMeta) || qualifiesForFar(nextMeta)) farAffected = true
      }
      if (patchMeshMaterials(node)) materialUpdated = true
    })
    if (hookAdded) rebuildDepthBoundsHooks()
    if (added || dynamicAffected || materialUpdated || hookAdded) {
      dynamicCasterVersion++
      clearDynamicSlotKeys()
      if (farAffected || hookAdded) {
        farCasterVersion++
        slotKeys[3] = ''
        farReady = false
      }
      refreshStrategy()
      syncUniformFlags()
    }
  }

  function unregisterModel(root) {
    if (!root) return
    let removed = false
    let farAffected = false
    root.traverse(node => {
      const meta = meshMeta.get(node)
      if (meshes.delete(node)) {
        if (qualifiesForFar(meta) || meta?.lastHook) farAffected = true
        meshMeta.delete(node)
        removed = true
      }
    })
    if (removed) {
      rebuildDepthBoundsHooks()
      dynamicCasterVersion++
      clearDynamicSlotKeys()
      if (farAffected) {
        farCasterVersion++
        slotKeys[3] = ''
        farReady = false
      }
      refreshStrategy()
      syncUniformFlags()
    }
  }

  function updateBounds(nextFocus, nextWorld = nextFocus) {
    const prevEffective = _activeWorldBounds.copy(effectiveBounds())
    if (nextFocus) focusBounds.copy(nextFocus)
    else focusBounds.makeEmpty()
    if (nextWorld && !nextWorld.isEmpty()) worldBounds.copy(nextWorld)
    else worldBounds.copy(focusBounds)
    if (!sameBox(prevEffective, effectiveBounds())) {
      dynamicCasterVersion++
      farCasterVersion++
      clearAllSlotKeys()
    }
    refreshStrategy()
    syncUniformFlags()
  }

  function configure(shadow, sunlight, nextFocus, nextWorld = nextFocus) {
    const prevShadow = shadowConfig
    const prevEnabled = enabled
    const prevEffective = _activeWorldBounds.copy(effectiveBounds())

    shadowConfig = shadow ?? null
    const casts = Boolean(shadow?.canvasEnabled && shadow.castEnabled && sunlight)
    const receiveShadow = Boolean(casts && shadow.modelReceiveShadow)
    if (enabled !== casts || receives !== receiveShadow) {
      for (const mesh of meshes) {
        mesh.castShadow = casts
        mesh.receiveShadow = receiveShadow
      }
    }
    enabled = casts
    receives = receiveShadow
    if (renderer.shadowMap) renderer.shadowMap.enabled = false

    if (nextFocus) {
      focusBounds.copy(nextFocus)
      if (nextWorld && !nextWorld.isEmpty()) worldBounds.copy(nextWorld)
      else worldBounds.copy(focusBounds)
    }

    const boundsChanged = !sameBox(prevEffective, effectiveBounds())
    const depthParamsChanged = prevEnabled !== enabled
      || (prevShadow?.bias ?? null) !== (shadowConfig?.bias ?? null)
      || (prevShadow?.normalBias ?? null) !== (shadowConfig?.normalBias ?? null)
      || boundsChanged

    refreshStrategy()
    // 仅改 modelShadowStrength / radius 等采样参数时，保留已有静态与动态深度缓存，不触发无谓重烘。
    if (depthParamsChanged) {
      dynamicCasterVersion++
      farCasterVersion++
      clearAllSlotKeys()
    }
    farSnapshotVersion++
    syncUniformFlags()
  }

  function renderShadowPasses(frame) {
    // 即使阴影或接收关闭，也要保持合法兜底纹理绑定与热替换材质检测。
    syncSceneMutations()
    const bounds = effectiveBounds()
    const strength = shadowConfig?.modelShadowStrength ?? 1
    if (!enabled || !receives || !(strength > 0) || !atlas.supported || bounds.isEmpty() || !frame?.camera || !frame?.sunFrame?.direction) {
      syncUniformFlags()
      return
    }
    if (!atlas.ensureTarget()) {
      syncUniformFlags()
      return
    }

    _sunDir.fromArray(frame.sunFrame.direction)
    if (_sunDir.lengthSq() < 1e-12) {
      syncUniformFlags()
      return
    }
    _sunDir.normalize()

    const tileSize = atlas.tileSize
    const reversedDepth = atlas.reversedDepth
    const baseBias = shadowConfig?.bias ?? -0.0005
    const baseNormalBias = shadowConfig?.normalBias ?? 0.1
    const farKeyBase = computeFarCacheKey(bounds, _sunDir)
    const sunKey = `${Math.round(_sunDir.x * 1000)}|${Math.round(_sunDir.y * 1000)}|${Math.round(_sunDir.z * 1000)}`

    // 模式 A：小场景（单体/构件），单级紧密阴影，仅在投射者/边界/太阳变化时重绘
    if (strategy.mode === 'single') {
      const key = `single|${dynamicCasterVersion}|${tileSize}|${reversedDepth ? 1 : 0}|${farKeyBase}`
      if (slotKeys[0] !== key) {
        const fitted = fitBoundsCamera({
          shadowCamera: slotCameras[0],
          worldBounds: bounds,
          sunDirection: _sunDir,
          tileSize,
          reversedDepth,
          matrixOut: _scratchMatrix,
        })
        const { depthBias, normalBias } = computeCascadeBias({
          texelSize: fitted.texelSize,
          depthSpan: fitted.depthSpan,
          baseBias,
          baseNormalBias,
          reversedDepth,
          isFar: false,
        })
        if (atlas.renderSlot(0, scene, slotCameras[0], null, frame.camera)) {
          uniforms.uFormalShadowMatrices.value[0].copy(_scratchMatrix)
          setSlotBias(0, depthBias, normalBias)
          slotKeys[0] = key
          farSunDir.copy(_sunDir)
          farSnapshotVersion++
        }
      }
      farReady = false
      syncUniformFlags()
      return
    }

    // 模式 B：大场景，3 级动态 Stable CSM（Slots 0..2）+ 1 级全域静态 Far Shadow（Slot 3）
    const splits = strategy.splits
    for (let i = 0; i < strategy.cascadeCount; i++) {
      const { sliceNear, sliceFar } = computeCascadeSliceRange(i, strategy.csmNear, splits, CASCADE_DEFAULTS.blendFraction)
      computeFrustumSliceBoundingSphere(frame.camera, sliceNear, sliceFar, _sliceSphere)
      const fitted = fitCascadeCamera({
        shadowCamera: slotCameras[i],
        sphere: _sliceSphere,
        sunDirection: _sunDir,
        tileSize,
        worldBounds: bounds,
        reversedDepth,
        matrixOut: _scratchMatrix,
      })
      const [sx, sy] = fitted.snappedCenterLight
      const [zMin, zMax] = fitted.quantizedZRange
      // 缓存键直接由实际量化后的光源正交范围、深度区间与动态投射版本决定；只有成功重绘后才原子提交矩阵与 bias。
      const key = `csm${i}|${dynamicCasterVersion}|${tileSize}|${reversedDepth ? 1 : 0}|${sunKey}|${sx.toFixed(4)}|${sy.toFixed(4)}|${zMin.toFixed(3)}|${zMax.toFixed(3)}|${fitted.halfExtent.toFixed(4)}`
      if (slotKeys[i] !== key) {
        const { depthBias, normalBias } = computeCascadeBias({
          texelSize: fitted.texelSize,
          depthSpan: fitted.depthSpan,
          baseBias,
          baseNormalBias,
          reversedDepth,
          isFar: false,
        })
        if (atlas.renderSlot(i, scene, slotCameras[i], casterFilterForSlot(i), frame.camera)) {
          uniforms.uFormalShadowMatrices.value[i].copy(_scratchMatrix)
          setSlotBias(i, depthBias, normalBias)
          slotKeys[i] = key
        }
      }
    }

    // Slot 3：全域静态 Far Terrain Shadow（相机移动与近景小物体动画均零重绘）
    if (strategy.farEnabled) {
      const farKey = `far|${farCasterVersion}|${tileSize}|${reversedDepth ? 1 : 0}|${farKeyBase}`
      if (slotKeys[3] !== farKey) {
        const fitted = fitBoundsCamera({
          shadowCamera: slotCameras[3],
          worldBounds: bounds,
          sunDirection: _sunDir,
          tileSize,
          reversedDepth,
          matrixOut: _scratchMatrix,
        })
        const { depthBias, normalBias } = computeCascadeBias({
          texelSize: fitted.texelSize,
          depthSpan: fitted.depthSpan,
          baseBias,
          baseNormalBias,
          reversedDepth,
          isFar: true,
        })
        if (atlas.renderSlot(3, scene, slotCameras[3], casterFilterForSlot(3), frame.camera)) {
          uniforms.uFormalShadowMatrices.value[3].copy(_scratchMatrix)
          setSlotBias(3, depthBias, normalBias)
          slotKeys[3] = farKey
          farReady = true
          farSunDir.copy(_sunDir)
          farSnapshotVersion++
        }
      }
    }

    syncUniformFlags()
  }

  return {
    uniforms,
    registerModel,
    unregisterModel,
    updateBounds,
    configure,
    beforeDraw(frame) {
      renderShadowPasses(frame)
    },
    invalidate({ includeFar = true } = {}) {
      dynamicCasterVersion++
      clearDynamicSlotKeys()
      if (includeFar) {
        farCasterVersion++
        slotKeys[3] = ''
        farReady = false
      }
    },
    onContextLost() {
      atlas.onContextLost()
      dynamicCasterVersion++
      farCasterVersion++
      clearAllSlotKeys()
      uniforms.uFormalShadowAtlas.value = null
      uniforms.uFormalShadowMeta.value.set(0, 0, 1, 0)
    },
    /** 向植被渲染包与外部扩展暴露当前视口的全域静态远影（大场景 Slot 3 / 小场景 Slot 0）只读快照。 */
    getFarShadowSnapshot() {
      const strength = shadowConfig?.modelShadowStrength ?? 1
      if (!enabled || !receives || !(strength > 0) || !atlas.supported || !atlas.ready || !atlas.texture) return null
      const useSingle = strategy.mode === 'single'
      if (useSingle) {
        if (!slotKeys[0]) return null
      } else if (!farReady) {
        return null
      }
      const slotIndex = useSingle ? 0 : 3
      const comp = useSingle ? 'x' : 'w'
      return {
        ready: true,
        texture: atlas.texture,
        fallbackTexture: atlas.fallbackTexture,
        matrix: uniforms.uFormalShadowMatrices.value[slotIndex],
        tileOffset: useSingle ? [0, 0] : [0.5, 0.5],
        tileScale: 0.5,
        tileSize: atlas.tileSize,
        depthBias: uniforms.uFormalShadowBias.value[comp],
        normalBias: uniforms.uFormalShadowNormalBias.value[comp],
        radiusTexels: uniforms.uFormalShadowFilter.value.y,
        edgeFade: uniforms.uFormalShadowFilter.value.w,
        strength,
        reversedDepth: atlas.reversedDepth,
        sunDirection: farSunDir.toArray(),
        version: farSnapshotVersion,
      }
    },
    evidence() {
      return {
        enabled,
        receiverDrawn: false,
        modelStrength: enabled && receives ? (shadowConfig?.modelShadowStrength ?? 0) : 0,
        mode: strategy.mode,
        cascades: strategy.cascadeCount,
        farReady,
        atlasSize: atlas.atlasSize,
      }
    },
    stats: () => atlas.stats(),
    dispose() {
      meshes.clear()
      depthBoundsHooks.clear()
      clearAllSlotKeys()
      patcher.dispose()
      atlas.dispose()
      uniforms.uFormalShadowAtlas.value = null
      uniforms.uFormalShadowMeta.value.set(0, 0, 1, 0)
    },
  }
}
