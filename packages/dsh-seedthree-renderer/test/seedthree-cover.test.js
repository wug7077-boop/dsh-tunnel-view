import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as THREE from 'three'

// Exercise the production cover, sampler, placement and streamer. Only asset acquisition
// crosses the fixture boundary so budget/bake failures need neither a GPU nor a timer.
const dir = fileURLToPath(new URL('../src/frontend/src/scene-runtime/seedthree', import.meta.url))
const compiled = await build({
  stdin: { contents: `export { mountSeedthreeCover, setSeedthreeMountainFog, setSeedthreeFarShadow } from './viewport'
    export * as InternalThree from 'three'
    export { createFarCardMaterial, createBalancedFarCardMaterial, normalizeFarCardSunIntensity } from './far-cards/material'
    export { createNearSourceMaterial } from './far-cards/near-source-material'
    export { getHostFarShadow } from './far-cards/host-far-shadow'
    export { createOuterRingMaterial, createOuterRingDepthMaterial, normalizeCanopySunIntensity } from './canopy/material'
    export { registerSceneEnvironment } from '../environment/registry'
    export { DEFAULT_SCENE_ENVIRONMENT_CONFIG } from '../../shared/types/scene-environment'
    export { resolveEffectiveSurface } from '../surface/surface-resolver'
    export { getSurfaceLeafColors } from '../surface/surface-leaf-color'
    export { SeedthreeStreamer } from './streamer'
    export { applyMountainFogShader, mountainFogViewportSunUniforms } from '../components/mountain-fog'
    export { assets } from 'fixture:assets'`, resolveDir: dir },
  plugins: [{ name: 'controlled-assets', setup(build) {
    build.onResolve({ filter: /^fixture:assets$/ }, () => ({ path: 'assets', namespace: 'fixture' }))
    build.onResolve({ filter: /^\.\/engine$/ }, args => args.importer.endsWith('/viewport.ts')
      ? { path: 'assets', namespace: 'fixture' } : undefined)
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ resolveDir: dir, contents: `
      export * from './engine.ts'
      export const assets = {}
      export const acquireSeedthreeExemplar = async opts => assets.template(opts)
      export const releaseSeedthreeExemplar = () => {}
      export const acquireFarCardBucketSource = opts => assets.card(opts)
      export const acquireReferenceOuterRingForest = opts => assets.outer(opts)
    ` }))
  } }],
  bundle: true, write: false, format: 'esm', platform: 'node', minify: true, logLevel: 'error',
})
const { mountSeedthreeCover, setSeedthreeMountainFog, setSeedthreeFarShadow, SeedthreeStreamer, InternalThree, resolveEffectiveSurface, getSurfaceLeafColors, assets,
  createFarCardMaterial, createBalancedFarCardMaterial, createNearSourceMaterial, getHostFarShadow, normalizeFarCardSunIntensity,
  createOuterRingMaterial, createOuterRingDepthMaterial, normalizeCanopySunIntensity, registerSceneEnvironment, DEFAULT_SCENE_ENVIRONMENT_CONFIG,
  applyMountainFogShader, mountainFogViewportSunUniforms } = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'))

function fixture(t, trees = {}) {
  let time = 10
  t.mock.method(performance, 'now', () => time)
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500)
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(32, 32).rotateX(-Math.PI / 2))
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 320, clientHeight: 240 }),
    capabilities: { isWebGL2: true, maxTextureSize: 4096 } }
  assets.template ??= () => new THREE.Group()
  const cover = mountSeedthreeCover({ renderer, scene: new THREE.Scene(), mesh, assetBase: '/seedthree-assets',
    config: { enabled: true, trees: { enabled: true, ...trees } } })
  t.after(() => { cover.dispose(); delete assets.template; delete assets.card; delete assets.outer })
  assert.ok(cover.stats().slots > 0)
  return { cover, mesh, async step(ms = 16) {
    await setImmediate()
    time += ms
    cover.update(camera)
    await setImmediate()
  } }
}

test('正式视口发布的山地雾按 renderer 更新树卡 uniform 并隔离卸载', () => {
  const renderer = () => ({ domElement: new EventTarget(), capabilities: { isWebGL2: true, maxTextureSize: 4096 } })
  const first = renderer(), second = renderer()
  const mountainFog = {
    mode: 'mountain', color: '#c6dcec', start: 500, density: 0.0003, maxOpacity: 0.35,
    height: { enabled: true, base: 200, falloff: 150 },
    sunTint: { enabled: false, strength: 0.3, power: 8 },
  }
  const sun = { direction: [-0.76, 0.61, 0.2], color: [1, 1, 1], intensity: 4 }
  function shaderFor(gl) {
    const shader = { uniforms: {}, vertexShader: '#include <common>\n#include <project_vertex>',
      fragmentShader: '#include <common>\nvoid main() { vec3 outgoingLight = vec3(1.0);\n#include <opaque_fragment> }' }
    applyMountainFogShader(shader, undefined, gl)
    return shader
  }

  setSeedthreeMountainFog(first, mountainFog, sun)
  const firstShader = shaderFor(first)
  const firstSun = mountainFogViewportSunUniforms(first)
  assert.deepEqual({ enabled: firstShader.uniforms.uMFEnabled.value,
    color: firstShader.uniforms.uMFColor.value.getHexString(), start: firstShader.uniforms.uMFStart.value,
    density: firstShader.uniforms.uMFDensity.value, maxOpacity: firstShader.uniforms.uMFMaxOpacity.value,
    heightBase: firstShader.uniforms.uMFHeightBase.value },
  { enabled: 1, color: 'c6dcec', start: 500, density: 0.0003, maxOpacity: 0.35, heightBase: 200 })
  assert.equal(firstSun.uMFSunTintGate.value, 0, '禁用向光染色时保留太阳输入也不得打开染色')

  setSeedthreeMountainFog(first, { ...mountainFog, sunTint: { ...mountainFog.sunTint, enabled: true } }, sun)
  assert.equal(firstShader.uniforms.uMFEnabled.value, 1, '向光染色只影响染色门，不改变雾启用状态')
  assert.equal(firstSun.uMFSunTintGate.value, 1)
  assert.ok(firstSun.uMFSunDir.value.distanceTo(new InternalThree.Vector3(...sun.direction).normalize()) < 1e-12)
  assert.deepEqual(firstSun.uMFSunColor.value.toArray(), sun.color)
  setSeedthreeMountainFog(first, mountainFog, sun)
  assert.equal(firstShader.uniforms.uMFEnabled.value, 1)
  assert.equal(firstSun.uMFSunTintGate.value, 0)

  setSeedthreeMountainFog(second, { ...mountainFog, color: '#ff0000', start: 100 }, null)
  const secondShader = shaderFor(second)
  assert.equal(secondShader.uniforms.uMFColor.value.getHexString(), 'ff0000')
  assert.equal(secondShader.uniforms.uMFStart.value, 100)

  setSeedthreeMountainFog(first, { ...mountainFog, color: '#e0a020', start: 800 }, sun)
  assert.equal(firstShader.uniforms.uMFColor.value.getHexString(), 'e0a020')
  assert.equal(firstShader.uniforms.uMFStart.value, 800)
  assert.equal(secondShader.uniforms.uMFColor.value.getHexString(), 'ff0000')
  setSeedthreeMountainFog(first, { mode: 'linear' }, sun)
  assert.equal(firstShader.uniforms.uMFEnabled.value, 0)
  assert.equal(firstSun.uMFSunTintGate.value, 0)
  assert.equal(secondShader.uniforms.uMFEnabled.value, 1)
})

