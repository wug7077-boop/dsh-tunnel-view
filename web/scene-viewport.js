import { Group, MathUtils, Raycaster, Sphere, Vector2, Vector3 } from 'three'
import { createViewportCore, disposeModel, nextFrame, parseGlb } from './viewport-core.js'
import { createSceneImageAdjustments } from './scene-image-adjustments.js'
import { loadFormalModels, stageDynamicPlacements, refreshFormalBounds, setDynamicPlacements } from './formal-scene-models.js'
import { createFormalRenderer } from './formal-depth-output.js'
import { createFormalSceneShadows } from './formal-scene-shadows.js'
import { createGlassTransmissionController } from './formal-glass-transmission.js'
import { createFormalVegetation } from './formal-vegetation.js'
import { tagGltfPrimitiveIdentities, tagGltfMeshPaths, gltfPrimitiveOf } from './gltf-primitive-identity.js'
export { createBufferLoader } from './formal-scene-downloads.js'
import { createFormalOutline, placementAt } from './formal-scene-selection.js'

const upgradeableTextureSlots = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'bumpMap', 'alphaMap',
  'clearcoatMap', 'clearcoatRoughnessMap', 'clearcoatNormalMap',
  'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap',
  'specularIntensityMap', 'specularColorMap', 'iridescenceMap', 'iridescenceThicknessMap',
  'anisotropyMap', 'lightMap', 'displacementMap', 'envMap',
]
const terrainUpgradeProbeDelaysMs = [1500, 3000, 5000, 8000, 12000, 15000]

function materialTextureEntries(material) {
  if (!material || typeof material !== 'object') return []
  const seen = new Set()
  const list = []
  for (const slot of upgradeableTextureSlots) {
    const val = material[slot]
    if (val?.isTexture) {
      seen.add(slot)
      list.push([slot, val])
    }
  }
  for (const [key, val] of Object.entries(material)) {
    if (!seen.has(key) && val?.isTexture) list.push([key, val])
  }
  return list
}

function meshIdentityKey(mesh, fallbackIndex) {
  const prim = gltfPrimitiveOf(mesh.userData)
  if (prim && typeof prim.gltfNodeIndex === 'number' && typeof prim.gltfMeshIndex === 'number' && typeof prim.primitiveIndex === 'number') {
    return `prim:${prim.gltfNodeIndex}:${prim.gltfMeshIndex}:${prim.primitiveIndex}`
  }
  if (typeof mesh.userData?.meshPath === 'string' && mesh.userData.meshPath) {
    return `path:${mesh.userData.meshPath}#${fallbackIndex}`
  }
  return `idx:${fallbackIndex}`
}

/**
 * 原位热替换已挂载资产的材质贴图（用于 LOD0 512px 预览 → 全清优化版无缝升级）：
 * - 不移除场景树网格，不触碰地形弯曲着色器与植被空间索引，无闪烁；
 * - 覆盖全部物理材质纹理槽位，并同步更新弯曲包装保留的原材质，避免卸载时高清贴图泄漏或旧贴图二次销毁；
 * - 按 Texture 及其共享 Source 统一追踪所有权，绝不关闭仍被活动克隆贴图使用的 ImageBitmap/Source；
 * - 若网格已被 SeedThree 替换为程序化地表材质（GroundTerrainMaterial），跳过覆盖。
 */
