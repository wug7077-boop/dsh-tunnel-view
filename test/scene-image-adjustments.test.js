import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createSceneImageAdjustments } from '../web/scene-image-adjustments.js'

function fixture(t, decode = () => Promise.resolve()) {
  const original = globalThis.Image
  globalThis.Image = class { decode() { return decode() } }
  t.after(() => { if (original) globalThis.Image = original; else delete globalThis.Image })
  const scene = {}, targets = [], captures = [], errors = []
  let sceneDraws = 0, redraws = 0, width = 64
  const renderer = {
    domElement: { dataset: {} }, autoClear: true, info: { render: { triangles: 0 } },
    extensions: { has: () => true },
    getDrawingBufferSize: out => out.set(width, 48),
    getClearColor: out => out, getClearAlpha: () => 0, setClearColor() {}, clear() {},
    setRenderTarget(target) { targets.push(target?.texture.name ?? 'screen') },
    copyFramebufferToTexture(texture) { captures.push(texture) },
    render(object) {
      if (object === scene) sceneDraws++
      this.info.render.triangles = object === scene ? 9821 : 1
    },
  }
  const pipeline = createSceneImageAdjustments(renderer, () => redraws++, error => errors.push(error))
  t.after(() => pipeline.dispose())
  return { pipeline, captures, errors, get redraws() { return redraws }, resize(value) { width = value; pipeline.resize() },
    frame() {
      targets.length = 0
      const before = sceneDraws
      assert.equal(pipeline.render(() => { renderer.render(scene); return renderer.info.render.triangles }), 9821)
      assert.equal(sceneDraws - before, 1)
      return {
        passes: [...targets], actual: JSON.parse(renderer.domElement.dataset.imageAdjustments),
        error: renderer.domElement.dataset.imageAdjustmentsError,
      }
    },
  }
}

test('SMAA 和 Bloom 四种组合各绘制一次主体并保留业务三角数，关闭恢复直绘', async t => {
  const f = fixture(t)
  for (const [smaa, bloom] of [[false, false], [true, false], [false, true], [true, true], [false, false]]) {
    f.pipeline.configure({ smaa, bloom })
    await setImmediate()
    const copies = f.captures.length
    const { passes, actual } = f.frame()
    assert.deepEqual(actual, { smaa, bloom })
    assert.equal(passes.includes('SMAAPass.edges'), smaa)
    assert.equal(passes.includes('SMAAPass.weights'), smaa)
    assert.equal(passes.includes('UnrealBloomPass.bright'), bloom)
    assert.equal(passes.includes('screen'), smaa || bloom)
    assert.equal(f.captures.length - copies, Number(smaa || bloom))
    if (!smaa && !bloom) assert.deepEqual(passes, [])
    if (smaa && bloom) {
      let released = false
      const captured = f.captures.at(-1)
      captured.addEventListener('dispose', () => { released = true })
      f.resize(96)
      f.frame()
      assert.equal(released, true)
      assert.equal(f.captures.at(-1).image.width, 96)
    }
  }
})

test('丢弃已释放视口的 SMAA 解码，查找图失败时 Bloom 仍能单独使用', async t => {
  let decode = Promise.withResolvers()
  const f = fixture(t, () => decode.promise)
  f.pipeline.configure({ smaa: true })
  f.pipeline.dispose()
  decode.resolve()
  await setImmediate()
  assert.equal(f.redraws, 0)
  assert.deepEqual(f.frame().actual, { smaa: false, bloom: false })
  decode = Promise.withResolvers()
  f.pipeline.configure({ smaa: true, bloom: true })
  decode.reject(new Error('decode failed'))
  await setImmediate()
  const frame = f.frame()
  assert.deepEqual(frame.actual, { smaa: false, bloom: true })
  assert.equal(frame.error, f.errors[0])
  assert.match(frame.error, /SMAA/)
})
