import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import * as THREE from 'three'

// Exercise the production cover, sampler, placement and streamer. Only asset acquisition
// crosses the fixture boundary so budget/bake failures need neither a GPU nor a timer.
const dir = resolve('packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree')
const compiled = await build({
  stdin: { contents: `export { mountSeedthreeCover } from './viewport'
    export { SeedthreeStreamer } from './streamer'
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
const { mountSeedthreeCover, SeedthreeStreamer, assets } = await import(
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
