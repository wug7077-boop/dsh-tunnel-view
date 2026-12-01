import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Pass through the actual packaged module and observe the host -> renderer boundary.
export function installPreviewLightProbe(pane = 'draft') {
  const states = window.matrixLights ??= {}
  const state = states[pane] = { registrations: 0, registered: null, sunFrame: null }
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

export function measurePreviewSun({ pane = 'draft', environment, registryControl = false }) {
  const state = window.matrixLights[pane]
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
  if (registryControl && !state.registered) {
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

export async function verifyPreviewLightIsolation({ page, input, previewPath, size, dir, timeout, evidence }) {
  const waitForCanopy = pane => page.waitForFunction(pane => {
    const state = window.matrixLights[pane]
    const raw = state.cover?.stats()
    if (raw?.pending !== 0 || !raw.outer.some(n => n > 0)) return false
    let count = 0
    state.cover.group.traverseVisible(object => {
      if (object.count === 71 && object.material?.userData.canopyReferenceRecipe) count++
    })
    return count === 4
  }, pane, { polling: 125, timeout })
  async function capture(pane, label, expected) {
    const { images, ...measurement } = await page.evaluate(measurePreviewSun, { pane })
    evidence[label] = measurement
    const bytes = Buffer.from(images.original.split(',')[1], 'base64')
    measurement.png = 'outer-standard-' + label + '.png'
    await writeFile(join(dir, measurement.png), bytes)
    assert.equal(measurement.registrations, 0)
    assert.equal(measurement.registry, null)
    assert.equal(measurement.hostSun?.intensity ?? 0, expected ? 3 : 0)
    for (const draw of measurement.frames.original) {
      assert.equal(draw.rows, 71)
      assert.equal(draw.material.uSunIntensity, expected)
      assert.equal(typeof draw.gpu.uSunIntensity, 'number')
      assert.ok(Math.abs(draw.gpu.uSunIntensity - expected) < 1e-5, 'GPU sun intensity differs for ' + label)
      if (expected) for (const [uniform, field] of [['uSun', 'direction'], ['uSunColor', 'color']])
        measurement.hostSun[field].forEach((v, i) => assert.ok(Math.abs(v - draw.gpu[uniform][i]) < 1e-5))
    }
    return bytes
  }
  const updateDraft = async nextInput => {
    const status = await page.evaluate(data => window.matrixPreview.update(data), nextInput)
    assert.equal(status.phase, 'running', status.error)
    await waitForCanopy('draft')
  }
  await page.evaluate(installPreviewLightProbe, 'saved')
  try {
    const mounted = await page.evaluate(async ({ input, previewPath, size }) => {
      const { createVegetationPreview } = await import(previewPath)
      const container = document.getElementById('savedCanvas')
      Object.assign(container.style, { width: size.width + 'px', height: size.height + 'px', minHeight: '0' })
      window.matrixSaved = createVegetationPreview({ container, dependencies: window.matrixLights.saved.dependencies })
      return window.matrixSaved.update({ ...input, source: 'saved' })
    }, { input, previewPath, size })
    assert.equal(mounted.phase, 'running', mounted.error)
    await waitForCanopy('saved')
    const draftOn = await capture('draft', 'draft-lit', 1.2)
    const savedOn = await capture('saved', 'saved-lit', 1.2)
    const withoutSun = structuredClone(input)
    withoutSun.environment.lighting.directional.enabled = false
    await updateDraft(withoutSun)
    const draftOff = await capture('draft', 'draft-unlit', 0)
    assert.ok(!draftOn.equals(draftOff))
    assert.ok(savedOn.equals(await capture('saved', 'saved-while-draft-unlit', 1.2)))
    await updateDraft(input)
    assert.ok(draftOn.equals(await capture('draft', 'draft-relit', 1.2)))
    assert.ok(savedOn.equals(await capture('saved', 'saved-after-draft-relit', 1.2)))
  } finally {
    evidence.releaseSaved = await page.evaluate(() => {
      const saved = window.matrixSaved
      if (!saved) return null
      const gl = window.matrixLights.saved.renderer?.getContext()
      saved.dispose()
      return { lost: gl?.isContextLost(), detached: !gl?.canvas.isConnected, draftPhase: window.matrixPreview.stats().phase }
    })
  }
  assert.deepEqual(evidence.releaseSaved, { lost: true, detached: true, draftPhase: 'running' })
}
