import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
import * as formal from 'dsh-tunnel-view/formal-scene'
import * as vegetation from 'dsh-tunnel-view/vegetation'
import { registerTerrainContributor } from '../dist/terrain-plugin.js'

const fixture = JSON.parse(await readFile(new URL('../fixtures/vegetation/scene-s0.json', import.meta.url)))
const [asset, other] = fixture.models
const ground = { ...asset, sha256: 'a'.repeat(64), assetSource: 'terrain' }
const root = '/twin/api/vegetation'
const target = (model, mesh) => ({ assetSource: model.assetSource ?? 'assets', modelId: model.modelId,
  versionId: model.versionId, sha256: model.sha256, gltfNodeIndex: mesh.gltfNodeIndex,
  gltfMeshIndex: mesh.gltfMeshIndex, primitiveIndex: mesh.primitiveIndex })

async function host(t, { directory, formalOnline = true, storage = {} } = {}) {
  const ctx = new Context(), routes = new Map(), claims = []
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const published = m => ({ ...m, glbUrl: '/example.glb' })
  const geometry = { name: asset.modelName, assetKey: asset.sha256, modelId: asset.modelId,
    versionId: asset.versionId, url: '/example.glb', bytes: 25 }
  ctx.provide('tunnelSceneAssets', {
    listSpaces: async () => [], listPublishedModels: async () => [asset, other].map(published),
    resolve: async queries => queries.map(() => ({ assets: [geometry, geometry], issues: [],
      models: [{ modelId: asset.modelId, versionId: asset.versionId }] })),
  })
  ctx.provide('tunnelTerrain', {
    listPublishedModels: async () => [published(ground)], registerReferenceGuard: () => () => {},
    async withModelReferenceFence(id, work) {
      claims.push(['enter', id])
      try { return await work([published(ground)]) } finally { claims.push(['exit', id]) }
    },
  })
  if (formalOnline) {
    await ctx.plugin(formal, { stateFile: ':memory:', ...storage }).await()
    registerTerrainContributor(ctx, { resolveForContainer: async id => id !== 'scene-s1' ? null : ({
      revision: 1, containerId: id, asset: { ...geometry, terrainModelId: ground.modelId,
        terrainVersionId: ground.versionId, assetKey: ground.sha256 },
    }) })
  } else if (directory) ctx.provide('tunnelFormalContainerDirectory', directory)
  await ctx.plugin(vegetation, { stateFile: ':memory:', ...storage }).await()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname
    const route = routes.get(path) ?? [...routes.values()].find(r => r.kind === 'prefix' && path.startsWith(r.path + '/'))
    if (!route) { res.writeHead(404).end(); return }
    if (route.handler) return route.handler(req, res)
    const reply = await route.resource(new Request(url, { method: req.method }))
    res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = async (path, method = 'GET', body, status = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const data = await response.json()
    assert.ok([status].flat().includes(response.status), method + ' ' + path + ' HTTP ' + response.status + ' ' + JSON.stringify(data).slice(0, 200))
    return data
  }
  const get = (path, status) => request(root + path, 'GET', undefined, status)
  const write = async (path, method, body = {}, status = 200) => request(root + path, method,
    { expectRevision: (await get('/overview')).revision, ...body }, status)
  return { ctx, claims, request, get, write }
}

