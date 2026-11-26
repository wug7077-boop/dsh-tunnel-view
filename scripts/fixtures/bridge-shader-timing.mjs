// Observe draws on the real formal canvas. Its host owns the queue and fences.
export function observeBridgeShader() {
  const bus = (window.__THREE_DEVTOOLS__ ??= new EventTarget())
  const state = (window.bridgeShaderTiming = { armed: false, frames: [], lost: false, captured: false })
  window.addEventListener(
    'webglcontextlost',
    (e) => {
      if (e.target.isConnected) state.lost = true
    },
    true,
  )
  bus.addEventListener('observe', ({ detail: renderer }) => {
    if (!renderer?.isWebGLRenderer) return
    const gl = renderer.getContext()
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
    const originalRender = renderer.render,
      originalDirect = renderer.renderBufferDirect
    const farObjects = new WeakMap()
    const awaiting = []
    let batch,
      current,
      completedFrames = 0,
      warmFrames = 0
    function endQuery() {
      if (current) gl.endQuery(ext.TIME_ELAPSED_EXT)
      current = null
    }
    function retire() {
      while (awaiting.length) {
        const next = awaiting[0]
        if (!next.queries.every((q) => gl.getQueryParameter(q.object, gl.QUERY_RESULT_AVAILABLE))) return
        const ms = {}
        const disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT)
        for (const q of next.queries) {
          ms[q.key] = (ms[q.key] ?? 0) + gl.getQueryParameter(q.object, gl.QUERY_RESULT) / 1e6
          gl.deleteQuery(q.object)
        }
        state.frames.push({
          number: next.number,
          counts: next.counts,
          ms,
          disjoint,
          targets: next.targets,
          triangles: next.triangles,
        })
        awaiting.shift()
      }
    }
    renderer.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
      if (batch) {
        if (!farObjects.has(object)) {
          let parent = object
          while (parent && parent.name !== 'S3Layer_LOD2') parent = parent.parent
          farObjects.set(object, !!parent)
        }
        const target = renderer.getRenderTarget()
        const pass = target ? 'offscreen' : 'main'
        const key = farObjects.get(object) ? pass + (material.colorWrite ? '/color' : '/depth') : null
        if ((current?.key ?? null) !== key) {
          endQuery()
          if (key) {
            current = { key, object: gl.createQuery() }
            batch.queries.push(current)
            gl.beginQuery(ext.TIME_ELAPSED_EXT, current.object)
          }
        }
        if (key) {
          const counts = (batch.counts[key] ??= { calls: 0, indices: 0 })
          counts.calls++
          counts.indices +=
            Math.min(
              geometry.index?.count ?? geometry.attributes.position.count,
              geometry.drawRange.count,
              group?.count ?? Infinity,
            ) * (object.count ?? 1)
          batch.targets[pass] ??= target
            ? {
                name: target.texture.name,
                width: target.width,
                height: target.height,
                samples: target.samples,
              }
            : { width: gl.canvas.width, height: gl.canvas.height, samples: gl.getParameter(gl.SAMPLES) }
        }
      }
      return originalDirect.call(this, camera, scene, geometry, material, object, group)
    }
    renderer.render = function (scene, camera) {
      if (!state.armed || !gl.canvas.isConnected || renderer.getRenderTarget())
        return originalRender.call(this, scene, camera)
      retire()
      if (!ext) {
        state.error = 'Missing EXT_disjoint_timer_query_webgl2'
        return originalRender.call(this, scene, camera)
      }
      if (warmFrames++ < 2 || completedFrames === 3) return originalRender.call(this, scene, camera)
      batch = { number: completedFrames + 1, queries: [], counts: {}, targets: {} }
      try {
        return originalRender.call(this, scene, camera)
      } finally {
        endQuery()
        batch.triangles = renderer.info.render.triangles
        awaiting.push(batch)
        batch = null
        if (++completedFrames === 3) {
          // Capture the actual drawing buffer immediately after the last measured color pass.
          // This runs after its last timer and before browser compositing/automatic framebuffer clearing.
          window.bridgeShaderFrame = gl.canvas.toDataURL('image/png')
          state.captured = true
        }
      }
    }
  })
}
