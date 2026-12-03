import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/vegetation'
import { vegetationPath, vegetationService } from 'dsh-tunnel-view/vegetation-contract'

test('旧单模型快照的绑定、覆盖摘要和独立路由生命周期兼容', async () => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.equal(route.kind, /^\/twin\/api\/vegetation\/(overview|presets|instances|containers|orphans)$/.test(route.path) ? 'prefix' : 'exact')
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
      const fiber = ctx.plugin(plugin, {
        stateFile: ':memory:',
        snapshotFile: new URL('../fixtures/vegetation/terrain.json', import.meta.url).pathname,
        acceptanceEnablePresetIds: enabledPresetIds,
      })
      await fiber.await()
      const service = ctx.get(vegetationService)
      assert.ok(!await service.hasBindings(9757, 9764))
      const data = await (await request('modelId=1&versionId=9779')).json()
      assert.deepEqual(data, await service.resolve(1, 9779))
      assert.deepEqual(await (await request('modelId=1&versionId=9779&source=assets')).json(), data)
      assert.equal((await request('modelId=1&versionId=9779&source=terrain')).status, 404)
      for (const source of ['invalid', '', 'assets&source=terrain'])
        assert.equal((await request('modelId=1&versionId=9779&source=' + source)).status, 400)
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

test('总览全部植被绑定来自两个真实版本；同一启用清单只覆盖六个面', async () => {
  const ctx = new Context()
  let route
  ctx.provide('webServer', { register(value) { route = value; return () => { route = undefined } } })
  const original = JSON.parse(readFileSync(new URL('../fixtures/vegetation/scene-s0.json', import.meta.url), 'utf8'))
  const ids = ['9d028d8d-d0d1-4ca7-9145-90c358e397d5', 'f88c3723-45f4-4362-9d74-28256779dbf4']
  const digest = value => createHash('sha256').update(JSON.stringify(value, null, 2) + '\n').digest('hex')
  try {
    for (const enable of [false, true]) {
      const fiber = ctx.plugin(plugin, { stateFile: ':memory:', acceptanceEnablePresetIds: enable ? ids : [] })
      await fiber.await()
      const service = ctx.get(vegetationService)
      assert.equal(await service.hasBindings(1, 9779), true)
      assert.equal(await service.hasBindings(9757, 9764), true)
      assert.equal(await service.hasBindings(9757, 9764, 'terrain'), false)
      assert.equal(await service.resolve(9757, 9764, 'terrain'), null)
      assert.equal(await service.hasBindings(9757, 9779), false)
      const response = await route.resource(new Request('http://localhost' + vegetationPath + '?modelId=9757&versionId=9764'))
      assert.equal(response.status, 200)
      const roadside = await response.json()
      assert.deepEqual(roadside, await service.resolve(9757, 9764))
      assert.equal(roadside.sha256, 'ae97ca834968b05c798101fd5f1e0c9b015cb4b83065af930e47b4db5950efda')
      const terrain = await service.resolve(1, 9779)
      const enabled = mesh => roadside.presets.find(row => row.id === mesh.presetId)?.config.enabled
      assert.deepEqual(roadside.meshes.map(mesh =>
        [mesh.meshNodeId, mesh.gltfNodeIndex, mesh.gltfMeshIndex, mesh.primitiveIndex, enabled(mesh)]), [
        [1716520, 2, 2, 0, false], [1716538, 20, 18, 0, enable],
      ])
      const bound = [...roadside.meshes, ...terrain.meshes].filter(mesh => mesh.presetId)
      assert.equal(bound.length, 7)
      assert.equal(bound.filter(enabled).length, enable ? 6 : 0)
      const effective = structuredClone(original)
      if (enable) for (const preset of effective.presets) {
        if (ids.includes(preset.id)) preset.config.enabled = true
      }
      for (const view of [terrain, roadside]) {
        const { provenance, ...snapshot } = view
        assert.equal(provenance.catalogSourceSha256, digest(original))
        assert.equal(provenance.catalogEffectiveSha256, digest(effective))
        assert.equal(provenance.effectiveSha256, digest(snapshot))
        assert.equal(provenance.sourceSha256, digest({ ...snapshot, presets: original.presets }))
      }
      await fiber.dispose()
    }
    const { positioning, tagId } = original.placements.find(row => row.modelId === 9757 && row.versionId === 9764)
    assert.deepEqual([tagId, positioning.source, positioning.offsetX, positioning.offsetY, positioning.offsetZ,
      positioning.rotation], [10863, 'legacy-offset-v1', 0, 105.2, 70, [0, 0, 0]])
  } finally { await ctx.fiber.dispose() }
})