test('按容器反查工程与地形，三屏同模型独立装配，预设与绑定变更仅影响对应槽', async t => {
  const { ctx, get, write, request } = await host(t)
  const directory = ctx.get('tunnelFormalContainerDirectory')
  const refs = await directory.resolveContainerModels('scene-s1')
  assert.deepEqual(refs.models, [asset, ground].map(m => ({ assetSource: m.assetSource ?? 'assets',
    modelId: m.modelId, versionId: m.versionId, sha256: m.sha256 })))
  assert.equal(refs.generation, (await directory.listContainers()).find(c => c.id === 'scene-s1').generation)
  assert.equal(await directory.resolveContainerModels('missing'), null)
  const state = await get('/overview')
  assert.equal(state.containerBindings.length, state.containers.length)
  assert.ok(state.containerBindings.every(b => b.instanceId === 'default' && b.enabled && !b.orphan))
  const copy = await write('/instances', 'POST', { name: '独立植被', copyFromInstanceId: 'default' })
  const path = '/instances/' + copy.id
  const source = asset.meshes.find(m => m.presetId)
  const recipe = fixture.presets.find(p => p.id === source.presetId)
  const fork = await write(path + '/bindings/fork', 'POST', { target: target(asset, source), presetId: recipe.id,
    name: '分屏树木', config: recipe.config })
  await write('/containers/scene-s2', 'PUT', { instanceId: copy.id, enabled: true })
  await write('/containers/scene-s3', 'PUT', { instanceId: 'default', enabled: false })
  const board = () => request('/twin/api/formal-scene?layout=layout-work')
  const first = await board(), key = 'assets:' + asset.modelId + '/' + asset.versionId
  const [left, center, right] = first.slots
  const preset = slot => slot.vegetationInputs[key].meshes.find(m => m.meshNodeId === source.meshNodeId).presetId
  assert.equal(preset(left), recipe.id)
  assert.equal(preset(center), fork.id)
  assert.deepEqual(right.vegetationInputs, {})
  assert.equal(first.vegetationInputs[key].sha256, asset.sha256)
  const { reloadMode, broadcastChannel } = first.contributors.find(c => c.key === 'vegetation')
  assert.deepEqual([reloadMode, broadcastChannel], ['rebuild-slot', 'tunnel-vegetation'])
  const fingerprints = layout => layout.slots.map(s => s.contributions.vegetation.fingerprint)
  const before = fingerprints(first)
  await write('/presets/' + fork.id, 'PUT', { name: '修改后的分屏树木', config: fork.config })
  const after = fingerprints(await board())
  assert.deepEqual(after.map((hash, i) => hash !== before[i]), [false, true, false])
  const query = '?modelId=' + asset.modelId + '&versionId=' + asset.versionId
  assert.equal((await get(query + '&containerId=scene-s2')).meshes.find(m => m.meshNodeId === source.meshNodeId).presetId, fork.id)
  await get(query + '&containerId=scene-s3', 404)
  await get(query + '&containerId=scene-s2&instanceId=default', 400)
  await get(query + '&instanceId=default&instanceId=default', 400)
  await get(query + '&instanceId=' + copy.id)
  const visible = await get(path + '/meshes?containerId=scene-s1')
  assert.deepEqual(visible.models.map(m => m.assetSource), ['assets', 'terrain'])
  assert.equal(visible.models[0].meshes.find(m => m.meshNodeId === source.meshNodeId).presetId, fork.id)
  assert.ok((await get(path + '/meshes')).models.some(m => m.modelId === other.modelId))
  await get(path + '/meshes?containerId=missing', 404)
  await get('/instances/missing/meshes', 404)
  const preview = id => request('/twin/api/formal-scene/containers/preview', 'POST', { id, spaceIds: null })
  assert.equal((await preview('scene-s2')).models[0].vegetationBound, true)
  assert.ok(!(await preview('scene-s3')).models[0].vegetationBound)
  const created = await request('/twin/api/formal-scene/containers', 'POST', { name: '新容器' })
  const bind = '/containers/' + created.id
  assert.equal((await get(bind)).binding, null)
  await write(bind, 'PUT', { instanceId: copy.id, enabled: true })
  const del = confirm => request('/twin/api/formal-scene/containers/' + created.id, 'DELETE', { expectRevision: created.revision, confirm })
  const prompt = await del(false)
  assert.ok(prompt.bindings.some(b => b.pluginId === 'vegetation' && b.summary.includes(copy.name)))
  assert.equal((await del(true)).deleted, true)
  assert.ok(!(await get('/containers')).containerBindings.some(b => b.containerId === created.id))
})