test('宿主太阳抵达外环与远卡实际绘制，共用材质保持格、覆盖和显式关灯隔离', t => {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera()
  const renderer = () => ({ domElement: Object.assign(new EventTarget(), { clientWidth: 80, clientHeight: 80 }),
    capabilities: { isWebGL2: true, maxTextureSize: 4096 } })
  const gl = renderer(), otherGl = renderer()
  function make(gl) {
    const cover = mountSeedthreeCover({ renderer: gl, scene, assetBase: '/seedthree-assets', mesh: new THREE.Mesh(new THREE.PlaneGeometry()),
      config: { enabled: true, trees: { enabled: false } } })
    const draw = new THREE.Mesh()
    cover.group.add(draw)
    t.after(() => cover.dispose())
    return { cover, draw }
  }
  const a = make(gl), b = make(gl), c = make(otherGl)
  const sun = { direction: [0, 1, 0], color: [1, 0.6, 0.1], intensity: 3 }
  a.cover.update(camera, sun)
  b.cover.update(camera, null)
  c.cover.update(camera, { ...sun, intensity: 0.5 })
  const asset = { textures: [], views: [], descriptor: { alphaCutoff: 0.4, quality: 'standard', captureResolution: 256 } }
  const context = { viewportId: 'shared' }
  const materials = [
    [createOuterRingMaterial(asset, context), normalizeCanopySunIntensity],
    [createFarCardMaterial(asset, context), normalizeFarCardSunIntensity],
    [createBalancedFarCardMaterial(asset, context), normalizeFarCardSunIntensity],
  ]
  for (const [material, normalize] of materials) {
    t.after(() => material.dispose())
    const u = material.userData.canopyUniforms ?? material.userData.farCardUniforms
    function draw(renderer, object) {
      material.onBeforeRender(renderer, scene, camera, object.geometry, object)
      return u.uSunIntensity.value
    }
    a.cover.update(camera, sun)
    assert.equal(draw(gl, a.draw), normalize(3))
    assert.deepEqual(u.uSunColor.value.toArray(), sun.color)
    assert.deepEqual(u.uSunDirection.value.toArray(), sun.direction)
    assert.equal(draw(gl, b.draw), 0)
    assert.equal(draw(otherGl, a.draw), 0)
    assert.equal(draw(otherGl, c.draw), normalize(0.5))
    const config = structuredClone(DEFAULT_SCENE_ENVIRONMENT_CONFIG)
    const zone = Object.keys(config.lighting.zones)[0]
    config.lighting.zones[zone].directional.enabled = false
    const release = registerSceneEnvironment(gl, scene, { zone, resolved: { config } })
    assert.equal(draw(gl, a.draw), 0)
    release()
    assert.equal(draw(gl, a.draw), normalize(3))
    a.cover.update(camera, null)
    assert.equal(draw(gl, a.draw), 0)
  }
  a.cover.update(camera, sun)
  a.cover.dispose()
  const [outer] = materials[0]
  outer.onBeforeRender(gl, scene, camera, a.draw.geometry, a.draw)
  assert.equal(outer.userData.canopyUniforms.uSunIntensity.value, 0)
})

test('预算拒绝应结束本代申请，暂停三秒后继续绘制也不重申', async t => {
  let attempts = 0
  const fallback = t.mock.method(SeedthreeStreamer.prototype, 'applyFarGeometryFallback', () => {})
  assets.card = opts => {
    attempts++
    opts.onUnavailable({ kind: 'budget', reason: '测试预算已满' })
    return null
  }
  const { cover, step } = fixture(t)
  await step()
  await step(3100)
  await step(3100)
  assert.deepEqual({ attempts, pending: cover.stats().pending }, { attempts: 1, pending: 0 })
  assert.match(cover.stats().errors.join(), /测试预算已满/)
  assert.deepEqual(fallback.mock.calls.map(call => call.arguments[0]), [false])
})

