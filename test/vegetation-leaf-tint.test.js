import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { ShaderLib } from 'three'
import { createTree } from '../packages/dsh-seedthree-renderer/src/vendor/seedthree/src/api/seedthree.js'

const sceneRuntime = './packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree'
const exportsForTest = [
  `export { degradeSeedthreeMaterials, prepareNearSourceCapture, seedthreeExemplarCacheKey } from '${sceneRuntime}/engine'`,
  `export { applyNearSourceCapturePass } from '${sceneRuntime}/far-cards/near-source'`,
  `export { makeFarCardDescriptor, farCardCacheKey } from '${sceneRuntime}/far-cards/types'`,
]
const compiled = await build({
  stdin: { contents: exportsForTest.join('\n'), resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'node', minify: true, logLevel: 'error',
})
const runtime = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'))

function programInputs(material) {
  const shader = { uniforms: {}, vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader }
  material.onBeforeCompile(shader, {})
  return shader
}

test('白橡、红枫和簇叶的颜色与强度进入各自的叶片材质，树皮和原色路径独立', async () => {
  const warm = { leafColorize: 0xc98f3e, leafTintAmount: 0.35 }
  const cool = { leafColorize: 0x3079c1, leafTintAmount: 0.8 }
  const observed = []
  for (const [species, controls] of [['whiteOak', warm], ['redMaple', cool], ['blackbrush', warm], ['whiteOak', {}],
    ['whiteOak', { leafColorize: 0xffffff, leafTintAmount: 0 }]]) {
    const { object, assets } = await createTree({ species, controls, seed: 17, level: 'LOD0' })
    const color = controls.leafColorize ?? 0xffffff, amount = controls.leafTintAmount ?? 0
    for (const prefix of ['leaf', 'cluster']) {
      assert.equal(assets[prefix + 'TintNode'].value.getHex(), color)
      assert.equal(assets[prefix + 'TintAmount'].value, amount)
    }
    const leaves = [], bark = []
    object.traverse(node => {
      if (node.isMesh && [assets.leafMat, assets.clusterMat].includes(node.material)) leaves.push(node)
      if (node.isMesh && node.material === assets.barkMat) bark.push(node)
    })
    assert.ok(leaves.length && bark.length, species)
    runtime.degradeSeedthreeMaterials(object, { enableCanopyLighting: true })
    const material = leaves[0].material, shader = programInputs(material)
    assert.equal(material.map, assets.leafTexture)
    assert.ok(material.alphaTest > 0)
    assert.equal(programInputs(bark[0].material).uniforms.seedthreeLeafTint, undefined)
    if (!amount) {
      assert.equal(shader.uniforms.seedthreeLeafTint, undefined)
      assert.doesNotMatch(shader.fragmentShader, /seedthreeRecolored/)
      continue
    }
    assert.equal(shader.uniforms.seedthreeLeafTint.value.getHex(), color)
    assert.equal(shader.uniforms.seedthreeLeafTintAmount.value, amount)
    assert.match(shader.fragmentShader, /diffuseColor\.rgb = mix\(diffuseColor\.rgb, seedthreeRecolored/)
    observed.push({ material, shader, color })
  }
  assert.notEqual(observed[0].shader.uniforms.seedthreeLeafTint, observed[1].shader.uniforms.seedthreeLeafTint)
  for (const { material, color } of observed) assert.equal(programInputs(material).uniforms.seedthreeLeafTint.value.getHex(), color)
})

test('远卡捕获的材质副本携带源叶色，退场归还原材质，颜色和强度分别隔离图集', async () => {
  const controls = { leafColorize: 0xc98f3e, leafTintAmount: 0.35 }
  const spec = { species: 'whiteOak', seed: 17, controls, lod: {}, level: 'LOD0', assetBase: 'assets', sunUuid: 'none' }
  const { object } = await createTree(spec)
  const prepared = runtime.prepareNearSourceCapture(object, spec.seed + 1)
  try {
    const leaves = prepared.source.children.find(node => programInputs(node.material).uniforms.seedthreeLeafTint)
    assert.ok(leaves)
    const original = leaves.material
    for (const mode of ['albedo', 'data']) {
      const restore = runtime.applyNearSourceCapturePass(prepared.source, mode)
      try {
        assert.notEqual(leaves.material, original)
        const shader = programInputs(leaves.material)
        assert.equal(shader.uniforms.seedthreeLeafTint.value.getHex(), controls.leafColorize)
        assert.equal(shader.uniforms.seedthreeLeafTintAmount.value, controls.leafTintAmount)
        assert.match(shader.fragmentShader, /diffuseColor\.rgb = mix\(diffuseColor\.rgb, seedthreeRecolored/)
        if (mode === 'albedo') assert.match(shader.fragmentShader, /outgoingLight = diffuseColor\.rgb;/)
        else assert.match(shader.fragmentShader, /outgoingLight = vec3\(nearEncodeOct/)
      } finally { restore() }
      assert.equal(leaves.material, original)
    }
  } finally { prepared.release() }
  function keys(values) {
    const sourceKey = runtime.seedthreeExemplarCacheKey({ ...spec, controls: values })
    return ['legacy', 'low', 'balanced'].map(quality => quality === 'legacy' ? sourceKey + '|far' :
      runtime.farCardCacheKey(runtime.makeFarCardDescriptor({ sourceKey, quality })))
  }
  const originalKeys = keys(controls)
  assert.deepEqual(keys({ leafTintAmount: controls.leafTintAmount, leafColorize: controls.leafColorize }), originalKeys)
  for (const change of [{ leafColorize: 0x3079c1 }, { leafTintAmount: 0.8 }]) {
    keys({ ...controls, ...change }).forEach((key, index) => assert.notEqual(key, originalKeys[index]))
  }
})