test('植被 REST 原子多面绑定、修订冲突、引用保护和正式目录代次清理', async t => {
  const live = ['a', 'b', 'c'].map(id => ({ id, name: id, generation: 'first', enabled: true }))
  let guarded = false, guardCount = 0
  const directory = { listContainers: async () => live, withBindingWrite: async run => {
    assert.equal(guarded, false)
    guarded = true
    guardCount++
    try { await run() } finally { guarded = false }
  } }
  const { get, write, claims } = await host(t, { formalOnline: false, directory })
  const instance = await write('/instances', 'POST', { name: '独立' })
  const path = '/instances/' + instance.id
  await write(path, 'PUT', { name: '新名称' })
  assert.equal((await get('/instances')).instances.find(i => i.id === instance.id).name, '新名称')
  await write('/instances/missing', 'PUT', { name: '无效' }, 404)
  await write('/instances', 'POST', { name: '无效', copyFromInstanceId: 'missing' }, 404)
  await write('/instances/default', 'DELETE', {}, 409)
  const [old, second] = (await get('/presets')).presets
  const preset = await write('/presets', 'POST', { name: '副本', config: old.config })
  const rows = [asset, ground].map((m, i) => ({ target: target(m, m.meshes[0]), presetId: i ? second.id : preset.id }))
  const saved = await write(path + '/bindings', 'PUT', { bindings: rows })
  assert.deepEqual(claims, [['enter', ground.modelId], ['exit', ground.modelId]])
  await write('/containers/a', 'PUT', { expectRevision: saved.revision - 1, enabled: true, instanceId: instance.id }, 409)
  await write(path + '/bindings', 'PUT', { bindings: [{ ...rows[0], presetId: null }, { ...rows[1], presetId: 'missing' }] }, 404)
  const state = await get('/overview')
  assert.equal(state.revision, saved.revision)
  assert.equal(state.instances.find(i => i.id === instance.id).boundMeshCount, 2)
  assert.deepEqual(state.presets.find(p => p.id === preset.id).boundInstances,
    [{ id: instance.id, name: '新名称', boundMeshCount: 1 }])
  const before = guardCount
  await write('/containers/a', 'PUT', { instanceId: instance.id, enabled: true })
  assert.equal(guardCount, before + 1)
  await write('/containers/a', 'PUT', { instanceId: 'missing', enabled: false }, 404)
  await write('/containers/missing', 'PUT', { instanceId: instance.id, enabled: true }, 404)
  await write(path, 'DELETE', {}, 409)
  await write('/presets/' + preset.id, 'DELETE', {}, 409)
  await write(path + '/bindings', 'PUT', { ...rows[0], presetId: null })
  await write('/presets/' + preset.id, 'DELETE')
  await get(path + '/meshes?containerId=a', 503)
  live[1].generation = 'second'
  live.pop()
  assert.deepEqual((await get('/overview')).containerBindings.filter(b => b.orphan).map(b => b.containerId), ['b', 'c'])
  assert.equal((await write('/orphans/cleanup', 'POST')).removed, 2)
  assert.deepEqual((await get('/containers')).containerBindings.map(b => b.containerId), ['a'])
  await write('/containers/a', 'DELETE')
  await write(path, 'DELETE')
  assert.ok(!(await get('/instances')).instances.some(i => i.id === instance.id))
})

test('排队写入期间容器已重建，旧请求返回 409 并保留原代次', async t => {
  let generation = 'first', changeOnLock = false
  const directory = {
    listContainers: async () => [{ id: 'shared', name: '容器', enabled: true, generation }],
    withBindingWrite: async run => {
      if (changeOnLock) generation = 'second'
      return run()
    },
  }
  const { write, get } = await host(t, { formalOnline: false, directory })
  changeOnLock = true
  await write('/containers/shared', 'PUT', { instanceId: 'default', enabled: false }, 409)
  const { binding } = await get('/containers/shared')
  assert.equal(binding.containerGeneration, 'first')
  assert.equal(binding.orphan, true)
})

test('PostgreSQL 共享正式目录事务，复制后并发同修订写仅提交一次', { skip: !databaseUrl }, async t => {
  const { config } = await postgresFixture(t)
  await t.test('双请求竞争', async child => {
    const { write, get, request } = await host(child, { storage: config })
    const snapshot = await get('/overview')
    assert.ok(snapshot.containerBindings.length > 0)
    const copy = await write('/instances', 'POST', { name: '复制默认', copyFromInstanceId: 'default' })
    assert.equal((await get('/instances')).instances.find(i => i.id === copy.id).boundMeshCount, 7)
    const body = { enabled: true, instanceId: copy.id, expectRevision: copy.revision }
    const results = await Promise.all(['scene-s0', 'scene-s1'].map(id =>
      request(root + '/containers/' + id, 'PUT', body, [200, 409])))
    assert.equal(results.filter(row => row.instanceId === copy.id).length, 1)
    assert.equal((await get('/overview')).revision, copy.revision + 1)
  })
})

test('共享管理页不再依赖植被渲染器', async () => {
  assert.doesNotMatch(await readFile(new URL('../src/admin-pages.ts', import.meta.url), 'utf8'), /vegetation-renderer/)
})
