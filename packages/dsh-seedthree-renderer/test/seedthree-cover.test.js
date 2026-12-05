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
  stdin: { contents: `export { mountSeedthreeCover, setSeedthreeMountainFog } from './viewport'
    export * as InternalThree from 'three'
    export { createFarCardMaterial, createBalancedFarCardMaterial, normalizeFarCardSunIntensity } from './far-cards/material'
    export { createOuterRingMaterial, normalizeCanopySunIntensity } from './canopy/material'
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
const { mountSeedthreeCover, setSeedthreeMountainFog, SeedthreeStreamer, InternalThree, resolveEffectiveSurface, getSurfaceLeafColors, assets,
  createFarCardMaterial, createBalancedFarCardMaterial, normalizeFarCardSunIntensity, createOuterRingMaterial,
  normalizeCanopySunIntensity, registerSceneEnvironment, DEFAULT_SCENE_ENVIRONMENT_CONFIG,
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

test('地质地表着色器粗糙度不再错误除以 255，且草地法线在数组降级时仍生效', async t => {
  t.mock.method(InternalThree.TextureLoader.prototype, 'loadAsync', async () => new InternalThree.Texture())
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
    assert.ok(!shader.fragmentShader.includes('/ 255.0'), 'sampler2DArray 返回已归一化值，不得再除以 255.0')
    assert.ok(shader.fragmentShader.includes('clamp( c0.a * w0 + c1.a * w1 + c2.a * w2, 0.0, 1.0 )'))
    assert.ok(shader.fragmentShader.includes('vec3 gMapN = texture( uGrassNormal, gGrassUv ).rgb;'))
  } finally {
    cover.dispose()
  }
})
