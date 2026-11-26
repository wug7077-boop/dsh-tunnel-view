import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/vegetation'
import { vegetationPath, vegetationService } from 'dsh-tunnel-view/vegetation-contract'

test('独立植被路由按实际发布版本和 primitive 绑定，卸载和重装随服务释放', async () => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.equal(route.kind, 'exact')
    assert.ok(!routes.has(route.path))
    routes.set(route.path, route.resource)
    return () => routes.delete(route.path)
  } })
  const request = (query, method = 'GET') => routes.get(vegetationPath)(
    new Request('http://localhost' + vegetationPath + '?' + query, { method }),
  )
  try {
    const original = readFileSync(new URL('../fixtures/vegetation/terrain.json', import.meta.url), 'utf8')
    const ids = ['9d028d8d-d0d1-4ca7-9145-90c358e397d5', 'f88c3723-45f4-4362-9d74-28256779dbf4']
    const hash = text => createHash('sha256').update(text).digest('hex')
    for (const enabledPresetIds of [[], ids, []]) {
      const fiber = ctx.plugin(plugin, { acceptanceEnablePresetIds: enabledPresetIds })
      await fiber.await()
      const service = ctx.get(vegetationService)
      const data = await (await request('modelId=1&versionId=9779')).json()
      assert.deepEqual(data, service.resolve(1, 9779))
      const expected = JSON.parse(original)
      for (const id of enabledPresetIds) {
        const preset = expected.presets.find(item => item.id === id)
        assert.equal(preset.config.enabled, false)
        preset.config.enabled = true
      }
      const { provenance, ...snapshot } = data
      assert.deepEqual(snapshot, expected)
      assert.deepEqual(provenance, {
        enabledPresetIds, sourceSha256: hash(original), effectiveSha256: hash(JSON.stringify(expected, null, 2) + '\n'),
      })
      assert.equal(data.sha256, '9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67')
      assert.equal(data.meshes.length, 27)
      assert.equal(data.presets.length, 5)
      assert.equal(data.meshes.filter(mesh => mesh.presetId).length, 5)
      const pair = data.meshes.filter(mesh => mesh.gltfNodeIndex === 71)
      assert.deepEqual(pair.map(mesh => [mesh.meshNodeId, mesh.primitiveIndex, mesh.presetId]), [
        [1718568, 0, null], [1718569, 1, 'f88c3723-45f4-4362-9d74-28256779dbf4'],
      ])
      const trees = data.presets.find(p => p.id === pair[1].presetId).config.trees
      assert.deepEqual([trees.species, trees.seed, trees.placement.minDist, trees.placement.maxDist], ['redMaple', 8812, 5, 6])
      assert.equal((await request('modelId=1&versionId=9778')).status, 404)
      assert.equal((await request('modelId=2&versionId=9779')).status, 404)
      assert.equal((await request('modelId=1')).status, 400)
      assert.equal((await request('modelId=1&versionId=9779', 'POST')).status, 405)
      await fiber.dispose()
      assert.equal(routes.size, 0)
      assert.ok(!ctx.get(vegetationService))
    }
  } finally { await ctx.fiber.dispose() }
})
