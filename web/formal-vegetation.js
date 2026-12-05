// Keep forest generation off the critical GLB parse and first-draw path.
export function createFormalVegetation({ inputs, surfacePresets = [], vegetationRenderer, signal, camera, renderer, scene, draw, options, report,
  load = moduleUrl => import(moduleUrl) }) {
  const covers = []
  const queue = []
  const canvas = renderer.domElement
  const gl = renderer.getContext()
  let loadingModels = true
  const frameFences = []
  let frameLimit = 1
  let forestReady = false
  let frame
  let runtime
  let runtimePromise
  let fog
  let fogSun
  let farShadow = null
  let pushedFarShadow = false
  let lastFarShadowKey = ''
  let lastFarShadowTexture = null
  let lastFarShadowFallback = null
  let lastEvidence = -Infinity
  let cameraDrawPending = false
  let retryingDraw = false
  let stopped = false
  let descriptorIssue
  const message = error => report(error instanceof Error ? error.message : String(error))

  function compatibleDescriptor() {
    if (!vegetationRenderer) return false
    if (vegetationRenderer.apiMajor !== 1 || typeof vegetationRenderer.moduleUrl !== 'string'
        || !vegetationRenderer.moduleUrl || typeof vegetationRenderer.version !== 'string'
        || typeof vegetationRenderer.textureRoot !== 'string') {
      descriptorIssue ??= '植被渲染模块版本或地址不兼容。'
      report(descriptorIssue)
      return false
    }
    return true
  }

  function releaseOldestFrame() {
    const fence = frameFences.shift()
    if (!gl.isContextLost()) gl.deleteSync(fence)
  }

  function farShadowKeyOf(snapshot) {
    if (!snapshot) return 'null'
    const rawMatrix = snapshot.matrix?.elements ?? snapshot.matrix
    let matKey = ''
    if (rawMatrix && rawMatrix.length === 16) {
      for (let i = 0; i < 16; i++) matKey += (i ? ',' : '') + rawMatrix[i]
    }
    const sun = snapshot.sunDirection
    const sunKey = sun && sun.length === 3 ? `${sun[0]},${sun[1]},${sun[2]}` : ''
    const ox = snapshot.tileOffset?.[0] ?? ''
    const oy = snapshot.tileOffset?.[1] ?? ''
    return [
      snapshot.ready ? 1 : 0,
      snapshot.version ?? '',
      snapshot.strength ?? '',
      snapshot.depthBias ?? '',
      snapshot.normalBias ?? '',
      snapshot.radiusTexels ?? '',
      snapshot.edgeFade ?? '',
      ox,
      oy,
      snapshot.tileScale ?? '',
      snapshot.tileSize ?? '',
      snapshot.reversedDepth === undefined ? 'auto' : (snapshot.reversedDepth ? '1' : '0'),
      snapshot.texture?.compareFunction ?? '',
      snapshot.fallbackTexture?.compareFunction ?? '',
      sunKey,
      matKey,
    ].join('|')
  }

  function resetFarShadowCache() {
    farShadow = null
    pushedFarShadow = false
    lastFarShadowKey = ''
    lastFarShadowTexture = null
    lastFarShadowFallback = null
  }

  function resetFrames() {
    while (frameFences.length) releaseOldestFrame()
    frameLimit = 1
    forestReady = false
    lastEvidence = -Infinity
  }

  function clear() {
    resetFrames()
    resetFarShadowCache()
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    queue.length = 0
    for (const { cover } of covers.splice(0)) cover.dispose()
    runtime?.setSeedthreeMountainFog?.(renderer, null, null)
    runtime?.setSeedthreeFarShadow?.(renderer, null, { dispose: true })
    runtime = undefined
  }

  function schedule() {
    if (frame !== undefined || stopped || signal.aborted || renderer.getContext().isContextLost()) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      if (signal.aborted || renderer.getContext().isContextLost()) return
      const binding = queue.shift()
      if (binding) {
        try {
          const cover = runtime.mountSeedthreeCover({ mesh: binding.mesh, config: binding.config,
            presetId: binding.presetId, surfacePreset: binding.surfacePreset, scene, renderer,
            ...options(), assetBase: vegetationRenderer.textureRoot })
          covers.push({ meshNodeId: binding.meshNodeId, cover })
        } catch (error) { message(error) }
      }
      if (covers.length) {
        try {
          draw()
          cameraDrawPending = false
          retryingDraw = false
        } catch (error) {
          if (renderer.getContext().isContextLost()) return
          if (retryingDraw) {
            stopped = true
            clear()
            canvas.dataset.vegetation = JSON.stringify({ queued: 0, covers: [], error: String(error) })
            message(error)
            if (cameraDrawPending) {
              // Finish the deferred camera draw with the failed covers removed.
              cameraDrawPending = false
              try { draw() } catch (sceneError) { message(sceneError) }
            }
            return
          }
          retryingDraw = true
        }
      }
      if (queue.length || covers.length) schedule()
    })
  }
  canvas.addEventListener('webglcontextlost', () => {
    resetFrames()
    resetFarShadowCache()
    runtime?.setSeedthreeFarShadow?.(renderer, null, { dispose: true })
  }, { signal })
  canvas.addEventListener('webglcontextrestored', schedule, { signal })
  signal.addEventListener('abort', clear, { once: true })

  return {
    configureFog(nextFog, sunFrame) {
      fog = nextFog
      fogSun = sunFrame
      runtime?.setSeedthreeMountainFog?.(renderer, fog, fogSun)
    },
    configureShadow(treeShadow) {
      for (const { cover } of covers) cover.setTreeShadow?.(treeShadow)
    },
    configureFarShadow(snapshot) {
      farShadow = snapshot ?? null
      if (!runtime?.setSeedthreeFarShadow) return
      const nextKey = farShadowKeyOf(farShadow)
      const nextTexture = farShadow?.texture ?? null
      const nextFallback = farShadow?.fallbackTexture ?? null
      if (
        pushedFarShadow
        && nextKey === lastFarShadowKey
        && nextTexture === lastFarShadowTexture
        && nextFallback === lastFarShadowFallback
      ) {
        return
      }
      pushedFarShadow = true
      lastFarShadowKey = nextKey
      lastFarShadowTexture = nextTexture
      lastFarShadowFallback = nextFallback
      runtime.setSeedthreeFarShadow(renderer, farShadow)
    },
    drawOnCameraChange() {
      // A queued mount can fail without drawing. Hidden slots may not receive a refresh.
      cameraDrawPending = frame !== undefined && covers.length > 0 && !canvas.ownerDocument.hidden
        && canvas.clientWidth > 0 && canvas.clientHeight > 0
      if (!cameraDrawPending) draw()
    },
    async attach({ root, modelId, versionId, assetSource = 'assets' }) {
      const input = inputs[assetSource + ':' + modelId + '/' + versionId]
      if (!input || signal.aborted || stopped || !compatibleDescriptor()) return
      const assetKey = root?.userData?.assetKey
      if (typeof assetKey === 'string' && assetKey && input.sha256 !== assetKey) {
        report('植被绑定引用的模型摘要与当前资产不一致。')
        return
      }
      const bound = new Set(input.meshes.map(row => row.presetId))
      if (!input.presets.some(row => row.config.enabled && bound.has(row.id))) return
      try {
        runtimePromise ??= load(vegetationRenderer.moduleUrl)
        const module = await runtimePromise
        if (signal.aborted || stopped) return
        if ((module.apiMajor !== undefined && module.apiMajor !== vegetationRenderer.apiMajor)
            || (module.version !== undefined && module.version !== vegetationRenderer.version)) {
          descriptorIssue ??= '植被渲染模块版本与正式场景不匹配。'
          report(descriptorIssue)
          return
        }
        if (!runtime) {
          module.setSeedthreeMountainFog?.(renderer, fog, fogSun)
          if (module.setSeedthreeFarShadow) {
            pushedFarShadow = true
            lastFarShadowKey = farShadowKeyOf(farShadow)
            lastFarShadowTexture = farShadow?.texture ?? null
            lastFarShadowFallback = farShadow?.fallbackTexture ?? null
            module.setSeedthreeFarShadow(renderer, farShadow)
          }
          runtime = module
        }
        const { bindings, diagnostics } = runtime.resolveSeedthreeBindings(root, input, { modelId, versionId })
        diagnostics.forEach(report)
        const enabled = bindings.filter(row => row.config.enabled)
        const resolvedSurfacePresets = Array.isArray(input.surfacePresets) ? input.surfacePresets : surfacePresets
        queue.push(...runtime.prioritizeSeedthreeBindings(enabled, camera).map(binding => {
          const surfacePresetId = binding.config?.surface?.presetId
          return {
            ...binding,
            presetId: binding.presetId,
            surfacePreset: resolvedSurfacePresets.find(preset => preset.id === surfacePresetId) ?? null,
          }
        }))
        if (queue.length) {
          forestReady = false
          schedule()
        }
      } catch (error) {
        if (!signal.aborted) message(error)
      }
    },
    finishLoadingModels() { loadingModels = false },
    canDraw() {
      while (frameFences.length) {
        if (gl.clientWaitSync(frameFences[0], 0, 0) === gl.TIMEOUT_EXPIRED) break
        releaseOldestFrame()
      }
      return !gl.isContextLost() && frameFences.length < frameLimit
    },
    beforeDraw(sunFrame) {
      for (const { cover } of covers) cover.update(camera, sunFrame)
    },
    afterDraw() {
      if (!covers.length) return
      const now = performance.now()
      if (now - lastEvidence >= 200) {
        lastEvidence = now
        const current = covers.map(({ meshNodeId, cover }) => ({ meshNodeId, ...cover.stats() }))
        forestReady = !loadingModels && !queue.length && current.every(row => row.pending === 0)
          && current.some(row => row.slots > 0 && Object.values(row.firstDrawMs ?? {}).some(ms => ms != null))
        canvas.dataset.vegetation = JSON.stringify({ queued: queue.length, covers: current })
      }
      if (!gl.fenceSync || gl.isContextLost()) return
      // 模型装载和透射遍各自占一帧。森林稳定后允许 CPU 准备下一帧，同时限制积压的旧镜头。
      if (loadingModels || renderer.renderLists.get(scene, 0).transmissive.length) frameLimit = 1
      else if (forestReady) frameLimit = 2
      else return
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      if (fence) {
        frameFences.push(fence)
        gl.flush()
      }
    },
  }
}
