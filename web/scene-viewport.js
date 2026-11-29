import { Box3, Group, MathUtils, Raycaster, Vector2, Vector3 } from 'three'
import { createViewportCore, disposeModel, nextFrame, parseGlb } from './viewport-core.js'
import { createSceneImageAdjustments } from './scene-image-adjustments.js'
import { loadFormalModels } from './formal-scene-models.js'
import { createFormalVegetation } from './formal-vegetation.js'
import { tagGltfPrimitiveIdentities } from './gltf-primitive-identity.js'
export { createBufferLoader } from './formal-scene-downloads.js'
import { createFormalTerrain } from './formal-scene-terrain.js'
import { createFormalOutline, placementAt } from './formal-scene-selection.js'

// 正式场景入口：在视口内核上装配正式地形、合批模型的渐进首帧加载、植被覆盖、图像后处理与模型拾取。
// 模型逐批入画，主体首帧提交后才放行交互，其余批次在后台继续。
export function createSceneContainerInstance(host, run, onContextLost) {
  const { baseline } = run
  let model
  let terrain
  let backgroundFrame
  let interactive = false
  let pointerStart
  let outline
  let outlineFrame = 0
  let forest
  let adjustments
  let imageSettings = run.imageAdjustments
  const loadedBounds = new Box3()
  const forestAssets = new Set(run.geometries.filter(row => row.vegetationEnabled).map(row => row.assetKey))

  const imageAdjustments = {
    onInit({ renderer, draw }) {
      adjustments = createSceneImageAdjustments(renderer, draw, run.onImageAdjustmentsIssue)
      adjustments.configure(imageSettings)
    },
    render: (scene, camera) => adjustments.render(scene, camera),
    onResize: () => adjustments.resize(),
    onContextLost: () => adjustments.dispose(),
    onContextRestored: () => adjustments.configure(imageSettings),
    dispose: () => adjustments.dispose(),
  }

  const terrainExtension = {
    // 地形弯曲随镜头高度启停；弯曲后阴影相机改为覆盖弯曲的模型。
    beforeDraw(frame) {
      if (!terrain) return
      const bend = String(terrain.update(core.camera.position.y))
      if (core.canvas.dataset.terrainBend !== bend) {
        core.canvas.dataset.terrainBend = bend
        core.lighting.invalidateShadow()
      }
      if (core.lighting.castsShadow) frame.lightTarget = terrain.shadowTarget(core.controls.target, core.bounds)
    },
    dispose() { terrain?.dispose() },
  }

  const selection = {
    beforeDraw() { outline?.beforeDraw(terrain?.bend()) },
    afterDraw() { outlineFrame++ },
    dispose() { outline?.dispose() },
  }

  const vegetation = forestAssets.size && {
    onInit(core) {
      forest = createFormalVegetation({
        inputs: run.vegetationInputs, surfacePresets: run.surfacePresets, vegetationRenderer: run.vegetationRenderer,
        signal: core.signal, scene: core.scene, renderer: core.renderer, camera: core.camera, draw: core.draw,
        report: message => run.onVegetationIssue?.(message),
        options: () => ({
          sunLight: core.lighting.sun, wind: () => core.wind, terrainBend: () => terrain?.bend() ?? null,
          treeShadow: { castTiers: core.lighting.castsShadow ? [0] : [],
            receiveTiers: core.environment?.shadow?.canvasEnabled && core.environment.shadow.modelReceiveShadow ? [0, 1] : [] },
        }),
      })
    },
    // 森林覆盖在上下文恢复后自行重建；主体出图后丢失上下文时等待恢复，而不是中断本格。
    survivesContextLoss: () => interactive,
    canDraw: () => forest.canDraw(),
    beforeDraw: frame => forest.beforeDraw(frame.sunFrame),
    afterDraw: () => forest.afterDraw(),
    onEnvironmentChanged: (environment, core) => forest.configureFog(environment?.fog,
      environment?.lighting?.enabled ? core.lighting.sunFrame : null),
    onCameraChange: draw => forest.drawOnCameraChange(draw),
  }

  function startPick(event) {
    pointerStart = interactive && core.controls.enabled && event.button === 0
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined
  }

  function selectPick(event) {
    const start = pointerStart
    if (start?.id !== event.pointerId || event.button !== 0) return
    pointerStart = undefined
    if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4 || !model) return
    const rect = core.canvas.getBoundingClientRect()
    const ray = new Raycaster()
    ray.setFromCamera(new Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2), core.camera)
    const hit = ray.intersectObject(model).find(row => row.object.userData.placements &&
      !(core.canvas.dataset.terrainBend === 'true' && row.object.userData.formalTerrain))
    if (!hit) return run.onClearPick?.()
    const place = placementAt(hit.object, hit.instanceId)
    if (place) run.onPick({ name: place.name, placementId: place.placementId, modelId: place.modelId,
      versionId: place.versionId, meshName: hit.object.name })
  }

  function cancelPick() { pointerStart = undefined }
  const picking = run.onPick && {
    onInit({ canvas }) {
      canvas.addEventListener('pointerdown', startPick)
      canvas.addEventListener('pointerup', selectPick)
      canvas.addEventListener('pointercancel', cancelPick)
    },
    onContextLost: cancelPick,
    dispose() {
      core.canvas.removeEventListener('pointerdown', startPick)
      core.canvas.removeEventListener('pointerup', selectPick)
      core.canvas.removeEventListener('pointercancel', cancelPick)
    },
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
    try { core.draw() }
    finally { for (const reset of restore) reset() }
    return witness
  }

  async function attachFormalAsset(asset, report, terrainMeshes, signal) {
    core.registerModel(asset)
    if (terrain) terrain.attach(asset)
    else if (run.terrain && terrainMeshes) {
      const center = new Box3().setFromObject(asset).getCenter(new Vector3())
      terrain = createFormalTerrain(model, run.terrain, center)
      if (outline) terrain.styleOutline(outline.material)
    }
    // 裁剪范围覆盖全部已入画模型（含远景地形），取景范围只含主体。
    loadedBounds.expandByObject(asset)
    core.setBounds(report.focusBounds.isEmpty() ? loadedBounds : report.focusBounds, loadedBounds)
    const { canvas } = core
    canvas.dataset.mountedCount = String(report.count)
    canvas.dataset.terrainMeshes = String(report.terrainMeshes)
    if (core.bounds.isEmpty() || !Number.isFinite(core.sphere.radius) || core.sphere.radius <= 0) return false

    core.recordBounds()
    const notifyTerrain = () => {
      if (asset.userData.vegetationBound && forestAssets.has(asset.userData.assetKey)) void forest.attach({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId,
      })
      if (terrainMeshes) run.onTerrainMounted?.({
        root: asset, modelId: asset.userData.modelId, versionId: asset.userData.versionId,
        scene: core.scene, renderer: core.renderer, camera: core.camera, signal: core.signal, draw: core.draw,
      })
    }
    if (interactive) {
      notifyTerrain()
      backgroundFrame ??= nextFrame(signal).then(() => {
        core.shadows.updateBounds(core.bounds)
        core.lighting.invalidateShadow()
        core.draw()
      }).finally(() => { backgroundFrame = undefined })
      await backgroundFrame
      return true
    }
    if (core.autoFrame) core.frameBounds()
    core.clouds.configure(core.cloudConfig, core.sphere.center)
    core.shadows.updateBounds(core.bounds)
    core.lighting.invalidateShadow()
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
    model = new Group()
    core.placement.add(model)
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

  function frameOutline(outline) {
    const bend = terrain?.bend()
    const bounds = outline.bounds(bend)
    core.frameBounds(bounds)
    terrain?.update(core.camera.position.y)
    const adjusted = terrain?.bend()
    if (Boolean(adjusted) === Boolean(bend)) return bounds

    // 聚焦可能越过地形弯曲的高度阈值，按落位后的世界包围盒重新取景。
    const adjustedBounds = outline.bounds(adjusted)
    core.frameBounds(adjustedBounds)
    terrain.update(core.camera.position.y)
    if (Boolean(terrain.bend()) === Boolean(adjusted)) return adjustedBounds
    bounds.union(adjustedBounds)
    core.frameBounds(bounds)
    return bounds
  }

  function currentCamera() {
    return { position: core.camera.position.toArray(), target: core.controls.target.toArray() }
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
    if (next && terrain) terrain.styleOutline(next.material)
    previous?.root.removeFromParent()
    outline = next
    if (next) core.scene.add(next.root)
    const before = outlineFrame
    const previousCamera = action === 'focus' ? currentCamera() : undefined
    let focusedBounds, focusedCamera
    try {
      if (previousCamera) {
        focusedBounds = frameOutline(next)
        focusedCamera = currentCamera()
      }
      core.draw()
      await core.finishDeferredDraw(signal)
      signal.throwIfAborted()
      if (outlineFrame === before || gl.isContextLost() || !core.canvas.clientWidth || !core.canvas.clientHeight) {
        throw new Error('目标视口尚未提交操作后的画面。')
      }
      if (focusedBounds && (!core.boundsInView(next.bounds(terrain?.bend())) ||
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
    verticalFov: 45, logarithmicDepthBuffer: true, autoFrame: Boolean(run.autoFrame),
    // 远景地形弯曲后伸出裁剪球，远裁剪面保底覆盖它。
    minFar: run.terrain ? 45000 : 0,
    mountModel: mountFormalModels, frameDistance: frameFormalDistance,
    extensions: [imageAdjustments, terrainExtension, selection, vegetation, picking].filter(Boolean),
  })
  core.controls.enabled = false

  return {
    mount: core.mount,
    setImageAdjustments(settings) {
      if (core.signal.aborted) return
      imageSettings = settings
      if (core.renderer.getContext().isContextLost()) return
      adjustments.configure(settings)
      core.draw()
    },
    setEnvironment: core.setEnvironment,
    setCamera: core.setCamera,
    focus: core.focus,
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