test('实例池接入异常立即释放候选引用且只回退一次', async t => {
  let attempts = 0, releases = 0
  assets.card = () => {
    attempts++
    return { key: 'fixture-card', cardSet: {}, asset: null, release: () => releases++ }
  }
  t.mock.method(SeedthreeStreamer.prototype, 'applyFarCard', () => { throw new Error('测试实例池分配失败') })
  const fallback = t.mock.method(SeedthreeStreamer.prototype, 'applyFarGeometryFallback', () => {})
  const { cover, step } = fixture(t)
  await step()
  await step(3100)
  assert.deepEqual({ attempts, releases, pending: cover.stats().pending }, { attempts: 1, releases: 1, pending: 0 })
  assert.match(cover.stats().errors.join(), /测试实例池分配失败/)
  assert.deepEqual(fallback.mock.calls.map(call => call.arguments[0]), [true])
  cover.dispose()
  assert.equal(releases, 1)
})

test('远卡源暂缺后恢复，成功引用保留至卸载', async t => {
  let available = false, attempts = 0, releases = 0
  assets.template = () => available ? new THREE.Group() : null
  assets.card = () => {
    attempts++
    return { key: 'fixture-card', cardSet: {}, effectiveQuality: 'legacy', release: () => releases++ }
  }
  t.mock.method(SeedthreeStreamer.prototype, 'applyFarCard', () => {})
  const { cover, step } = fixture(t)
  await step()
  assert.equal(attempts, 0)
  available = true
  await step(3100)
  await step()
  assert.deepEqual({ attempts, releases, pending: cover.stats().pending }, { attempts: 1, releases: 0, pending: 0 })
  assert.ok(cover.stats().tiers[0].near > 0, '恢复的模板应继续供应近环')
  cover.dispose()
  assert.equal(releases, 1)
})

test('主档暂缺仍使用第三档作为同物种远卡源', async t => {
  const levels = []
  let sourceLevel
  assets.template = ({ level }) => {
    levels.push(level)
    if (level === 'LOD0') return null
    const group = new THREE.Group()
    group.name = level
    return group
  }
  assets.card = opts => {
    sourceLevel = opts.source.name
    opts.onUnavailable({ kind: 'budget', reason: '测试预算已满' })
    return null
  }
  const { cover, step } = fixture(t)
  await step()
  await step(3100)
  assert.deepEqual(levels, ['LOD0', 'LOD1', 'LOD2'])
  assert.equal(sourceLevel, 'LOD2')
  assert.equal(cover.stats().tiers.length, 1)
})

test('同一混交面按旧版逐物种取模板，避免同时生成不同物种的高模', async t => {
  const species = []
  let active = 0, peak = 0
  assets.template = async opts => {
    active++
    peak = Math.max(active, peak)
    species.push(opts.species)
    await Promise.resolve()
    active--
    return new THREE.Group()
  }
  assets.card = () => null
  const mix = ['whiteOak', 'redMaple'].map(species => ({ species, weight: 1 }))
  const { step } = fixture(t, { speciesMix: mix, mixMode: 'random' })
  await step()
  assert.deepEqual({ peak, species }, { peak: 1, species: ['whiteOak', 'whiteOak', 'whiteOak', 'redMaple', 'redMaple', 'redMaple'] })
})

test('隐藏宿主立即把已排队的树桶降到视口外，重显恢复优先级', async t => {
  assets.card = () => null
  let streamer
  const update = SeedthreeStreamer.prototype.update
  t.mock.method(SeedthreeStreamer.prototype, 'update', function (...args) {
    streamer = this
    return update.apply(this, args)
  })
  const { mesh, step } = fixture(t)
  await step()
  assert.equal(streamer.bucketVisibilityPriority(0), 0)
  mesh.visible = false
  await step()
  assert.equal(streamer.bucketVisibilityPriority(0), 2)
  mesh.visible = true
  await step()
  assert.equal(streamer.bucketVisibilityPriority(0), 0)
})

test('取消时晚到的远卡只归还一次，不应用到已销毁的面', async t => {
  let deliver, releases = 0
  assets.card = () => new Promise(resolve => { deliver = resolve })
  const apply = t.mock.method(SeedthreeStreamer.prototype, 'applyFarCard', () => {})
  const fallback = t.mock.method(SeedthreeStreamer.prototype, 'applyFarGeometryFallback', () => {})
  const { cover, step } = fixture(t)
  await step()
  assert.equal(typeof deliver, 'function')
  cover.dispose()
  deliver({ key: 'late', cardSet: {}, release: () => releases++ })
  await setImmediate()
  assert.deepEqual([releases, apply.mock.callCount(), fallback.mock.callCount()], [1, 0, 0])
})

test('外环图集预算拒绝只结算一次，保留失败原因', async t => {
  let attempts = 0
  assets.card = () => null
  assets.outer = () => {
    attempts++
    return { status: 'unavailable', fallbackReason: '外环纹理预算已满' }
  }
  const { cover, step } = fixture(t, { outerRing: { enabled: true } })
  await step()
  await step(3100)
  assert.deepEqual({ attempts, pending: cover.stats().pending }, { attempts: 1, pending: 0 })
  assert.match(cover.stats().errors.join(), /外环纹理预算已满/)
})

test('协调表面只替换受协调覆盖的材质，dispose 时恢复宿主材质且不释放它', t => {
  const original = new InternalThree.MeshStandardMaterial()
  const firstMesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), original)
  const secondMesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), original)
  const originalDispose = t.mock.method(original, 'dispose')
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const config = { enabled: true, trees: { enabled: false }, surfaceCoordination: {
      enabled: true, mode: 'blend', color: { source: 'custom', custom: '#887766' },
    } }
  const first = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh: firstMesh, assetBase: '/seedthree-assets', presetId: 'veg-1', config })
  const second = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh: secondMesh, assetBase: '/seedthree-assets', presetId: 'veg-1', config })
  assert.notEqual(firstMesh.material, original)
  assert.notEqual(secondMesh.material, original)
  assert.equal(first.stats().surface.mode, 'coordination')
  assert.equal(first.stats().surface.presetId, 'veg-1')
  first.dispose()
  assert.equal(firstMesh.material, original)
  assert.notEqual(secondMesh.material, original, 'disposing one face must not restore another face')
  second.dispose()
  assert.equal(secondMesh.material, original)
  assert.equal(originalDispose.mock.callCount(), 0)
})

