// Observe draw commands and the published material globals. Forward every command unchanged.
export function observeFormalBridge() {
  const bus = (window.__THREE_DEVTOOLS__ ??= new EventTarget())
  const state = { forest: {}, bridge: {}, frames: 0, sun: null, contexts: [] }
  window.formalBridgeWitness = state
  window.formalBridgeTextures = {}
  window.addEventListener(
    'webglcontextlost',
    (event) => {
      state.contexts.push({ time: performance.now(), connected: event.target.isConnected })
      console.debug('FORMAL_BRIDGE_LOST', event.target.isConnected)
    },
    true,
  )
  const roots = new WeakMap(),
    bindings = new WeakMap()
  const vector = (v) => v?.toArray?.() ?? v ?? null
  bus.addEventListener('observe', (event) => {
    const renderer = event.detail
    if (!renderer?.isWebGLRenderer) return
    const gl = renderer.getContext()
    const nativeRender = renderer.render,
      nativeDirect = renderer.renderBufferDirect
    let main = false,
      camera,
      current
    for (const name of ['drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced']) {
      const original = gl[name]
      gl[name] = function (...args) {
        const result = original.apply(this, args)
        if (current) {
          const n = name.startsWith('drawElements') ? args[1] : args[2]
          const instances = name.endsWith('Instanced') ? args.at(-1) : 1
          if (n && instances) {
            current.calls++
            current.indices += n * instances
            current.last = performance.now()
          }
        }
        return result
      }
    }
    renderer.render = function (scene, activeCamera) {
      const outer = main,
        previous = camera
      camera = activeCamera
      main = gl.canvas.isConnected && !renderer.getRenderTarget()
      if (main) {
        state.frames++
        const items = scene.children.filter((o) => o.name === 'SeedthreeCover')
        const rows = JSON.parse(gl.canvas.dataset.vegetation || '{"covers":[]}').covers
        rows.forEach((row, i) => {
          if (items[i]) bindings.set(items[i], row.meshNodeId)
        })
      }
      try {
        return nativeRender.call(this, scene, activeCamera)
      } finally {
        main = outer
        camera = previous
      }
    }
    renderer.renderBufferDirect = function (drawCamera, scene, geometry, material, object, group) {
      let entry
      if (
        main &&
        !renderer.getRenderTarget() &&
        material.colorWrite &&
        Math.abs(camera.position.x + 240) < 0.02
      ) {
        const placement = object.userData?.placements?.[0]
        if ([9770, 9773].includes(placement?.modelId)) {
          entry = state.bridge[placement.modelId] ??= { calls: 0, indices: 0, name: placement.name }
        } else if (object.isInstancedMesh && object.count) {
          if (!roots.has(object)) {
            let p = object,
              tier = null,
              cover = null
            while (p) {
              if (p.name?.startsWith('S3Layer_LOD')) tier = p.name
              if (p.name === 'SeedthreeCover') cover = p
              p = p.parent
            }
            roots.set(object, { cover, tier })
          }
          const { cover, tier } = roots.get(object),
            binding = cover && bindings.get(cover)
          if (tier === 'S3Layer_LOD2' && binding) {
            entry = state.forest[binding] ??= { calls: 0, indices: 0 }
            if (binding === 1718567 && (!state.sun || performance.now() - state.sun.time > 750)) {
              const u = material.userData?.nearSourceUniforms
              if (u) {
                const light =
                  renderer.properties.get(material)?.uniforms?.directionalLights?.value?.[0]?.direction
                const world = u.uNearSunDirection?.value
                const view = world?.clone().transformDirection(camera.matrixWorldInverse)
                if (light && world) {
                  state.sun = {
                    time: performance.now(),
                    frame: state.frames,
                    uNearSunParams: vector(u.uNearSunParams?.value),
                    uNearSunVisFilterRadius: u.uNearSunVisFilterRadius?.value,
                    uNearFadeEnabled: u.uNearFadeEnabled?.value,
                    uNearSunDirection: vector(world),
                    nearDirectionView: vector(view),
                    directionalLightView: vector(light),
                    dot: view.dot(light.clone().normalize()),
                    cameraMatrixWorld: camera.matrixWorld.toArray(),
                  }
                }
                window.formalBridgeTextures = {
                  albedo: u.uNearAlbedo?.value,
                  normalAo: u.uNearNormalAo?.value,
                }
              }
            }
          }
        }
      }
      const previous = current
      current = entry
      try {
        return nativeDirect.call(this, drawCamera, scene, geometry, material, object, group)
      } finally {
        current = previous
      }
    }
  })
}

export function textureChunk({ kind, level, offset, size }) {
  const texture = window.formalBridgeTextures[kind]
  const levels = [],
    seen = new Set()
  for (const row of [texture?.image, ...(texture?.mipmaps ?? [])]) {
    if (!row?.data || seen.has(row.data)) continue
    seen.add(row.data)
    levels.push(row)
  }
  if (level === null)
    return levels.map(({ width, height, data }) => ({
      width,
      height,
      bytes: data.byteLength,
      format: texture.format,
      type: texture.type,
      flipY: texture.flipY,
    }))
  const row = levels[level],
    bytes = new Uint8Array(
      row.data.buffer,
      row.data.byteOffset + offset,
      Math.min(size, row.data.byteLength - offset),
    )
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}