export function upgradeAssetTextures(targetAsset, fullScene, release = disposeModel) {
  const targetMeshes = []
  const fullMeshes = []
  targetAsset.traverse(node => { if (node.isMesh) targetMeshes.push(node) })
  fullScene.traverse(node => { if (node.isMesh) fullMeshes.push(node) })

  const fullByKey = new Map()
  fullMeshes.forEach((mesh, index) => {
    const key = meshIdentityKey(mesh, index)
    if (!fullByKey.has(key)) fullByKey.set(key, mesh)
  })

  const retiredTextures = new Set()
  const transferredTextures = new Set()
  let upgradedMeshes = 0
  let upgradedTextures = 0

  targetMeshes.forEach((targetMesh, index) => {
    const key = meshIdentityKey(targetMesh, index)
    const fullMesh = fullByKey.get(key) ?? fullMeshes[index]
    if (!fullMesh) return
    const targetMats = Array.isArray(targetMesh.material) ? targetMesh.material : [targetMesh.material]
    const origMatsRaw = targetMesh.userData?.wrappedOriginalMaterials
    const origMats = origMatsRaw ? (Array.isArray(origMatsRaw) ? origMatsRaw : [origMatsRaw]) : []
    const fullMats = Array.isArray(fullMesh.material) ? fullMesh.material : [fullMesh.material]
    let meshTouched = false
    for (let i = 0; i < Math.min(targetMats.length, fullMats.length); i++) {
      const targetMat = targetMats[i]
      const origMat = origMats[i]
      const fullMat = fullMats[i]
      if (!targetMat || !fullMat || targetMat.name === 'GroundTerrainMaterial') continue
      let matTouched = false
      for (const [slot, nextTex] of materialTextureEntries(fullMat)) {
        if (!nextTex || nextTex === targetMat[slot]) continue
        const prevTex = targetMat[slot]
        if (prevTex) retiredTextures.add(prevTex)
        targetMat[slot] = nextTex
        // 同步更新弯曲材质背后的原始材质，确保 terrain.detach() 恢复原材质后仍指向高清贴图而非已销毁的预览贴图。
        if (origMat && origMat !== targetMat && origMat.name !== 'GroundTerrainMaterial') {
          if (origMat[slot]) retiredTextures.add(origMat[slot])
          origMat[slot] = nextTex
          origMat.needsUpdate = true
        }
        transferredTextures.add(nextTex)
        upgradedTextures++
        matTouched = true
      }
      if (matTouched) {
        targetMat.needsUpdate = true
        meshTouched = true
      }
    }
    if (meshTouched) upgradedMeshes++
  })

  // 收集目标资产上所有仍在使用中的 Texture 及共享 Source（含弯曲包装持有的原材质）。
  const activeTextures = new Set()
  const activeSources = new Set()
  const collectActiveMat = mat => {
    if (!mat) return
    for (const [, tex] of materialTextureEntries(mat)) {
      activeTextures.add(tex)
      if (tex.source) activeSources.add(tex.source)
    }
  }
  for (const mesh of targetMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const mat of mats) collectActiveMat(mat)
    const origRaw = mesh.userData?.wrappedOriginalMaterials
    if (origRaw) {
      for (const mat of (Array.isArray(origRaw) ? origRaw : [origRaw])) collectActiveMat(mat)
    }
  }

  // 解除临时树材质对已转交 Texture 或共享活动 Source 的克隆 Texture 的引用，防止 release(fullScene) 误关闭活体 Source。
  const sharedSourceAliasesToDispose = new Set()
  for (const fullMesh of fullMeshes) {
    const fullMats = Array.isArray(fullMesh.material) ? fullMesh.material : [fullMesh.material]
    for (const fullMat of fullMats) {
      if (!fullMat) continue
      for (const [slot, tex] of materialTextureEntries(fullMat)) {
        if (transferredTextures.has(tex) || activeTextures.has(tex)) {
          fullMat[slot] = null
        } else if (tex.source && activeSources.has(tex.source)) {
          // 克隆 Texture 共享活动 Source：仅释放该克隆 Texture 壳体，绝不调用 source.data.close()。
          sharedSourceAliasesToDispose.add(tex)
          fullMat[slot] = null
        }
      }
    }
  }
  for (const aliasTex of sharedSourceAliasesToDispose) aliasTex.dispose?.()

  // 仅释放不再被目标资产任何材质引用的旧预览贴图；且仅在 Source 无活动引用时关闭图像位图。
  const sourcesToClose = new Set()
  for (const tex of retiredTextures) {
    if (activeTextures.has(tex)) continue
    if (tex.source && !activeSources.has(tex.source)) sourcesToClose.add(tex.source)
    tex.dispose?.()
  }
  for (const source of sourcesToClose) source.data?.close?.()

  release(fullScene, { protectedTextures: activeTextures, protectedSources: activeSources })
  return { upgradedMeshes, upgradedTextures }
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultPicking({ canvas, signal, isInteractive, raycast, select }) {
  let start
  const reset = () => { start = undefined }
  canvas.addEventListener('pointerdown', event => {
    start = isInteractive() && event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined
  }, { signal })
  canvas.addEventListener('pointerup', event => {
    if (!start || start.id !== event.pointerId || event.button !== 0) return
    const { x, y } = start
    reset()
    if (Math.hypot(event.clientX - x, event.clientY - y) <= 4) void select(raycast(event.clientX, event.clientY)[0])
  }, { signal })
  canvas.addEventListener('pointercancel', reset, { signal })
  return reset
}

