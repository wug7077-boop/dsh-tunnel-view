const viewportModule = '/twin/formal-scene/assets/seedthree-viewport.js'

// Keep forest generation off the critical GLB parse and first-draw path.
export function createFormalVegetation({ inputs, signal, camera, renderer, scene, draw, options, report,
  load = () => import(viewportModule) }) {
  const covers = []
  const queue = []
  const canvas = renderer.domElement
  let frame
  let runtime
  let runtimePromise
  let lastEvidence = -Infinity
  let cameraDrawPending = false
  let retryingDraw = false
  let stopped = false
  const message = error => report(error instanceof Error ? error.message : String(error))

  function clear() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    queue.length = 0
    for (const { cover } of covers.splice(0)) cover.dispose()
  }

  function schedule() {
    if (frame !== undefined || stopped || signal.aborted || renderer.getContext().isContextLost()) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      if (signal.aborted || renderer.getContext().isContextLost()) return
      const binding = queue.shift()
      if (binding) {
        try {
          const cover = runtime.mountSeedthreeCover({ mesh: binding.mesh, config: binding.config, scene, renderer, ...options() })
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
  canvas.addEventListener('webglcontextrestored', schedule, { signal })
  signal.addEventListener('abort', clear, { once: true })

  return {
    drawOnCameraChange() {
      // A queued mount can fail without drawing. Hidden slots may not receive a refresh.
      cameraDrawPending = frame !== undefined && covers.length > 0 && !canvas.ownerDocument.hidden
        && canvas.clientWidth > 0 && canvas.clientHeight > 0
      if (!cameraDrawPending) draw()
    },
    async attach({ root, modelId, versionId }) {
      const input = inputs[modelId + '/' + versionId]
      if (!input || signal.aborted || stopped) return
      const bound = new Set(input.meshes.map(row => row.presetId))
      if (!input.presets.some(row => row.config.enabled && bound.has(row.id))) return
      try {
        runtimePromise ??= load()
        runtime = await runtimePromise
        if (signal.aborted || stopped) return
        const { bindings, diagnostics } = runtime.resolveSeedthreeBindings(root, input, { modelId, versionId })
        diagnostics.forEach(report)
        const enabled = bindings.filter(row => row.config.enabled)
        queue.push(...runtime.prioritizeSeedthreeBindings(enabled, camera))
        if (queue.length) schedule()
      } catch (error) {
        if (!signal.aborted) message(error)
      }
    },
    beforeDraw(sunFrame) {
      for (const { cover } of covers) cover.update(camera, sunFrame)
    },
    afterDraw() {
      if (!covers.length || performance.now() - lastEvidence < 200) return
      lastEvidence = performance.now()
      canvas.dataset.vegetation = JSON.stringify({
        queued: queue.length,
        covers: covers.map(({ meshNodeId, cover }) => ({ meshNodeId, ...cover.stats() })),
      })
    },
  }
}
