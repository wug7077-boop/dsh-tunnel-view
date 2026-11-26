// Pass through the actual packaged module and observe the host -> renderer boundary.
export function installPreviewLightProbe() {
  const state = window.matrixLight = { registrations: 0, registered: null, sunFrame: null }
  state.dependencies = { async loadRenderer(url) {
    const runtime = await import(url)
    state.runtime = runtime
    return { ...runtime,
      registerSceneEnvironment(renderer, scene, entry) {
        const release = runtime.registerSceneEnvironment(renderer, scene, entry)
        state.registrations++
        state.registered = entry
        return () => { state.registered = null; release() }
      },
      mountSeedthreeCover(options) {
        const cover = runtime.mountSeedthreeCover(options)
        state.cover = cover
        state.renderer = options.renderer
        state.scene = options.scene
        state.config = options.config
        return { ...cover, update(camera, sunFrame, ...rest) {
          state.camera = camera
          state.sunFrame = structuredClone(sunFrame)
          return cover.update(camera, sunFrame, ...rest)
        } }
      },
    }
  } }
}

export function measurePreviewSun(environment) {
  const state = window.matrixLight
  const { renderer, scene, camera, cover } = state
  const gl = renderer.getContext(), canvas = renderer.domElement
  const evidence = { hostSun: state.sunFrame, registrations: state.registrations, registry: state.registered,
    quality: state.config.trees.outerRing.quality, stats: cover.stats().outer, frames: {}, deltas: {}, images: {} }
  const objects = []
  cover.group.traverseVisible(object => {
    if (object.isInstancedMesh && object.count > 0 && object.material.userData.canopyReferenceRecipe) objects.push(object)
  })
  if (objects.length !== 4) throw Error('Expected the four standard reference-canopy draws, got ' + objects.length)
  function frame(label) {
    const saved = objects.map(object => object.onAfterRender)
    const frame = evidence.frames[label] = []
    try {
      for (const [i, object] of objects.entries()) object.onAfterRender = function (...args) {
        saved[i].apply(this, args)
        if (args[0] !== renderer || renderer.getRenderTarget() || args[4] !== object.material) return
        const material = object.material
        const uniforms = material.userData.canopyUniforms
        const program = renderer.properties.get(material).currentProgram?.program
        const info = { rows: object.count, index: i, material: {}, gpu: {}, programKey: material.customProgramCacheKey() }
        for (const key of ['uSunIntensity', 'uSunDirection', 'uSunColor', 'uSun', 'uFadeStart', 'uFadeEnd', 'uCamLocal', 'uVariantIndex']) {
          const value = uniforms[key]?.value
          info.material[key] = value?.toArray?.() ?? value ?? null
          const loc = program && gl.getUniformLocation(program, key)
          const actual = loc && gl.getUniform(program, loc)
          info.gpu[key] = ArrayBuffer.isView(actual) ? Array.from(actual) : actual ?? null
        }
        frame.push(info)
      }
      renderer.render(scene, camera)
    } finally { objects.forEach((obj, i) => { obj.onAfterRender = saved[i] }) }
    if (frame.length !== 4) throw Error('Only ' + frame.length + ' reference materials submitted a color draw.')
    const bytes = new Uint8Array(canvas.width * canvas.height * 4)
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
    evidence.images[label] = canvas.toDataURL('image/png')
    return bytes
  }
  function changed(a, b) {
    let n = 0
    for (let i = 0; i < a.length; i += 4)
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++
    return n
  }
  const before = frame('original')
  if (!state.registered) {
    const zone = environment.zone ?? 'detail', light = environment.lighting
    const directional = { ...light.directional, direction: { mode: 'offset', offset: light.directional.direction } }
    const entry = { zone, resolved: { config: { enabled: light.enabled, lighting: { zones: { [zone]: { ...light, directional } } } } } }
    const release = state.runtime.registerSceneEnvironment(renderer, scene, entry)
    evidence.controlRegistry = entry
    try { evidence.deltas.registered = changed(before, frame('registered')) }
    finally { release() }
    evidence.deltas.restored = changed(before, frame('restored'))
  }
  return evidence
}