test('未解析的 surface preset 在 stats 中报告原因，不伪装成应用成功', t => {
  const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), new InternalThree.MeshStandardMaterial())
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const cover = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh, assetBase: '/seedthree-assets', presetId: 'veg-2',
    config: { enabled: true, surface: { presetId: 'missing' }, trees: { enabled: false } } })
  assert.deepEqual(cover.stats().surface, { mode: 'original', presetId: 'veg-2', reason: 'surface-preset-unresolved' })
  cover.dispose()
})

test('surface resolver returns the host-resolved preset snapshot', () => {
  const preset = { id: 'surface-1', name: 'Surface', type: 'ground', config: {} }
  assert.deepEqual(resolveEffectiveSurface({ presetId: 'veg-3', surfacePreset: preset,
    config: { enabled: true, surface: { presetId: preset.id } } }), { kind: 'preset', surface: { preset, source: 'seedthree' } })
})

test('旧 surface shader 预设类型在 cover 中安装私有材质并于卸载恢复宿主材质', t => {
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  for (const type of ['tron', 'hologram', 'cyberpunk', 'minimal', 'wireframe']) {
    const original = new InternalThree.MeshStandardMaterial()
    const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), original)
    const cover = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh, assetBase: '/seedthree-assets',
      config: { enabled: true, trees: { enabled: false }, surface: { presetId: `surface-${type}` } },
      surfacePreset: { id: `surface-${type}`, name: type, type, config: {} } })
    assert.ok(mesh.material instanceof InternalThree.ShaderMaterial, `${type} should install its shader material`)
    assert.equal(cover.stats().surface.mode, 'preset')
    cover.dispose()
    assert.equal(mesh.material, original, `${type} should restore the borrowed host material`)
  }
})

test('cover 按 presetId 发布物种叶色并在最后一个 cover 卸载时释放注册项', t => {
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const config = { enabled: true, trees: { enabled: true, species: 'whiteOak' },
    surfaceCoordination: { enabled: true, mode: 'blend', color: { source: 'trees' } } }
  const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), new InternalThree.MeshStandardMaterial())
  const cover = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh, assetBase: '/seedthree-assets', presetId: 'veg-leaf', config })
  const source = getSurfaceLeafColors('veg-leaf')
  assert.equal(source?.entries.length, 1)
  assert.equal(source?.reason, null)
  cover.dispose()
  assert.equal(getSurfaceLeafColors('veg-leaf'), null)
})

test('异步地表材质使用给定目录，归还中途卸载与正常卸载的纹理', async t => {
  const received = [], released = []
  t.mock.method(InternalThree.TextureLoader.prototype, 'loadAsync', async url => {
    const texture = new InternalThree.Texture()
    texture.addEventListener('dispose', () => released.push(url))
    received.push(url)
    return texture
  })
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const preset = { id: 'ground-desert', name: '荒漠', type: 'ground', config: { biome: 'desert' } }
  const original = new InternalThree.MeshStandardMaterial({ side: InternalThree.DoubleSide })
  const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), original)
  const options = { renderer, scene: new InternalThree.Scene(), mesh, textureRoot: '/textures/', presetId: 'veg',
    surfacePreset: preset, config: { enabled: true, trees: { enabled: false }, surface: { presetId: preset.id } } }
  for (const cancel of [false, true]) {
    const cover = mountSeedthreeCover(options)
    if (cancel) cover.dispose()
    await setImmediate()
    if (!cancel) {
      assert.equal(cover.stats().surface.mode, 'preset')
      assert.equal(mesh.material.name, 'GroundTerrainMaterial')
      assert.equal(mesh.material.side, original.side)
      cover.dispose()
    }
    assert.equal(mesh.material, original)
    assert.ok(received.includes('/textures/ground/desert_ground_albedo.webp'))
    assert.deepEqual([...released].sort(), [...received].sort())
  }
})

test('地质地表降级时编译掉 sampler2DArray 并为缺失草地法线绑定中性法线占位图', async t => {
  t.mock.method(InternalThree.TextureLoader.prototype, 'loadAsync', async url => {
    if (String(url).endsWith('grass_albedo.webp')) return new InternalThree.Texture()
    throw new Error('404')
  })
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const preset = { id: 'ground-temperate', name: '温带', type: 'ground', config: { biome: 'temperate' } }
  const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), new InternalThree.MeshStandardMaterial())
  const cover = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh, textureRoot: '/textures/', presetId: 'veg',
    surfacePreset: preset, config: { enabled: true, trees: { enabled: false }, surface: { presetId: preset.id } } })
  try {
    await setImmediate()
    assert.equal(mesh.material.name, 'GroundTerrainMaterial')
    const shader = {
      uniforms: {},
      vertexShader: '#include <uv_pars_vertex>\n#include <uv_vertex>',
      fragmentShader: '#include <common>\n#include <map_fragment>\n#include <normal_fragment_maps>\n#include <roughnessmap_fragment>',
    }
    mesh.material.onBeforeCompile(shader)
    assert.ok(!shader.fragmentShader.includes('sampler2DArray'), '降级态不得残留未绑定的 sampler2DArray 声明')
    assert.equal(shader.uniforms.uGrassNormal.value, mesh.material.normalMap, '缺草地法线时应绑定中性法线占位图而非白图')
    assert.deepEqual(Array.from(shader.uniforms.uGrassNormal.value.image.data), [128, 128, 255, 255])
    assert.ok(mesh.material.userData.seedthreeOwnedTextures.includes(mesh.material.normalMap))
    assert.equal(mesh.material.customProgramCacheKey(), 'ground-terrain-fallback-v1')
  } finally {
    cover.dispose()
  }
})

