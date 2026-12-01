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
  let firstLegacyFrameMs = null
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
      // Legacy batches share the same groupState on every rendered child mesh.
      const placementGroups = new Set()
      let independentPlacements = 0
      if (state)
        state.scene.traverse((o) => {
          if (o.parent?.name === 'scene-instance-ready' && Array.isArray(o.userData.__twinGlbAnimations))
            independentPlacements++
          if (o.isInstancedMesh && o.userData._instancedGroupState)
            placementGroups.add(o.userData._instancedGroupState)
          if (o.isMesh) mesh++
          if (o.isMesh && /Wutong_Terrain/i.test(o.name)) terrain++
          if (o.name === 'SeedthreeCover') covers++
        })
      if (state && firstLegacyFrameMs == null)
        firstLegacyFrameMs = window.__TWIN_LOAD_DIAGNOSTICS__?.summary()?.firstFrameT ?? null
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
        optics: state
          ? {
              fov: state.camera.fov,
              near: state.camera.near,
              far: state.camera.far,
              aspect: state.camera.aspect,
              dpr: state.gl.getPixelRatio(),
              toneMapping: state.gl.toneMapping,
              exposure: state.gl.toneMappingExposure,
              shadows: state.gl.shadowMap.enabled,
            }
          : {
              fov: c.dataset.verticalFov ? Number(c.dataset.verticalFov) : null,
              engine: c.dataset.engine,
              lighting: c.dataset.lighting,
              shadow: c.dataset.shadow,
              fog: c.dataset.fog,
              sky: c.dataset.sky,
            },
        placementParts: state ? { batches: placementGroups.size, independent: independentPlacements } : null,
        programFirstFrameMs: state
          ? firstLegacyFrameMs
          : c.dataset.firstFrameAt
            ? Number(c.dataset.firstFrameAt)
            : null,
        placements: state
          ? placementGroups.size || independentPlacements
            ? [...placementGroups].reduce((sum, g) => sum + g.instanceCount, independentPlacements)
            : null
          : c.dataset.mountedCount
            ? Number(c.dataset.mountedCount)
            : null,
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
    collecting = false,
    nextFrame = null
  const input = (event) => {
    if (collecting && event.isTrusted && event.buttons === 1) inputTimes.push(performance.now())
  }
  addEventListener('pointermove', input, true)
  function tick(now) {
    if (collecting) {
      frameTimes.push(now)
      nextFrame = requestAnimationFrame(tick)
    }
  }
  const resourcesNow = () =>
    [...contexts].map(([gl, s]) => ({
      created: s.created,
      deleted: s.deleted,
      attached: gl.canvas.isConnected,
      lost: gl.isContextLost(),
    }))
  // Watch the legacy renderer's colour callback. Layer membership is set by
  // SeedthreeStreamer. Neither a populated bucket nor a queued draw is sufficient.
  const layerWitnesses = new WeakMap()
  const watching = new WeakSet()
  function witnessLayer(group) {
    let witness = layerWitnesses.get(group)
    if (!witness) {
      witness = { firstMs: null, instances: null }
      layerWitnesses.set(group, witness)
    }
    if (witness.firstMs !== null) return witness
    group.traverseVisible((object) => {
      if (!object.isInstancedMesh || !object.count || watching.has(object)) return
      watching.add(object)
      const original = object.onAfterRender
      object.onAfterRender = function (renderer, scene, camera, geometry, material, ...rest) {
        original.call(this, renderer, scene, camera, geometry, material, ...rest)
        if (!scene.overrideMaterial && material.colorWrite && object.count > 0) {
          if (witness.firstMs === null) {
            witness.firstMs = performance.now()
            witness.instances = object.count
          }
          object.onAfterRender = original
          watching.delete(object)
        }
      }
    })
    return witness
  }
  window.__ac4 = {
    views,
    resourcesNow,
    placementMembers(includeMatrices = false) {
      const members = [],
        seen = new Set()
      for (const [gl] of contexts) {
        const canvas = gl.canvas
        if (!canvas.isConnected || canvas.closest('.formal-part')) continue
        const state = legacyStore(canvas)?.getState()
        state?.scene.traverse((o) => {
          const group = o.userData._instancedGroupState
          if (!group || seen.has(group) || !(o.userData._instancedInstanceSlots instanceof Map)) return
          seen.add(group)
          for (const [key, index] of o.userData._instancedInstanceSlots) {
            const row = [key, group.anchors[index]?.toArray() ?? null]
            if (includeMatrices) row.push(group.placementMatrices[index]?.toArray() ?? null)
            members.push(row)
          }
        })
      }
      return members.sort((a, b) => a[0].localeCompare(b[0], 'en'))
    },
    start() {
      collecting = true
      frameTimes = []
      inputTimes = []
      nextFrame = requestAnimationFrame(tick)
    },
    stop() {
      collecting = false
      cancelAnimationFrame(nextFrame)
      return { frameTimes, inputTimes }
    },
    coverage() {
      // The candidate adapter must report only attached/drawn instances.
      if (typeof window.ac4ReadCoverage === 'function') return window.ac4ReadCoverage()
      const multi = window.__SEEDTHREE_MULTI__ || {}
      if (!Object.keys(multi).length) return []
      // The renderer attaches covers to the scene, not to their terrain mesh.
      // Match only unambiguous streamer slot totals to the legacy debug rows.
      const bySlots = new Map()
      for (const [gl] of contexts) {
        if (!gl.canvas.isConnected) continue
        const state = legacyStore(gl.canvas)?.getState()
        if (!state) continue
        state.scene.traverse((root) => {
          const streamers = root.userData.streamers
          if (root.name !== 'SeedthreeCover' || !streamers) return
          const slots = streamers.reduce((n, streamer) => n + streamer.slotCount, 0)
          const layers = root.userData.layers ?? []
          if (layers.length !== 3) return
          const tiers = streamers.map((s) => s.counts())
          const proof = {
            pending: streamers.reduce((n, s) => n + s.pendingCount, 0),
            built: streamers.reduce((n, s) => n + s.builtCount, 0),
            near: witnessLayer(layers[0].group),
            far: witnessLayer(layers[2].group),
            nearCount: tiers.reduce((n, t) => n + t.near, 0),
            farCount: tiers.reduce((n, t) => n + t.far, 0),
          }
          bySlots.set(slots, bySlots.has(slots) ? null : proof)
        })
      }
      const quality = Object.values(window.__SEEDTHREE_FAR_CARD__ || {})
      return Object.entries(multi).map(([mesh, row]) => ({
        mesh,
        slots: row.slots,
        near: bySlots.get(row.slots)?.nearCount ?? null,
        far: bySlots.get(row.slots)?.farCount ?? null,
        pending: bySlots.get(row.slots)?.pending ?? null,
        built: bySlots.get(row.slots)?.built ?? null,
        species: row.species,
        nearDrawn: bySlots.get(row.slots)?.near.instances ?? null,
        farDrawn: bySlots.get(row.slots)?.far.instances ?? null,
        drawDocumentMs: {
          near: bySlots.get(row.slots)?.near.firstMs ?? null,
          far: bySlots.get(row.slots)?.far.firstMs ?? null,
        },
        quality: quality.find((q) => q.mesh === mesh)?.effective ?? null,
      }))
    },
    watchRelease() {
      const armedAtMs = performance.now()
      const before = resourcesNow()
      addEventListener(
        'pagehide',
        () =>
          sessionStorage.setItem(
            'ac4-release',
            JSON.stringify({
              armedAtMs,
              pagehideMs: performance.now(),
              before,
              after: resourcesNow(),
            }),
          ),
        { once: true },
      )
    },
  }
}
