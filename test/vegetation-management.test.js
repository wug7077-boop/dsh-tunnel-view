import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/vegetation'

test('管理事务按修订和发布面核对，重启后保留草稿字段和绑定且隔离验收覆盖', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'vegetation-store-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const source = JSON.parse(await readFile(new URL('../fixtures/vegetation/scene-s0.json', import.meta.url)))
  const model = source.models[0]
  const [left, right] = model.meshes.filter(m => m.gltfNodeIndex === 71)
  const current = { ...model, glbUrl: '/test.glb', meshes: model.meshes.map(m => ({ ...m, assetMeshId: 1001822 })) }
  let inventory = [current]
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  ctx.provide('tunnelSceneAssets', { listPublishedModels: async () => inventory })
  t.after(() => ctx.fiber.dispose())
  const options = { stateFile: join(stateDir, 'config.sqlite'), acceptanceEnablePresetIds: [right.presetId] }
  let fiber = ctx.plugin(plugin, options)
  await fiber.await()
  const path = '/twin/api/vegetation/admin'
  const server = createServer((req, res) => routes.get(new URL(req.url, 'http://localhost').pathname).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + path
  const read = () => fetch(url).then(res => res.json())
  const post = async (revision, body, headers = {}) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ expectRevision: revision, ...body }) })
    return { status: res.status, ...await res.json() }
  }
  const state = await read()
  assert.equal(state.revision, 1)
  assert.equal(state.presets.length, 5)
  assert.equal(state.models.flatMap(m => m.meshes).filter(m => m.presetId).length, 7)
  const reference = state.presets.find(row => row.id === right.presetId)
  assert.equal(reference.config.enabled, false)
  assert.equal((await ctx.get('tunnelSceneVegetation').resolve(model.modelId, model.versionId)).presets.find(p => p.id === right.presetId).config.enabled, true)
  const config = structuredClone(reference.config)
  config.trees.controls = { futureControl: 0.125 }
  config.futureExtension = { custom: [1, '叶片'] }
  const create = { operation: 'create', name: '独立草稿', config }
  assert.equal((await post(1, create, { origin: 'https://example.invalid' })).status, 403)
  const race = await Promise.all([post(1, create), post(1, create)])
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409])
  const id = race.find(r => r.status === 200).presetId
  const target = m => ({ modelId: model.modelId, versionId: model.versionId, sha256: model.sha256,
    gltfNodeIndex: m.gltfNodeIndex, gltfMeshIndex: m.gltfMeshIndex, primitiveIndex: m.primitiveIndex })
  const bind = { operation: 'bind', presetId: id, target: target(left) }
  assert.equal((await post(2, { ...bind, target: { ...bind.target, sha256: '0'.repeat(64) } })).status, 409)
  assert.equal((await post(2, bind)).revision, 3)
  assert.equal((await post(3, { operation: 'delete', presetId: id })).status, 409)
  const fork = { operation: 'fork-and-bind', target: target(right), presetId: right.presetId, name: '仅修改右面', config }
  assert.equal((await post(3, { ...fork, presetId: id })).status, 409)
  const copied = await post(3, fork)
  assert.equal(copied.revision, 4)
  inventory = []
  assert.equal((await post(4, { ...bind, presetId: null })).status, 409)
  inventory = [current]
  await fiber.dispose()
  fiber = ctx.plugin(plugin, { stateFile: options.stateFile })
  await fiber.await()
  const restarted = await read()
  assert.equal(restarted.revision, 4)
  assert.deepEqual(restarted.presets.find(p => p.id === copied.presetId).config, config)
  const live = await ctx.get('tunnelSceneVegetation').resolve(model.modelId, model.versionId)
  assert.equal(live.presets.find(p => p.id === right.presetId).config.enabled, false)
  assert.deepEqual(live.meshes.filter(m => m.gltfNodeIndex === 71).map(m => m.presetId), [id, copied.presetId])
  assert.equal((await post(4, { ...bind, presetId: null })).revision, 5)
  assert.equal((await post(5, { operation: 'delete', presetId: id })).revision, 6)
  const exported = await (await routes.get(path + '/export').resource(new Request(url + '/export'))).json()
  assert.equal(exported.revision, 6)
  assert.deepEqual(exported.vegetationPresets.find(p => p.id === copied.presetId).config, config)
  const fade = config.trees.farCard.farFade = { enabled: true, autoDistance: false, grain: 8.5, distance: { start: 5, end: 15 } }
  assert.equal((await post(6, create)).status, 400)
  fade.autoDistance = true
  fade.distance.end = 0
  assert.equal((await post(6, create)).status, 200)
  const importPath = url + '/import'
  const send = async (revision, body, headers = {}) => {
    const res = await fetch(importPath, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...body, expectRevision: revision }) })
    return { status: res.status, ...await res.json() }
  }
  const method = await fetch(importPath, { method: 'GET' })
  assert.equal(method.status, 405)
  assert.equal(method.headers.get('allow'), 'POST')
  await method.text()
  // 导入先整体校验：结构不对或任一预设非法整批 400；修订过期 409；跨源 403。
  assert.equal((await send(7, { kind: 'other', version: 1, vegetationPresets: [{ name: 'x', config: {} }] })).status, 400)
  assert.equal((await send(7, { ...exported, vegetationPresets: [] })).status, 400)
  assert.equal((await send(7, { ...exported, vegetationPresets: [{ ...exported.vegetationPresets[0], name: '' }] })).status, 400)
  assert.equal((await send(6, exported)).status, 409)
  assert.equal((await send(7, exported, { origin: 'https://example.invalid' })).status, 403)
  const beforeImport = await read()
  const batch = { ...exported, vegetationPresets: [...exported.vegetationPresets, { ...exported.vegetationPresets[0], name: '全新导入' }] }
  const result = await send(7, batch)
  assert.equal(result.revision, 8)
  assert.deepEqual(result.imported.map(row => [row.name, row.originalName]),
    [...exported.vegetationPresets.map(row => [row.name + '（导入）', row.name]), ['全新导入', '全新导入']])
  assert.deepEqual(result.skipped, [])
  const afterImport = await read()
  assert.deepEqual(afterImport.presets.filter(row => beforeImport.presets.some(p => p.id === row.id)), beforeImport.presets)
  // 重复导入同一文件：已有名称与「（导入）」后缀都被占用时跳过，不静默覆写。
  const repeat = await send(8, batch)
  assert.equal(repeat.revision, 9)
  assert.deepEqual(repeat.imported.map(row => row.name), ['全新导入（导入）'])
  assert.deepEqual(repeat.skipped.map(row => row.name), exported.vegetationPresets.map(row => row.name))
})
