// Runs in the measured document. The old R3F store lookup is derived from
// febf821b4 .scratch/forest-model-performance/find-runtime.js.
export function installProbe() {
  if (location.pathname.endsWith('/scene-overview')) {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(
      '.formal-viewport { position:fixed !important; inset:0 !important; width:1424px !important; height:805px !important; flex:none !important; z-index:2; }',
    )
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
  }
  const contexts = new Map()
  const resources = ['Buffer', 'Texture', 'Program', 'Framebuffer', 'Renderbuffer', 'VertexArray']
  const counts = (gl) => {
    if (!contexts.has(gl)) contexts.set(gl, { created: 0, deleted: 0, live: new WeakSet() })
    return contexts.get(gl)
  }
  for (const prototype of [
    globalThis.WebGLRenderingContext?.prototype,
    globalThis.WebGL2RenderingContext?.prototype,
  ]) {
    if (!prototype) continue
    for (const type of resources) {
      for (const operation of ['create', 'delete']) {
        const key = operation + type
        const original = prototype[key]
        if (!original) continue
        prototype[key] = function (...args) {
          const result = original.apply(this, args)
          const state = counts(this)
          if (operation === 'create' && result) {
            state.created++
            state.live.add(result)
          } else if (operation === 'delete' && args[0] && state.live.delete(args[0])) state.deleted++
          return result
        }
      }
    }
  }
  function legacyStore(canvas) {
    if (canvas.__ac4Store) return canvas.__ac4Store
    let fiber = canvas[Object.keys(canvas).find((key) => key.startsWith('__reactFiber'))]
    const seen = new WeakSet()
    let remaining = 15000
    function find(value, depth) {
      if (
        !value ||
        (typeof value !== 'object' && typeof value !== 'function') ||
        seen.has(value) ||
        remaining-- <= 0 ||
        depth < 0
      )
        return
      seen.add(value)
      if (typeof value.getState === 'function' && value.getState()?.gl?.domElement === canvas) return value
      if (ArrayBuffer.isView(value) || value instanceof Node) return
      for (const key of Object.keys(value)) {
        if (
          ['parent', 'children', 'return', 'child', 'sibling', 'alternate', '_owner', '_debugOwner'].includes(
            key,
          )
        )
          continue
        const found = find(value[key], depth - 1)
        if (found) return found
      }
    }
    for (let i = 0; fiber && i < 32; fiber = fiber.return, i++) {
      for (let hook = fiber.memoizedState, j = 0; hook && j < 40; hook = hook.next, j++) {
        const store = find(hook.memoizedState, 5)
        if (store) return (canvas.__ac4Store = store)
      }
      const store = find(fiber.memoizedProps, 5)
      if (store) return (canvas.__ac4Store = store)
    }
  }
  const gpuName = (gl) => {
    const ext = gl.getExtension('WEBGL_debug_renderer_info')
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null
  }
  function views() {
    const rows = []
    for (const [gl] of contexts) {
      const c = gl.canvas
      if (!c.isConnected || !c.clientWidth || gl.isContextLost()) continue
      const part = c.closest('.formal-part')
      const state = part ? null : legacyStore(c)?.getState()
      if (!part && !state) continue
      let terrain = 0,
        mesh = 0,
        covers = 0
      if (state)
        state.scene.traverse((o) => {
          if (o.isMesh) mesh++
          if (o.isMesh && /Wutong_Terrain/i.test(o.name)) terrain++
          if (o.name === 'SeedthreeCover') covers++
        })
      const position = state?.camera.position.toArray() ?? JSON.parse(c.dataset.cameraPosition || 'null')
      const target = state?.controls?.target?.toArray() ?? JSON.parse(c.dataset.cameraTarget || 'null')
      const triangles = state?.gl.info.render.triangles ?? Number(c.dataset.triangles)
      c.dataset.ac4Canvas = String(rows.length)
      rows.push({
        canvas: rows.length,
        width: c.width,
        height: c.height,
        cssWidth: c.clientWidth,
        cssHeight: c.clientHeight,
        renderer: gpuName(gl),
        position,
        target,
        triangles,
        direction: state?.camera.getWorldDirection(state.camera.position.clone()).toArray(),
        slot: part?.dataset.slot,
        container: part?.dataset.container,
        state: part?.dataset.state,
        mounted: state ? mesh : Number(c.dataset.mountedCount),
        terrain: state ? terrain : Number(c.dataset.terrainMeshes),
        coverObjects: state ? covers : null,
        dataset: { ...c.dataset },
      })
    }
    return rows
  }
  let frameTimes = [],
    inputTimes = [],
    collecting = false
  const input = (event) => {
    if (collecting && event.isTrusted && event.buttons === 1) inputTimes.push(performance.now())
  }
  addEventListener('pointermove', input, true)
  function tick(now) {
    if (collecting) {
      frameTimes.push(now)
      requestAnimationFrame(tick)
    }
  }
  const resourcesNow = () =>
    [...contexts].map(([gl, s]) => ({
      created: s.created,
      deleted: s.deleted,
      attached: gl.canvas.isConnected,
      lost: gl.isContextLost(),
    }))
  window.__ac4 = {
    views,
    resourcesNow,
    start() {
      collecting = true
      frameTimes = []
      inputTimes = []
      requestAnimationFrame(tick)
    },
    stop() {
      collecting = false
      return { frameTimes, inputTimes }
    },
    coverage() {
      // The candidate adapter must report only attached/drawn instances.
      if (typeof window.ac4ReadCoverage === 'function') return window.ac4ReadCoverage()
      const multi = window.__SEEDTHREE_MULTI__ || {}
      if (!Object.keys(multi).length) return []
      // Render-list witnesses avoid accepting merely allocated LOD buckets.
      // The renderer attaches covers to the scene, not to their terrain mesh.
      // Match only unambiguous streamer slot totals to the legacy debug rows.
      const bySlots = new Map()
      for (const [gl] of contexts) {
        if (!gl.canvas.isConnected) continue
        const state = legacyStore(gl.canvas)?.getState()
        if (!state) continue
        const byLayer = new Map()
        state.scene.traverse((root) => {
          if (root.name !== 'SeedthreeCover' || !root.userData.streamers) return
          const slots = root.userData.streamers.reduce((n, streamer) => n + streamer.slotCount, 0)
          const draws = { near: 0, far: 0 }
          bySlots.set(slots, bySlots.has(slots) ? null : draws)
          const layers = root.userData.layers ?? []
          if (layers.length === 3) {
            byLayer.set(layers[0].group, { draws, tier: 'near' })
            byLayer.set(layers[2].group, { draws, tier: 'far' })
          }
        })
        const list = state.gl.renderLists.get(state.scene, 0)
        for (const item of [...list.opaque, ...list.transparent, ...(list.transmissive ?? [])]) {
          if (!item.object.isInstancedMesh || !item.object.count) continue
          let ancestor = item.object
          while (ancestor && !byLayer.has(ancestor)) ancestor = ancestor.parent
          const owner = byLayer.get(ancestor)
          if (owner) owner.draws[owner.tier] += item.object.count
        }
      }
      const quality = Object.values(window.__SEEDTHREE_FAR_CARD__ || {})
      return Object.entries(multi).map(([mesh, row]) => ({
        mesh,
        slots: row.slots,
        near: row.frame?.tiers?.[0],
        far: row.frame?.tiers?.[2],
        pending: row.frame?.pending,
        built: row.frame?.built,
        species: row.species,
        nearDrawn: bySlots.get(row.slots)?.near ?? null,
        farDrawn: bySlots.get(row.slots)?.far ?? null,
        quality: quality.find((q) => q.mesh === mesh)?.effective ?? null,
      }))
    },
    watchRelease() {
      const before = resourcesNow()
      addEventListener(
        'pagehide',
        () => sessionStorage.setItem('ac4-release', JSON.stringify({ before, after: resourcesNow() })),
        { once: true },
      )
    },
  }
}