// 正式场景入口：在视口内核上装配正式地形、合批模型的渐进首帧加载、植被覆盖、图像后处理与模型拾取。
// 模型逐批入画，主体首帧提交后才放行交互，其余批次在后台继续。
export function createSceneContainerInstance(host, run, onContextLost) {
  const { baseline } = run
  let model
  let modelExtension = run.modelExtension, pendingModelUpdate
  const modelLifecycle = {
    onInit(viewport) { modelExtension?.onInit(viewport) },
    beforeDraw(frame) { const update = pendingModelUpdate; pendingModelUpdate = undefined; update?.commit(); modelExtension?.beforeDraw(frame) },
    onContextLost() { modelExtension?.onContextLost() },
    onContextRestored() { modelExtension?.onContextRestored() },
    dispose() { pendingModelUpdate?.cancel(); pendingModelUpdate = undefined; modelExtension?.dispose() },
  }
  let terrain
  let backgroundFrame
  let interactive = false
  let interactionLifetime
  let resetPicking
  let animation
  let outline
  let outlineFrame = 0
  let forest
  let adjustments
  let imageSettings = run.imageAdjustments
  let focusExpanded = false
  const forestAssets = new Set(run.geometries.filter(row => row.vegetationEnabled).map(row => row.assetKey))
  const terrainAssetKeys = new Set(run.geometries.filter(row => row.assetSource === 'terrain').map(row => row.assetKey))
  const previewUpgrades = new Map()

  const glass = createGlassTransmissionController()
  const glassLifecycle = {
    render: (scene, camera, draw) => glass.render(scene, camera, host.clientWidth, host.clientHeight, draw),
    dispose: () => glass.dispose(),
  }

  const imageAdjustments = {
    onInit({ renderer, draw }) {
      adjustments = createSceneImageAdjustments(renderer, draw, run.onImageAdjustmentsIssue)
      adjustments.configure(imageSettings)
    },
    render: (_scene, _camera, draw) => adjustments.render(draw),
    onResize: () => adjustments.resize(),
    onContextLost: () => adjustments.dispose(),
    onContextRestored: () => adjustments.configure(imageSettings),
    dispose: () => adjustments.dispose(),
  }

  const selection = {
    beforeDraw() { outline?.drawn.clear() },
    afterDraw() { outlineFrame++ },
    dispose() { outline?.dispose() },
  }

  const treeShadowPolicy = core => ({
    castTiers: core.lighting.castsShadow ? [0] : [],
    receiveTiers: core.environment?.shadow?.canvasEnabled && core.environment.shadow.modelReceiveShadow ? [0, 1] : [],
  })

  let vegetationCore
  const vegetation = forestAssets.size && {
    onInit(core) {
      vegetationCore = core
      forest = createFormalVegetation({
        inputs: run.vegetationInputs, surfacePresets: run.surfacePresets, vegetationRenderer: run.vegetationRenderer,
        signal: core.signal, scene: core.scene, renderer: core.renderer, camera: core.camera, draw: core.draw,
        report: message => run.onVegetationIssue?.(message),
        options: () => ({
          sunLight: core.lighting.sun, wind: () => core.wind,
          treeShadow: treeShadowPolicy(core),
        }),
      })
    },
    // 森林覆盖在上下文恢复后自行重建；主体出图后丢失上下文时等待恢复，而不是中断本格。
    survivesContextLoss: () => interactive,
    canDraw: () => forest.canDraw(),
    beforeDraw: frame => forest.beforeDraw(frame.sunFrame),
    // 在阴影图集更新后、主渲染与玻璃透射遍之前同步共享远景阴影快照，确保首帧即一致。
    render: (_scene, _camera, drawScene) => {
      forest.configureFarShadow(vegetationCore?.shadows.getFarShadowSnapshot?.() ?? null)
      return drawScene()
    },
    afterDraw: () => forest.afterDraw(),
    onEnvironmentChanged: (environment, core) => {
      forest.configureFog(environment?.fog, environment?.lighting?.enabled ? core.lighting.sunFrame : null)
      forest.configureShadow(treeShadowPolicy(core))
      forest.configureFarShadow(core.shadows.getFarShadowSnapshot?.() ?? null)
    },
    onContextLost: () => forest.configureFarShadow(null),
    onCameraChange: draw => forest.drawOnCameraChange(draw),
  }

  function isInteractive() {
    return interactive && !core.signal.aborted && core.controls.enabled && !core.renderer.getContext().isContextLost()
  }

  function raycast(clientX, clientY) {
    if (!isInteractive()) return []
    const rect = core.canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return []
    const ray = new Raycaster()
    core.camera.updateMatrixWorld()
    ray.setFromCamera(new Vector2((clientX - rect.left) / rect.width * 2 - 1,
      1 - (clientY - rect.top) / rect.height * 2), core.camera)
    const seen = new Set()
    const hits = []
    for (const hit of ray.intersectObject(model)) {
      const place = placementAt(hit.object, hit.instanceId)
      if (!place?.placementId || seen.has(place)) continue
      seen.add(place)
      const { name, placementId, modelId, versionId, metaModelId, isDecorative, spaceId } = place
      hits.push({ name, placementId, modelId, versionId, metaModelId, isDecorative, spaceId, meshName: hit.object.name })
    }
    return hits
  }

  function interruptInteraction(reason) {
    animation?.cancel(reason)
    resetPicking?.()
  }

  function setInteraction(attach = defaultPicking) {
    interruptInteraction('extension-change')
    interactionLifetime?.abort()
    interactionLifetime = new AbortController()
    const signal = AbortSignal.any([interactionLifetime.signal, core.signal])
    resetPicking = attach({
      canvas: core.canvas, containerId: baseline.container.id, slotId: baseline.slot.id, signal, isInteractive,
      raycast, resolveBounds, currentCamera, animateCameraTo,
      select(hit, selection, actionSignal = signal) {
        const lifetime = AbortSignal.any([signal, actionSignal])
        if (lifetime.aborted) return
        if (!hit && run.onClearPick) return run.onClearPick(lifetime)
        return run.onPick?.(hit, selection, lifetime)
      },
    })
  }

  const interactionLifecycle = {
    onContextLost() { interruptInteraction('context-loss') },
    dispose() {
      interruptInteraction('disposed')
      interactionLifetime?.abort()
    },
  }

  function drawFirstAsset(asset) {
    // 只记录主渲染通道实际提交的业务网格，排除天空、阴影接收面等环境几何。
    let witness
    const restore = []
    asset.traverse(mesh => {
      if (!mesh.isMesh || !mesh.userData.placements) return
      const previous = mesh.onAfterRender
      mesh.onAfterRender = function (...args) {
        previous.apply(this, args)
        const renderCamera = args[2]
        if (renderCamera && renderCamera !== core.camera) return
        if (!witness || mesh.userData.formalTerrain) witness = mesh
      }
      restore.push(() => { mesh.onAfterRender = previous })
    })
    try { core.draw() }
    finally { for (const reset of restore) reset() }
    return witness
  }

  function frameNewSubjects() {
    if (focusExpanded && core.autoFrame && core.sphere.radius > 0) core.frameBounds()
    focusExpanded = false
  }

  async function attachFormalAsset(asset, report, terrainMeshes, signal) {
    setDynamicPlacements(asset, (pendingModelUpdate ? pendingModelUpdate.next : modelExtension)?.placementIds)
    modelExtension?.attach(asset)
    core.registerModel(asset)
    glass.register(asset)
    // 位移已落在模型矩阵上。远裁剪包含地形，主体取景始终只看工程摆放。
    focusExpanded ||= !core.bounds.equals(report.focusBounds)
    core.setBounds(report.focusBounds, report.loadedBounds)
    const { canvas } = core
    canvas.dataset.mountedCount = String(report.count)
    canvas.dataset.terrainMeshes = String(report.terrainMeshes)
    if (report.loadedBounds.isEmpty()) return false
    if (!core.bounds.isEmpty()) core.recordBounds()

    const scheduleTerrainUpgrade = () => {
      const key = asset.userData.assetKey
      const previewInfo = asset.userData.assetSource === 'terrain' ? previewUpgrades.get(key) : undefined
      if (!previewInfo || !run.assetBufferMeta) return
      previewUpgrades.delete(key)
      canvas.dataset.terrainUpgradeState = 'preview'
      void (async () => {
        try {
          let targetVariant = previewInfo.fullStatus === 'passthrough' ? 'original' : 'optimized'
          if (!previewInfo.fullReady && targetVariant === 'optimized') {
            if (run.probeAssetVariant) {
              // 轻量 HEAD 轮询（可中止、限时退避），避免服务端尚在 KTX2 转码时盲目下载数百 MB 未压缩原件。
              let readyStatus = 'pending'
              for (const delayMs of terrainUpgradeProbeDelaysMs) {
                await waitAbortable(delayMs, core.signal)
                if (core.signal.aborted) return
                const probe = await run.probeAssetVariant(key, core.signal, { variant: 'optimized' })
                if (core.signal.aborted) return
                if (probe.status === 'optimized') { readyStatus = 'optimized'; break }
                if (probe.status === 'passthrough') { readyStatus = 'passthrough'; break }
                if (probe.status === 'mismatch') return
                if (probe.status === 'unknown') { readyStatus = 'optimized'; break }
              }
              if (readyStatus === 'pending') return
              if (readyStatus === 'passthrough') targetVariant = 'original'
            } else {
              await waitAbortable(2000, core.signal)
              if (core.signal.aborted) return
            }
          }
          if (core.signal.aborted) return
          canvas.dataset.terrainUpgradeState = 'upgrading'
          const res = await run.assetBufferMeta(key, core.signal, { variant: targetVariant, retain: false })
          if (core.signal.aborted) return
          // 服务端仍为 pending 原件兜底时不得标记 full，保留 preview 状态避免误锁死。
          if (res.variant === 'pending') {
            canvas.dataset.terrainUpgradeState = 'preview'
            return
          }
          let fullScene
          try {
            fullScene = await parseGlb(res.buffer, core.signal, gltf => {
              if (forestAssets.has(key)) tagGltfPrimitiveIdentities(gltf)
              tagGltfMeshPaths(gltf)
            }, { renderer: core.renderer })
          } catch (parseError) {
            if (core.signal.aborted) return
            if (res.variant === 'optimized') {
              // 派生 GLB 解析异常时逐出该缓存项并安全回退原件。
              await run.invalidateAsset?.(key, 'optimized')
              const orig = await run.assetBufferMeta(key, core.signal, { variant: 'original', retain: false })
              if (core.signal.aborted) return
              fullScene = await parseGlb(orig.buffer, core.signal, gltf => {
                if (forestAssets.has(key)) tagGltfPrimitiveIdentities(gltf)
                tagGltfMeshPaths(gltf)
              }, { renderer: core.renderer })
            } else {
              throw parseError
            }
          }
          if (core.signal.aborted) {
            disposeModel(fullScene)
            return
          }
          upgradeAssetTextures(asset, fullScene, disposeModel)
          canvas.dataset.terrainUpgradeState = 'full'
          if (!core.renderer.getContext().isContextLost()) core.draw()
        } catch {
          // 后台高清升级失败或中断时保留已可见的 LOD0 预览，不破坏交互。
          if (!core.signal.aborted && canvas.dataset.terrainUpgradeState === 'upgrading') {
            canvas.dataset.terrainUpgradeState = 'preview'
          }
        }
      })()
    }
    const notifyTerrain = () => {
      if (asset.userData.vegetationBound && forestAssets.has(asset.userData.assetKey)) void forest.attach({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId, assetSource: asset.userData.assetSource,
      })
      if (terrainMeshes) run.onTerrainMounted?.({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId,
        scene: core.scene, renderer: core.renderer, camera: core.camera, signal: core.signal, draw: core.draw,
      })
      scheduleTerrainUpgrade()
    }
    if (interactive) {
      notifyTerrain()
      backgroundFrame ??= nextFrame(signal).then(() => {
        frameNewSubjects()
        core.shadows.updateBounds(core.bounds, core.worldBounds)
        core.lighting.invalidateShadow()
        core.shadows.invalidate?.()
        core.draw()
      }).finally(() => { backgroundFrame = undefined })
      await backgroundFrame
      return true
    }
    if (core.autoFrame && run.geometries.every(row => row.assetSource === 'terrain')) {
      // 纯地形且无预设时只设置一次初始镜头。主体包围盒仍为空。
      core.frameBounds(report.loadedBounds)
    } else frameNewSubjects()
    core.clouds.configure(core.cloudConfig, core.sphere.center)
    core.shadows.updateBounds(core.bounds, core.worldBounds)
    core.lighting.invalidateShadow()
    core.shadows.invalidate?.()
    const witness = drawFirstAsset(asset)
    if (witness && Number(canvas.dataset.triangles) > 0 && !core.renderer.getContext().isContextLost()) {
      canvas.dataset.firstFrameMesh = witness.name
      canvas.dataset.firstFrameModel = String(witness.userData.placements[0].modelId)
      canvas.dataset.firstFrameTerrain = String(Boolean(witness.userData.formalTerrain))
      canvas.dataset.firstFrameAt = String(performance.now())
      canvas.dataset.firstFrameTriangles = canvas.dataset.triangles
      // 让合成器提交主体画面，再放行交互和后台任务。
      await nextFrame(signal)
      interactive = true
      core.controls.enabled = true
      run.onInteractive?.()
      canvas.dataset.interactiveAt = String(performance.now())
    }
    notifyTerrain()
    await nextFrame(signal)
    return interactive
  }

  async function mountFormalModels(signal) {
    if (run.terrain && run.terrainModuleUrl) {
      const { createTerrainViewportExtension } = await import(run.terrainModuleUrl)
      signal.throwIfAborted()
      const ground = run.geometries.find(row => row.assetSource === 'terrain')
      terrain = createTerrainViewportExtension({ bend: run.terrain, meshPattern: ground?.meshPattern })
    }
    model = new Group()
    core.placement.add(model)
    // 下载按字节进度和尝试次数限时；各次解析与绘制从实际开始时单独计时。
    const phaseSignal = () => AbortSignal.any([signal, AbortSignal.timeout(90000)])
    if (run.prefetchAssets && run.geometries.length > 1) {
      const priority = row => row.assetSource === 'terrain' ? 0
        : row.vegetationBound === true && row.vegetationEnabled === true ? 1 : 2
      const ordered = [...run.geometries].sort((a, b) => priority(a) - priority(b))
      const firstKey = ordered[0]?.assetKey
      const prefetchKeys = []
      for (const row of ordered) {
        if (row.assetKey && row.assetKey !== firstKey && !prefetchKeys.includes(row.assetKey)) prefetchKeys.push(row.assetKey)
      }
      if (prefetchKeys.length) void run.prefetchAssets(prefetchKeys)
    }
    const report = await loadFormalModels(model, run.geometries, async (key, current) => {
      let res
      if (terrainAssetKeys.has(key) && run.assetBufferMeta) {
        res = await run.assetBufferMeta(key, current, { variant: 'preview' })
        if (res.variant === 'preview') {
          previewUpgrades.set(key, {
            fullReady: res.fullReady !== false,
            fullStatus: res.fullStatus ?? (res.fullReady !== false ? 'optimized' : 'pending'),
          })
        }
      } else if (run.assetBufferMeta) {
        res = await run.assetBufferMeta(key, current, { variant: 'optimized' })
      } else {
        res = { buffer: await run.assetBuffer(key, current), variant: 'original' }
      }
      const parseWithTags = bytes => parseGlb(bytes, phaseSignal(), gltf => {
        if (forestAssets.has(key)) tagGltfPrimitiveIdentities(gltf)
        tagGltfMeshPaths(gltf)
        run.onGltfParsed?.(gltf)
      }, { renderer: core.renderer })
      try {
        return await parseWithTags(res.buffer)
      } catch (error) {
        if (current.aborted || !run.assetBufferMeta || (res.variant !== 'optimized' && res.variant !== 'preview')) {
          throw error
        }
        // 派生资产解析失败时逐出对应缓存并自动回退原件，避免正式大屏缺模。
        previewUpgrades.delete(key)
        await run.invalidateAsset?.(key, res.variant)
        const original = await run.assetBufferMeta(key, current, { variant: 'original' })
        return parseWithTags(original.buffer)
      }
    }, signal, disposeModel, (asset, current, terrainMeshes) =>
      attachFormalAsset(asset, current, terrainMeshes, phaseSignal()), terrain, modelExtension?.placementIds)
    forest?.finishLoadingModels()
    if (!report.count) {
      const failure = report.failures[0]
      throw new Error('没有可绘制的模型。' + (failure ? failure.name + ' · ' + failure.message : '请检查场景资产。'))
    }
    if (!interactive) throw new Error('初始镜头未绘制模型三角面，请核对模型摆放和基线镜头。')
    await core.finishDeferredDraw(phaseSignal())
    await core.ambience.configure(baseline.ambience, phaseSignal())
    signal.throwIfAborted()
    core.canvas.dataset.modelId = baseline.model.id
    core.canvas.dataset.allReadyAt = String(performance.now())
    return report
  }

  // 按包围盒八个角贴边取景，比按包围球取景更紧；镜头正对包围盒上下沿时退回默认距离。
  function frameFormalDistance({ camera, center, radius, direction, distance, corners }) {
    const right = new Vector3().crossVectors(camera.up, direction).normalize()
    if (right.lengthSq() <= 0.01) return distance
    const up = new Vector3().crossVectors(direction, right)
    const tanY = Math.tan(MathUtils.degToRad(camera.fov / 2))
    const tanX = tanY * camera.aspect
    return Math.max(radius * .1, ...corners.map(point => {
      const delta = point.sub(center)
      const margin = Math.max(Math.abs(delta.dot(right)) / tanX, Math.abs(delta.dot(up)) / tanY)
      return delta.dot(direction) + margin * 1.18
    }))
  }

  function currentCamera() {
    return { position: core.camera.position.toArray(), target: core.controls.target.toArray() }
  }

  function describeBounds(box) {
    if (box.isEmpty()) return null
    const { center, radius } = box.getBoundingSphere(new Sphere())
    return { center: center.toArray(), radius }
  }

  function resolveBounds(placementIds) {
    if (!model) return null
    if (outline?.placementIds.length === placementIds.length && placementIds.every(id => outline.placementIds.includes(id))) {
      return describeBounds(outline.bounds())
    }
    const candidate = createFormalOutline(model, placementIds, core.camera)
    try { return describeBounds(candidate.bounds()) }
    finally { candidate.dispose() }
  }

  async function animateCameraTo(to, durationMs) {
    animation?.cancel('superseded')
    if (!isInteractive()) return { status: 'unavailable' }
    const from = currentCamera()
    const { camera, controls, canvas } = core
    const document = canvas.ownerDocument
    if (durationMs === 0 || document.hidden) {
      core.setCamera(to)
      return { status: 'applied' }
    }
    if (core.autoFrame) core.setCamera(from)
    const start = performance.now()
    const startPosition = new Vector3().fromArray(from.position)
    const startTarget = new Vector3().fromArray(from.target)
    const endPosition = new Vector3().fromArray(to.position)
    const endTarget = new Vector3().fromArray(to.target)

    controls.enabled = false
    canvas.dataset.cameraAnimating = 'true'
    return new Promise((resolve, reject) => {
      let frame
      function cleanup() {
        cancelAnimationFrame(frame)
        animation = undefined
        controls.enabled = true
        delete canvas.dataset.cameraAnimating
      }
      function step(now) {
        const progress = document.hidden ? 1 : MathUtils.clamp((now - start) / durationMs, 0, 1)
        // power2.inOut 是三次缓入缓出。
        const eased = progress < .5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2
        try {
          controls.target.lerpVectors(startTarget, endTarget, eased)
          camera.position.lerpVectors(startPosition, endPosition, eased)
          camera.lookAt(controls.target)
          core.draw()
          if (progress < 1) frame = requestAnimationFrame(step)
          else {
            cleanup()
            resolve({ status: 'applied' })
          }
        } catch (error) {
          cleanup()
          reject(error)
        }
      }
      animation = {
        cancel(reason) {
          cleanup()
          resolve({ status: 'interrupted', reason })
        },
        finish() { cancelAnimationFrame(frame); step(start + durationMs) },
      }
      frame = requestAnimationFrame(step)
    })
  }

  async function applySelection(action, placementIds, signal) {
    signal = AbortSignal.any([signal, core.signal])
    signal.throwIfAborted()
    const gl = core.renderer.getContext()
    if (!interactive || !core.controls.enabled || gl.isContextLost()) {
      return { status: 'unavailable', message: '目标视口尚未就绪。' }
    }
    const next = action === 'clear' ? undefined : createFormalOutline(model, placementIds, core.camera)
    if (next && !next.placementIds.length) {
      next.dispose()
      return { status: 'outside-viewport', message: '目标对象在此视口没有可描边的摆放。' }
    }
    const previous = outline
    previous?.root.removeFromParent()
    outline = next
    if (next) core.scene.add(next.root)
    const before = outlineFrame
    const previousCamera = action === 'focus' ? currentCamera() : undefined
    let focusedBounds, focusedCamera
    try {
      if (previousCamera) {
        focusedBounds = next.bounds()
        core.frameBounds(focusedBounds)
        focusedCamera = currentCamera()
      }
      core.draw()
      await core.finishDeferredDraw(signal)
      signal.throwIfAborted()
      if (outlineFrame === before || gl.isContextLost() || !core.canvas.clientWidth || !core.canvas.clientHeight) {
        throw new Error('目标视口尚未提交操作后的画面。')
      }
      if (focusedBounds && (!core.boundsInView(focusedBounds) ||
          core.controls.target.distanceTo(focusedBounds.getCenter(new Vector3())) > 1e-6 ||
          next.drawn.size !== next.placementIds.length)) {
        throw new Error('聚焦后未能核实摆放边线完整入镜。')
      }
    } catch (error) {
      if (core.signal.aborted) previous?.dispose()
      else {
        next?.dispose()
        outline = previous
        if (previous) core.scene.add(previous.root)
        if (!gl.isContextLost()) {
          // 聚焦等待期间若操作者已移动镜头，保留操作者的位姿。
          if (focusedCamera && JSON.stringify(focusedCamera) === JSON.stringify(currentCamera())) core.setCamera(previousCamera)
          else core.draw()
        }
      }
      throw error
    }
    previous?.dispose()
    const selected = next?.placementIds ?? []
    core.canvas.dataset.selectedPlacementIds = JSON.stringify(selected)
    return { status: 'applied', placementIds: selected,
      drawnPlacementIds: selected.filter(id => next.drawn.has(id)), camera: currentCamera() }
  }

  // The published formal camera poses were framed with a 45-degree vertical field of view.
  const core = createViewportCore(host, run, onContextLost, {
    createRenderer: createFormalRenderer, createShadows: createFormalSceneShadows,
    verticalFov: 45, logarithmicDepthBuffer: true, autoFrame: Boolean(run.autoFrame),
    // 远景地形弯曲后伸出裁剪球，远裁剪面保底覆盖它。
    minFar: run.terrain ? 45000 : 0,
    mountModel: mountFormalModels, frameDistance: frameFormalDistance,
    extensions: [modelLifecycle, vegetation, glassLifecycle, imageAdjustments, { dispose: () => terrain?.dispose() }, selection, interactionLifecycle].filter(Boolean),
  })
  core.controls.enabled = false
  // 先恢复轨道控制，再让 OrbitControls 的同一次输入接管镜头。
  for (const type of ['pointerdown', 'wheel']) {
    core.canvas.addEventListener(type, () => animation?.cancel(type), { capture: true, signal: core.signal })
  }
  core.canvas.ownerDocument.addEventListener('visibilitychange', () => {
    if (core.canvas.ownerDocument.hidden) animation?.finish()
  }, { signal: core.signal })
  if (run.onPick) setInteraction()

  return {
    mount: core.mount,
    currentCamera,
    async setModelExtension(next) {
      if (core.signal.aborted) return
      const updates = []
      const cancel = () => { for (const update of updates) update.cancel?.() }
      pendingModelUpdate?.cancel()
      pendingModelUpdate = undefined
      try {
        for (const asset of model?.children ?? []) {
          const update = await stageDynamicPlacements(asset, next?.placementIds, core.signal)
          if (update?.requiresReload) { cancel(); return false }
          if (update) updates.push(update)
        }
        core.signal.throwIfAborted()
      } catch (error) { cancel(); throw error }
      pendingModelUpdate = { cancel, next, commit() {
        const assets = [...model?.children ?? []]
        for (const { asset } of updates) core.shadows.unregisterModel(asset)
        if (modelExtension?.canUpdate?.(next)) {
          for (const update of updates) update.commit()
          modelExtension.update(next, assets)
        } else {
          next?.onInit(core)
          modelExtension?.dispose()
          modelExtension = next
          for (const update of updates) update.commit()
          for (const asset of assets) next?.attach(asset)
        }
        for (const asset of assets) core.registerModel(asset)
        for (const asset of assets) glass.register(asset)
        core.shadows.invalidate?.({ includeFar: updates.length > 0 })
        if (updates.length) {
          const report = refreshFormalBounds(model)
          core.setBounds(report.focusBounds, report.loadedBounds)
          core.shadows.updateBounds(core.bounds, core.worldBounds)
          core.shadows.invalidate?.()
          core.recordBounds()
        }
        if (updates.length && outline) {
          const ids = outline.placementIds
          outline.dispose()
          outline = createFormalOutline(model, ids, core.camera)
          core.scene.add(outline.root)
        }
      } }
      core.draw()
      void core.finishDeferredDraw(core.signal).catch(() => {})
      return true
    },
    setImageAdjustments(settings) {
      if (core.signal.aborted) return
      imageSettings = settings
      if (core.renderer.getContext().isContextLost()) return
      adjustments.configure(settings)
      core.draw()
    },
    setEnvironment: core.setEnvironment,
    setCamera(preset) {
      interruptInteraction('camera-change')
      core.setCamera(preset)
    },
    async focus() {
      if (core.bounds.isEmpty()) throw new Error('当前容器没有可取景的工程主体。')
      interruptInteraction('viewport-operation')
      return core.focus()
    },
    setInteraction,
    interruptInteraction,
    applySelection,
    canSelect(placementIds) {
      if (core.signal.aborted || !interactive || core.renderer.getContext().isContextLost() ||
          !core.canvas.clientWidth || !core.canvas.clientHeight) return false
      const candidate = createFormalOutline(model, placementIds, core.camera)
      candidate.dispose()
      return candidate.placementIds.length > 0
    },
    dispose: core.dispose,
  }
}