test('正式视口发布的共享远影快照按 renderer 隔离抵达五类树卡材质，深度材质剥离采样器防反馈回路', t => {
  const makeRenderer = (reversedDepthBuffer = true) => ({
    domElement: Object.assign(new EventTarget(), { clientWidth: 320, clientHeight: 240 }),
    capabilities: { isWebGL2: true, maxTextureSize: 4096, reversedDepthBuffer },
  })
  const first = makeRenderer(true)
  const second = makeRenderer(false)
  const scene = new InternalThree.Scene()
  const camera = new InternalThree.PerspectiveCamera(45, 1, 0.1, 1000)
  camera.updateMatrixWorld(true)
  const mesh = new InternalThree.Mesh()

  const atlasDepth = new InternalThree.DepthTexture(4096, 4096, InternalThree.UnsignedIntType)
  atlasDepth.compareFunction = InternalThree.GreaterEqualCompare
  const hostFallback = new InternalThree.DepthTexture(1, 1, InternalThree.UnsignedIntType)
  hostFallback.compareFunction = InternalThree.GreaterEqualCompare
  const matrix = new InternalThree.Matrix4().makeTranslation(0.25, 0.5, 0.75)

  const tex2d = () => {
    const tex = new InternalThree.DataTexture(new Uint8Array([255, 255, 255, 255]), 8, 4)
    tex.mipmaps = [tex.image]
    return tex
  }
  const baseAsset = {
    textures: [tex2d(), tex2d()],
    views: [{ uvRect: [0, 0, 1, 1], direction: [0, 0, 1] }],
    bounds: new InternalThree.Box3(new InternalThree.Vector3(-1, 0, -1), new InternalThree.Vector3(1, 4, 1)),
    descriptor: { alphaCutoff: 0.4, quality: 'standard', captureResolution: 256 },
  }
  const refAsset = {
    ...baseAsset,
    reference: { span: 6, treeHeight: 9 },
  }
  const nearAsset = {
    ...baseAsset,
    descriptor: { alphaCutoff: 0.4, quality: 'balanced', captureResolution: 256, channelLayoutVersion: 'v2-oct-packed' },
  }

  const outerRef = createOuterRingMaterial(refAsset, { viewportId: 'v1' })
  const outerStd = createOuterRingMaterial(baseAsset, { viewportId: 'v1' })
  const farLow = createFarCardMaterial(baseAsset, { viewportId: 'v1' })
  const farBal = createBalancedFarCardMaterial(baseAsset, { viewportId: 'v1' })
  const farNear = createNearSourceMaterial(nearAsset)
  const depthRef = createOuterRingDepthMaterial(outerRef)
  const depthStd = createOuterRingDepthMaterial(outerStd)
  for (const m of [outerRef, outerStd, farLow, farBal, farNear, depthRef, depthStd]) {
    t.after(() => m.dispose())
    assert.equal(m.userData.formalShadowHandled, true)
  }

  // 非法非 compare 纹理不得被接纳，sampler2DShadow 仍绑定合法 compare-enabled 兜底纹理
  const nonCompare = new InternalThree.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  setSeedthreeFarShadow(first, { ready: true, texture: nonCompare, matrix, strength: 1 })
  assert.equal(getHostFarShadow(first), null)

  // 发布有效快照给 first，不影响 second
  const snap = {
    ready: true,
    texture: atlasDepth,
    fallbackTexture: hostFallback,
    matrix,
    tileOffset: [0.5, 0.5],
    tileScale: 0.5,
    tileSize: 2048,
    depthBias: 0.00035,
    normalBias: 1.25,
    radiusTexels: 1.6,
    edgeFade: 0.06,
    strength: 0.85,
    reversedDepth: true,
    sunDirection: [0.6, 0.8, 0],
    version: 7,
  }
  setSeedthreeFarShadow(first, snap)
  assert.equal(getHostFarShadow(first)?.version, 7)
  assert.equal(getHostFarShadow(second), null)

  const cards = [
    ['outerRef', outerRef, InternalThree.ShaderLib.lambert],
    ['outerStd', outerStd, InternalThree.ShaderLib.lambert],
    ['farLow', farLow, InternalThree.ShaderLib.basic],
    ['farBal', farBal, InternalThree.ShaderLib.basic],
    ['farNear', farNear, InternalThree.ShaderLib.standard],
  ]
  for (const [label, mat, lib] of cards) {
    const u = mat.userData.canopyUniforms ?? mat.userData.farCardUniforms ?? mat.userData.nearSourceUniforms
    mat.onBeforeRender(first, scene, camera, mesh.geometry, mesh)
    assert.equal(u.uHostFarShadowAtlas.value, atlasDepth, `${label} 在 first 视口应绑定宿主远影图集`)
    assert.equal(u.uHostFarShadowParams.value.x, 1, `${label} 应启用宿主远影`)
    assert.ok(Math.abs(u.uHostFarShadowParams.value.y - 0.00035) < 1e-6)
    assert.ok(Math.abs(u.uHostFarShadowParams.value.z - 0.85) < 1e-6)
    assert.deepEqual(u.uHostFarShadowTile.value.toArray(), [0.5, 0.5, 0.5, 2048])
    assert.ok(Math.abs(u.uHostFarShadowFilter.value.y - 1.25) < 1e-6)
    assert.ok(u.uHostFarShadowMatrix.value.equals(matrix))

    // 编译期着色器注入验证
    const compiled = { vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader, uniforms: {} }
    mat.onBeforeCompile(compiled, first)
    assert.equal(compiled.fragmentShader.split('uniform sampler2DShadow uHostFarShadowAtlas;').length - 1, 1, `${label} 应只声明一次远影采样器`)
    assert.match(compiled.fragmentShader, /hostFarShadowVisibility\(/, `${label} 应调用 hostFarShadowVisibility`)

    // 另一视口 second 未发布快照：必须保持 disabled 并绑定 compare-enabled 1×1 兜底纹理（绝不为 null）
    mat.onBeforeRender(second, scene, camera, mesh.geometry, mesh)
    assert.equal(u.uHostFarShadowParams.value.x, 0, `${label} 在 second 视口不得误开启远影`)
    assert.ok(u.uHostFarShadowAtlas.value?.isDepthTexture, `${label} 兜底必须是 DepthTexture`)
    assert.equal(u.uHostFarShadowAtlas.value.compareFunction, InternalThree.LessEqualCompare)
  }

  // 深度材质绝不得绑定或声明 uHostFarShadowAtlas（彻底避免 WebGL2 阴影深度通道反馈回路）
  for (const [label, depthMat] of [['depthRef', depthRef], ['depthStd', depthStd]]) {
    const compiled = {
      vertexShader: InternalThree.ShaderLib.depth.vertexShader,
      fragmentShader: InternalThree.ShaderLib.depth.fragmentShader,
      uniforms: {},
    }
    depthMat.onBeforeCompile(compiled, first)
    assert.equal(compiled.uniforms.uHostFarShadowAtlas, undefined, `${label} 不得携带宿主远影图集 uniform`)
    assert.equal(compiled.fragmentShader.includes('uHostFarShadowAtlas'), false, `${label} 片元着色器不得声明 uHostFarShadowAtlas`)
  }

  // 审查回归 #1：参考外环色遍与深度遍均对几何与山影采样点一致施加 modelMatrix
  {
    const refColor = {
      vertexShader: InternalThree.ShaderLib.lambert.vertexShader,
      fragmentShader: InternalThree.ShaderLib.lambert.fragmentShader,
      uniforms: {},
    }
    outerRef.onBeforeCompile(refColor, first)
    assert.match(refColor.vertexShader, /vec4 referenceWorldPos=modelMatrix\*vec4\(world,1\.0\);/)
    assert.match(refColor.vertexShader, /gl_Position=projectionMatrix\*viewMatrix\*referenceWorldPos;/)
    assert.match(refColor.fragmentShader, /hostFarShadowVisibility\(vReferenceShadeWorld,0\.0\)/)
    assert.match(refColor.fragmentShader, /uSunVisMatrix\*vec4\(vReferenceShadeWorld,1\.0\)/)

    const refDepth = {
      vertexShader: InternalThree.ShaderLib.depth.vertexShader,
      fragmentShader: InternalThree.ShaderLib.depth.fragmentShader,
      uniforms: {},
    }
    depthRef.onBeforeCompile(refDepth, first)
    assert.match(refDepth.vertexShader, /vec4 referenceWorldPos=modelMatrix\*vec4\(world,1\.0\);/)
    assert.match(refDepth.vertexShader, /gl_Position=projectionMatrix\*viewMatrix\*referenceWorldPos;/)
  }

  // 审查回归 #2：近源卡按每盏方向光分别匹配宿主图集与旧地形遮挡图，禁止跨灯误用宿主图集
  {
    const nearCompiled = {
      vertexShader: InternalThree.ShaderLib.standard.vertexShader,
      fragmentShader: InternalThree.ShaderLib.standard.fragmentShader,
      uniforms: {},
    }
    farNear.onBeforeCompile(nearCompiled, first)
    assert.match(nearCompiled.fragmentShader, /bool nearHostMatch;\s*bool nearLegacyMatch;/)
    assert.match(nearCompiled.fragmentShader, /nearHostMatch\s*\?\s*hostFarShadowVisibility\(vNearWorld,uNearSunVisFloor\)\s*:\s*\(nearLegacyMatch\s*\?\s*nearLegacyTerrainVisibility\(\)\s*:\s*1\.0\)/)
  }

  // 审查回归 #3：严格校验 compareFunction 枚举、深度方向与 depthBias 符号（图集与兜底纹理均受控）
  {
    const zeroCompare = new InternalThree.DepthTexture(2, 2, InternalThree.UnsignedIntType)
    zeroCompare.compareFunction = 0
    setSeedthreeFarShadow(first, { ...snap, texture: zeroCompare })
    assert.equal(getHostFarShadow(first), null, 'compareFunction = 0 必须被拒绝')

    const oppositeCompare = new InternalThree.DepthTexture(2, 2, InternalThree.UnsignedIntType)
    oppositeCompare.compareFunction = InternalThree.LessEqualCompare
    setSeedthreeFarShadow(first, { ...snap, texture: oppositeCompare })
    assert.equal(getHostFarShadow(first), null, '与 reversedDepth 相反的 compareFunction 必须被拒绝')

    setSeedthreeFarShadow(first, { ...snap, reversedDepth: false, depthBias: undefined })
    assert.equal(getHostFarShadow(first), null, '与渲染器深度模式冲突的 reversedDepth 必须被拒绝')

    setSeedthreeFarShadow(first, { ...snap, depthBias: -0.0002 })
    assert.equal(getHostFarShadow(first), null, 'reversedDepth 下负 depthBias 必须被拒绝')

    const stdAtlas = new InternalThree.DepthTexture(2, 2, InternalThree.UnsignedIntType)
    stdAtlas.compareFunction = InternalThree.LessEqualCompare
    setSeedthreeFarShadow(second, { ...snap, texture: stdAtlas, fallbackTexture: oppositeCompare, reversedDepth: false, depthBias: 0.0002 })
    assert.equal(getHostFarShadow(second), null, '标准深度下正 depthBias 必须被拒绝')

    setSeedthreeFarShadow(first, { ...snap, fallbackTexture: zeroCompare })
    assert.equal(getHostFarShadow(first)?.fallbackTexture, null, '非法 fallbackTexture 不得被采纳')

    zeroCompare.dispose()
    oppositeCompare.dispose()
    stdAtlas.dispose()
  }

  // 清除与上下文丢失：拒收丢上下文期间的迟到发布，并在恢复后拒绝复用丢失前旧图集实例
  setSeedthreeFarShadow(first, null)
  assert.equal(getHostFarShadow(first), null)
  outerRef.onBeforeRender(first, scene, camera, mesh.geometry, mesh)
  assert.equal(outerRef.userData.canopyUniforms.uHostFarShadowParams.value.x, 0)
  assert.equal(outerRef.userData.canopyUniforms.uHostFarShadowAtlas.value, hostFallback)

  setSeedthreeFarShadow(first, snap)
  first.domElement.dispatchEvent(new Event('webglcontextlost'))
  assert.equal(getHostFarShadow(first), null)
  setSeedthreeFarShadow(first, snap)
  assert.equal(getHostFarShadow(first), null, '上下文丢失期间迟到发布必须被拒绝')
  setSeedthreeFarShadow(first, null, { dispose: true })
  first.domElement.dispatchEvent(new Event('webglcontextrestored'))
  setSeedthreeFarShadow(first, snap)
  assert.equal(getHostFarShadow(first), null, '恢复后不得接受丢失前的旧图集纹理实例')
  const freshAtlas = new InternalThree.DepthTexture(4096, 4096, InternalThree.UnsignedIntType)
  freshAtlas.compareFunction = InternalThree.GreaterEqualCompare
  const freshFallback = new InternalThree.DepthTexture(1, 1, InternalThree.UnsignedIntType)
  freshFallback.compareFunction = InternalThree.GreaterEqualCompare
  setSeedthreeFarShadow(first, { ...snap, texture: freshAtlas, fallbackTexture: freshFallback, version: 8 })
  assert.equal(getHostFarShadow(first)?.texture, freshAtlas, '恢复后新烘焙图集应正常生效')

  // 审查回归 #5：宿主兜底接管后立即释放冷启动 1×1 纹理；独立冷启动渲染器仅调用 renderer.dispose() 亦释放兜底纹理
  {
    let coldDisposed = 0
    let thirdOriginalDisposeCalled = 0
    const third = {
      domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
      capabilities: { isWebGL2: true, maxTextureSize: 4096, reversedDepthBuffer: true },
      dispose() { thirdOriginalDisposeCalled++ },
    }
    farLow.onBeforeRender(third, scene, camera, mesh.geometry, mesh)
    const ownedCold = farLow.userData.farCardUniforms.uHostFarShadowAtlas.value
    assert.ok(ownedCold?.isDepthTexture)
    ownedCold.addEventListener('dispose', () => { coldDisposed++ })
    setSeedthreeFarShadow(third, { ...snap, texture: freshAtlas, fallbackTexture: freshFallback })
    assert.equal(coldDisposed, 1, '宿主提供合法 fallbackTexture 后应立即释放冷启动私有 1×1 纹理')

    // 宿主切关阴影时继续复用 hostFallback，不重复分配私有兜底纹理；若宿主主动 dispose 兜底则安全切回新私有兜底且立即摘除自身监听
    setSeedthreeFarShadow(third, null)
    farLow.onBeforeRender(third, scene, camera, mesh.geometry, mesh)
    assert.equal(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, freshFallback)
    freshFallback.dispose()
    assert.equal(freshFallback._listeners?.dispose?.length ?? 0, 0, '宿主兜底提前 dispose 后不得残留桥接 dispose 监听器')
    farLow.onBeforeRender(third, scene, camera, mesh.geometry, mesh)
    const recoveredOwned = farLow.userData.farCardUniforms.uHostFarShadowAtlas.value
    assert.notEqual(recoveredOwned, freshFallback)
    assert.ok(recoveredOwned?.isDepthTexture)
    // 已被 dispose 的旧兜底即使随后续快照再次传入也不得被重新接纳
    setSeedthreeFarShadow(third, { ...snap, texture: freshAtlas, fallbackTexture: freshFallback })
    setSeedthreeFarShadow(third, null)
    farLow.onBeforeRender(third, scene, camera, mesh.geometry, mesh)
    assert.notEqual(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, freshFallback)
    let recoveredDisposed = 0
    recoveredOwned.addEventListener('dispose', () => { recoveredDisposed++ })
    third.dispose()
    assert.equal(recoveredDisposed, 1, '仅调用 renderer.dispose() 时应释放私有 1×1 兜底纹理')
    assert.equal(thirdOriginalDisposeCalled, 1)
  }

  // Round-2 审查回归 #1 & #2：OFF 后丢上下文、宿主先 dispose 再丢上下文均不得复绑旧图集/旧兜底；活图集原地改反向比较器立即降级
  {
    const fourth = makeRenderer(true)
    const preLossAtlas = new InternalThree.DepthTexture(2048, 2048, InternalThree.UnsignedIntType)
    preLossAtlas.compareFunction = InternalThree.GreaterEqualCompare
    const preLossFallback = new InternalThree.DepthTexture(1, 1, InternalThree.UnsignedIntType)
    preLossFallback.compareFunction = InternalThree.GreaterEqualCompare
    const preLossSnap = { ...snap, texture: preLossAtlas, fallbackTexture: preLossFallback, version: 11 }

    // 1A：先发布 → 切 OFF(null) → 丢上下文 → 恢复 → 重发旧快照必须被拒
    setSeedthreeFarShadow(fourth, preLossSnap)
    setSeedthreeFarShadow(fourth, null)
    fourth.domElement.dispatchEvent(new Event('webglcontextlost'))
    fourth.domElement.dispatchEvent(new Event('webglcontextrestored'))
    setSeedthreeFarShadow(fourth, preLossSnap)
    assert.equal(getHostFarShadow(fourth), null, 'OFF 状态下经历上下文丢失后，不得重新接受丢失前的旧图集')
    farLow.onBeforeRender(fourth, scene, camera, mesh.geometry, mesh)
    assert.equal(farLow.userData.farCardUniforms.uHostFarShadowParams.value.x, 0)
    assert.notEqual(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, preLossAtlas)
    assert.notEqual(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, preLossFallback)

    // 1B：宿主先 dispose fallback 再触发 webglcontextlost → 恢复 → 重发旧快照不得复绑已释放 fallback
    const hostFirstAtlas = new InternalThree.DepthTexture(2048, 2048, InternalThree.UnsignedIntType)
    hostFirstAtlas.compareFunction = InternalThree.GreaterEqualCompare
    const hostFirstFallback = new InternalThree.DepthTexture(1, 1, InternalThree.UnsignedIntType)
    hostFirstFallback.compareFunction = InternalThree.GreaterEqualCompare
    const hostFirstSnap = { ...snap, texture: hostFirstAtlas, fallbackTexture: hostFirstFallback, version: 12 }
    setSeedthreeFarShadow(fourth, hostFirstSnap)
    assert.equal(getHostFarShadow(fourth)?.texture, hostFirstAtlas)
    hostFirstFallback.dispose()
    assert.equal(hostFirstFallback._listeners?.dispose?.length ?? 0, 0)
    fourth.domElement.dispatchEvent(new Event('webglcontextlost'))
    fourth.domElement.dispatchEvent(new Event('webglcontextrestored'))
    setSeedthreeFarShadow(fourth, hostFirstSnap)
    assert.equal(getHostFarShadow(fourth), null)
    farLow.onBeforeRender(fourth, scene, camera, mesh.geometry, mesh)
    assert.equal(farLow.userData.farCardUniforms.uHostFarShadowParams.value.x, 0)
    assert.notEqual(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, hostFirstFallback)

    // #2：已发布的活跃图集若原地篡改 compareFunction 为反向枚举，读取与绘制须立即停用并切回合法兜底
    const liveAtlas = new InternalThree.DepthTexture(2048, 2048, InternalThree.UnsignedIntType)
    liveAtlas.compareFunction = InternalThree.GreaterEqualCompare
    const liveFallback = new InternalThree.DepthTexture(1, 1, InternalThree.UnsignedIntType)
    liveFallback.compareFunction = InternalThree.GreaterEqualCompare
    setSeedthreeFarShadow(fourth, { ...snap, texture: liveAtlas, fallbackTexture: liveFallback, version: 13 })
    assert.equal(getHostFarShadow(fourth)?.texture, liveAtlas)
    liveAtlas.compareFunction = InternalThree.LessEqualCompare
    assert.equal(getHostFarShadow(fourth), null, '活跃图集比较方向被原地反改后须立即失效')
    farLow.onBeforeRender(fourth, scene, camera, mesh.geometry, mesh)
    assert.equal(farLow.userData.farCardUniforms.uHostFarShadowParams.value.x, 0)
    assert.equal(farLow.userData.farCardUniforms.uHostFarShadowAtlas.value, liveFallback)

    setSeedthreeFarShadow(fourth, null, { dispose: true })
    preLossAtlas.dispose()
    preLossFallback.dispose()
    hostFirstAtlas.dispose()
    liveAtlas.dispose()
    liveFallback.dispose()
  }

  setSeedthreeFarShadow(first, null, { dispose: true })
  setSeedthreeFarShadow(second, null, { dispose: true })
  atlasDepth.dispose()
  hostFallback.dispose()
  freshAtlas.dispose()
  nonCompare.dispose()
})

test('地质地表数组完整态粗糙度不再错误除以 255 且与降级态隔离程序缓存键', async t => {
  const prevDoc = globalThis.document
  globalThis.document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            clearRect() {},
            drawImage() {},
            getImageData(_x, _y, w, h) {
              const data = new Uint8ClampedArray(w * h * 4)
              data.fill(180)
              return { data, width: w, height: h }
            },
          }
        },
      }
    },
  }
  t.mock.method(InternalThree.TextureLoader.prototype, 'loadAsync', async () => {
    const tex = new InternalThree.Texture()
    tex.image = { width: 8, height: 8 }
    return tex
  })
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 64, clientHeight: 64 }),
    capabilities: { isWebGL2: true, maxTextureSize: 1024 } }
  const preset = { id: 'ground-temperate', name: '温带', type: 'ground', config: { biome: 'temperate' } }
  const mesh = new InternalThree.Mesh(new InternalThree.PlaneGeometry(4, 4), new InternalThree.MeshStandardMaterial())
  const cover = mountSeedthreeCover({ renderer, scene: new InternalThree.Scene(), mesh, textureRoot: '/textures/', presetId: 'veg',
    surfacePreset: preset, config: { enabled: true, trees: { enabled: false }, surface: { presetId: preset.id } } })
  try {
    await setImmediate()
    assert.equal(mesh.material.name, 'GroundTerrainMaterial')
    const shader = {
      uniforms: {},
      vertexShader: '#include <uv_pars_vertex>\n#include <uv_vertex>',
      fragmentShader: '#include <common>\n#include <map_fragment>\n#include <normal_fragment_maps>\n#include <roughnessmap_fragment>',
    }
    mesh.material.onBeforeCompile(shader)
    assert.ok(shader.fragmentShader.includes('sampler2DArray uAlbedoArray'))
    assert.ok(!shader.fragmentShader.includes('/ 255.0'), 'sampler2DArray 返回已归一化值，不得再除以 255.0')
    assert.ok(shader.fragmentShader.includes('clamp( c0.a * w0 + c1.a * w1 + c2.a * w2, 0.0, 1.0 )'))
    assert.ok(shader.fragmentShader.includes('vec3 gMapN = texture( uGrassNormal, gGrassUv ).rgb;'))
    assert.ok(shader.uniforms.uAlbedoArray?.value)
    assert.ok(shader.uniforms.uNormalArray?.value)
    assert.equal(mesh.material.customProgramCacheKey(), 'ground-terrain-arrays-v1')
  } finally {
    cover.dispose()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})
