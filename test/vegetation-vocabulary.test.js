import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerVegetationVocabulary, vegetationSurfacePreset } from '../dist/vegetation-vocabulary.js'

test('未安装渲染器的植被编辑器可读取旧词表、空白草稿与表面预设', async () => {
  const ctx = new Context()
  let route
  ctx.provide('webServer', {
    register(value) {
      route = value
      return () => { route = undefined }
    },
  })
  try {
    registerVegetationVocabulary(ctx)
    assert.equal(route.auth, 'required')
    const request = (method = 'GET', headers) => route.resource(new Request('http://localhost' + route.path, { method, headers }))
    const response = await request()
    assert.equal(response.status, 200)
    const vocabulary = await response.json()
    assert.equal(vocabulary.schemaVersion, 1)
    assert.equal(vocabulary.species.length, 20)
    assert.deepEqual(Object.keys(vocabulary.schemasBySpecies), vocabulary.species.map(species => species.key))
    for (const { key } of vocabulary.species) {
      const schema = vocabulary.schemasBySpecies[key]
      assert.equal(schema.species, key)
      for (const group of ['shape', 'advanced', 'global', 'lod']) assert.ok(Array.isArray(schema[group]))
    }
    const { whiteOak, saguaro } = vocabulary.schemasBySpecies
    assert.equal(whiteOak.advanced.length, 28)
    assert.equal(saguaro.advanced.length, 10)
    assert.equal(whiteOak.lod.find(field => field.key === 'lod1Dist').max, 1000)
    const draft = vocabulary.defaultConfig
    assert.equal(draft.enabled, false)
    assert.equal(draft.trees.enabled, false)
    assert.equal(draft.trees.species, 'whiteOak')
    assert.equal(draft.trees.seed, 1)
    assert.deepEqual(draft.trees.controls, {})
    assert.deepEqual(draft.trees.lod, {})
    assert.deepEqual(draft.trees.rings, { nearRadius: 35, middleRadius: 70, farRadius: 0 })
    const surface = vegetationSurfacePreset('builtin-tron')
    assert.deepEqual(surface, vocabulary.shaders.find(row => row.id === surface.id))
    surface.config.primaryColor = 'changed'
    assert.notEqual(vegetationSurfacePreset(surface.id).config.primaryColor, 'changed')
    assert.equal(vegetationSurfacePreset('unknown'), null)
    assert.equal((await request('POST')).status, 405)
    assert.equal(await (await request('HEAD')).text(), '')
    assert.equal((await request('GET', { 'if-none-match': response.headers.get('etag') })).status, 304)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(route, undefined)
})
