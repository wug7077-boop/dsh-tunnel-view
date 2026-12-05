import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Client } from 'minio'
import { Context } from '@deepseek-ai/cordis'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'
import * as formal from 'dsh-tunnel-view/formal-scene'
import * as vegetation from 'dsh-tunnel-view/vegetation'
import { registerTerrainContributor } from '../dist/terrain-plugin.js'

import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'
import { openTerrainStore } from '../dist/terrain-store.js'
import { mountContainerPanel } from '../web/vegetation/container-panel.js'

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
  const removeTerrain = ctx.provide('tunnelTerrain', {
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
  return { ctx, claims, removeTerrain, request, get, write, url: 'http://127.0.0.1:' + server.address().port }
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
  const saved = await write(path + '/bindings/batch', 'POST', { bindings: rows })
  assert.deepEqual(claims, [['enter', ground.modelId], ['exit', ground.modelId]])
  await write('/containers/a', 'PUT', { expectRevision: saved.revision - 1, enabled: true, instanceId: instance.id }, 409)
  await write(path + '/bindings', 'PUT', { bindings: [{ ...rows[0], presetId: null }, { ...rows[1], presetId: 'missing' }] }, 404)
  const priorMeshes = await get(path + '/meshes')
  await write(path + '/bindings', 'PUT', { bindings: [rows[0], { ...rows[0], presetId: second.id }] }, 400)
  assert.deepEqual(await get(path + '/meshes'), priorMeshes)
  await write(path + '/bindings', 'PUT', { ...rows[1], target: { ...rows[1].target, versionId: 0 } }, 400)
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

async function verifyTerrainCopy({ get, write, ctx }, terrain, publishNext) {
  const service = ctx.get('tunnelTerrain')
  const calls = []
  service.withModelReferenceFence = (id, run) => terrain.withModelReferenceFence(id, async models => {
    calls.push(['enter', id])
    try { return await run(models) } finally { calls.push(['exit', id]) }
  })
  const models = (await terrain.listPublishedModels()).sort((a, b) => b.modelId - a.modelId)
  const [high, low] = models
  const presetId = (await get('/presets')).presets[0].id
  const bindings = models.map(m => ({ target: target({ ...m, assetSource: 'terrain' }, m.meshes[0]), presetId }))
  const source = await write('/instances', 'POST', { name: '地形来源' })
  await write('/instances/' + source.id + '/bindings', 'PUT', { bindings })
  calls.length = 0
  const copy = await write('/instances', 'POST', { name: '已发布', copyFromInstanceId: source.id })
  assert.deepEqual(calls, [['enter', low.modelId], ['enter', high.modelId], ['exit', high.modelId], ['exit', low.modelId]])
  assert.equal((await get('/instances')).instances.find(i => i.id === copy.id).boundMeshCount, 2)
  await publishNext(low)
  const before = await get('/instances')
  await write('/instances', 'POST', { name: '已退役', copyFromInstanceId: copy.id }, 409)
  assert.deepEqual(await get('/instances'), before)
}

test('复制仅接受仍发布的地形版本，并按模型编号依次持有所有引用锁', async t => {
  const h = await host(t)
  const models = [ground, { ...ground, modelId: ground.modelId + 1 }]
  await verifyTerrainCopy(h, { listPublishedModels: async () => models,
    withModelReferenceFence: (id, work) => work(models.filter(m => m.modelId === id)),
  }, async low => { models[models.indexOf(low)] = { ...low, versionId: low.versionId + 1 } })
})

test('等待复制锁时来源绑定被解除，过期复制回滚', { timeout: 10000 }, async t => {
  const { get, write, ctx } = await host(t)
  const source = await write('/instances', 'POST', { name: '复制来源' })
  const path = '/instances/' + source.id + '/bindings'
  const identity = target(ground, ground.meshes[0])
  const { revision } = await write(path, 'PUT', { target: identity, presetId: (await get('/presets')).presets[0].id })
  const terrain = ctx.get('tunnelTerrain')
  const fence = terrain.withModelReferenceFence.bind(terrain)
  t.mock.method(terrain, 'withModelReferenceFence', (id, work) => fence(id, async inventory => {
    await write(path, 'PUT', { target: identity, presetId: null })
    return work(inventory)
  }))
  const before = await get('/instances')
  await write('/instances', 'POST', { name: '过期复制', copyFromInstanceId: source.id }, 409)
  const after = await get('/instances')
  assert.equal(after.instances.length, before.instances.length)
  assert.equal(after.revision, revision + 1)
})

const remoteTerrain = { skip: !databaseUrl || !process.env.TERRAIN_TEST_STORAGE_CONFIG }

async function terrainCopyFixture(t) {
  const { config, database } = await postgresFixture(t)
  const settings = JSON.parse(await readFile(config.storageConfigFile))
  settings.objectStore = JSON.parse(await readFile(process.env.TERRAIN_TEST_STORAGE_CONFIG)).objectStore
  await writeFile(config.storageConfigFile, JSON.stringify(settings))
  return { config, database, objectStore: settings.objectStore }
}

test('PostgreSQL 和 MinIO 上传新版地形后拒绝复制旧绑定', remoteTerrain, async t => {
  const { config } = await terrainCopyFixture(t)
  await t.test('地形复制事务', async child => {
    const terrain = await openTerrainStore(config)
    child.after(async () => {
      try {
        for (const model of (await terrain.snapshot()).models) await terrain.deleteModel(model.id, model.revision)
      } finally { await terrain.close() }
    })
    const h = await host(child, { formalOnline: false, storage: config })
    const bytes = minimalGlb()
    const upload = async (model, version) => {
      const reserved = await terrain.reserve(model.id, { version, fileName: 'ground.glb', fileSize: bytes.length,
        expectRevision: model.revision })
      await terrain.upload(reserved.versionId, reserved.uploadToken, [bytes])
    }
    for (const name of ['first', 'second']) await upload(await terrain.createModel(name), 'v1')
    await verifyTerrainCopy(h, terrain, async low => {
      const model = (await terrain.snapshot()).models.find(m => m.id === low.modelId)
      await upload(model, 'v2')
    })
  })
})

test('复制持有 A 的引用锁并等待 B 时，另一连接无法发布或切换 A 的版本', remoteTerrain, async t => {
  const { config, database, objectStore } = await terrainCopyFixture(t)
  await t.test('两次读取的当前版本必须同时有效', async child => {
    const reader = await openTerrainStore(config)
    child.after(() => reader.close())
    const writer = await openTerrainStore(config)
    child.after(async () => {
      try {
        for (const model of (await writer.snapshot()).models) await writer.deleteModel(model.id, model.revision)
      } finally { await writer.close() }
    })
    const { ctx, get, write } = await host(child, { formalOnline: false, storage: config })
    const service = ctx.get('tunnelTerrain')
    service.withModelReferenceFence = (id, run) => reader.withModelReferenceFence(id, run)
    const bytes = minimalGlb()
    const reserve = (model, version) => writer.reserve(model.id, {
      version, fileName: 'ground.glb', fileSize: bytes.length, expectRevision: model.revision,
    })
    const upload = slot => writer.upload(slot.versionId, slot.uploadToken, [bytes])
    const a0 = await upload(await reserve(await writer.createModel('A'), 'v0'))
    const a1 = await upload(await reserve(a0.model, 'v1'))
    const b1 = await upload(await reserve(await writer.createModel('B'), 'v1'))
    const presetId = (await get('/presets')).presets[0].id
    const source = await write('/instances', 'POST', { name: 'source' })
    const bindings = (await reader.listPublishedModels()).map(m => ({
      target: target({ ...m, assetSource: 'terrain' }, m.meshes[0]), presetId,
    }))
    await write('/instances/' + source.id + '/bindings', 'PUT', { bindings })
    const b2 = await upload(await reserve(b1.model, 'v2'))
    const a2 = await reserve(a1.model, 'v2')
    const slot = () => database.query('SELECT object_key FROM tunnel_view.terrain_versions WHERE id = $1', [a2.versionId])
    const [{ object_key: failedKey }] = (await slot()).rows
    const currentVersions = async () => (await writer.snapshot()).models.map(m => m.currentVersionId)
    assert.deepEqual(await currentVersions(), [a1.versionId, b2.versionId])

    const claims = []
    const versionsAtClaim = []
    let publication, versionSwitch
    service.withModelReferenceFence = (id, run) => reader.withModelReferenceFence(id, async inventory => {
      claims.push(id)
      if (id === a1.model.id) {
        // Perform both competing writes after copy reads A and before it acquires B.
        publication = await upload(a2).then(() => 'published', error => error.status)
        versionSwitch = await writer.switchVersion(id, a0.versionId, a2.revision)
          .then(() => 'switched', error => error.status)
        versionsAtClaim.push(await currentVersions())
        await writer.switchVersion(b1.model.id, b1.versionId, b2.model.revision)
      } else {
        versionsAtClaim.push(await currentVersions())
      }
      return run(inventory)
    })
    const copy = await write('/instances', 'POST', { name: 'copy', copyFromInstanceId: source.id })
    assert.equal(publication, 409)
    assert.equal(versionSwitch, 409)
    assert.deepEqual(claims, [a1.model.id, b1.model.id])
    assert.deepEqual(versionsAtClaim, [[a1.versionId, b2.versionId], [a1.versionId, b1.versionId]])
    const refs = await ctx.get('tunnelSceneVegetation').activeTerrainBindings(copy.id)
    assert.deepEqual(refs.map(ref => ref.versionId), [a1.versionId, b1.versionId])

    assert.equal((await slot()).rowCount, 0)
    await assert.rejects(new Client(objectStore).statObject(objectStore.bucket, failedKey), { code: 'NotFound' })
    await assert.rejects(upload(a2), { status: 404 })
    const retry = await reserve({ ...a1.model, revision: a2.revision }, 'v2')
    await upload(retry)
    assert.deepEqual(await currentVersions(), [retry.versionId, b1.versionId])
  })
})

test('旧管理页删除无引用预设，位置变化保留分屏预设修订和贡献指纹', async t => {
  const { get, write, request } = await host(t)
  const config = (await get('/presets')).presets[0].config
  const unused = await write('/presets', 'POST', { name: 'unused', config })
  const used = await write('/presets', 'POST', { name: 'used', config })
  const instance = await write('/instances', 'POST', { name: '独立分屏' })
  await write('/instances/' + instance.id + '/bindings', 'PUT', { target: target(asset, asset.meshes[0]), presetId: used.id })
  await write('/containers/scene-s2', 'PUT', { instanceId: instance.id, enabled: true })
  const fingerprint = async () => (await request('/twin/api/formal-scene?layout=layout-work')).slots[1].contributions.vegetation.fingerprint
  const before = await fingerprint()
  await write('/admin', 'POST', { operation: 'delete', presetId: unused.id })
  assert.equal((await get('/presets')).presets.find(p => p.id === used.id).revision, used.revision)
  assert.equal(await fingerprint(), before)
})

test('无写锁目录拒绝容器绑定与孤立绑定清理', async t => {
  const directory = { listContainers: async () => [{ id: 'shared', enabled: true, generation: 'first' }] }
  const { get, write } = await host(t, { formalOnline: false, directory })
  const before = await get('/containers')
  for (const [path, method] of [['/containers/shared', 'PUT'], ['/orphans/cleanup', 'POST']]) {
    const reply = await write(path, method, { enabled: false, instanceId: 'default' }, 503)
    assert.equal(reply.message, '正式场景目录暂不支持原子绑定写入。')
  }
  assert.deepEqual(await get('/containers'), before)
})

test('管理路由在解析请求体前返回 405 和完整的 Allow', async t => {
  const { url } = await host(t)
  for (const [path, method, allow] of [
    ['/overview', 'PATCH', 'GET'], ['/presets', 'DELETE', 'GET, POST'], ['/presets/example', 'GET', 'PUT, DELETE'],
    ['/instances', 'PUT', 'GET, POST'], ['/instances/default', 'POST', 'PUT, DELETE'],
    ['/instances/default/meshes', 'PUT', 'GET'], ['/instances/default/bindings', 'GET', 'PUT'],
    ['/instances/default/bindings/fork', 'PATCH', 'POST'], ['/containers', 'POST', 'GET'],
    ['/containers/example', 'POST', 'GET, PUT, DELETE'], ['/orphans/cleanup', 'GET', 'POST'],
  ]) {
    const response = await fetch(url + root + path, { method })
    assert.equal(response.status, 405, path)
    assert.equal(response.headers.get('allow'), allow, path)
    await response.text()
  }
})

test('地形离线后只允许按已存身份与修订清理实例绑定', async t => {
  const { get, write, removeTerrain } = await host(t)
  const path = '/instances/default/bindings'
  const config = (await get('/presets')).presets[0].config
  const preset = await write('/presets', 'POST', { name: '历史引用', config })
  const row = { target: target(ground, ground.meshes[0]), presetId: preset.id }
  const { revision } = await write(path, 'PUT', row)
  await removeTerrain()
  assert.equal((await get('/overview')).terrainOnline, false)
  await write(path, 'PUT', row, 409)
  await write(path + '/fork', 'POST', { ...row, name: '无效', config }, 409)
  await write(path, 'PUT', { ...row, presetId: null, expectRevision: revision - 1 }, 409)
  await write(path, 'PUT', { target: { ...row.target, sha256: 'b'.repeat(64) }, presetId: null }, 409)
  await write(path + '/batch', 'POST', { bindings: [{ ...row, presetId: null }] })
  await write('/presets/' + preset.id, 'DELETE')
})

test('限定容器的网格保留实际 GLB，并分开列出旧摘要绑定', async t => {
  const { ctx, get, write } = await host(t)
  const preset = await write('/presets', 'POST', { name: '待清理', config: fixture.presets[0].config })
  const mesh = asset.meshes.find(m => m.presetId)
  const identity = target(asset, mesh)
  const path = '/instances/default/bindings'
  await write(path, 'PUT', { target: identity, presetId: preset.id })
  const sibling = await write('/instances', 'POST', { name: '另一个实例' })
  const siblingPath = '/instances/' + sibling.id
  await write(siblingPath + '/bindings', 'PUT', { target: identity, presetId: preset.id })
  const publisher = ctx.get('tunnelSceneAssets')
  const sha256 = 'f'.repeat(64), glbUrl = '/changed.glb'
  const primitive = { ...asset.meshes[0], primitiveIndex: 123 }
  publisher.listPublishedModels = async () => [{ ...asset, sha256, glbUrl, meshes: [primitive] }]
  publisher.resolve = async queries => queries.map(() => ({ assets: [{ modelId: asset.modelId,
    versionId: asset.versionId, assetKey: sha256 }], issues: [] }))
  const { models, staleBindings } = await get('/instances/default/meshes?containerId=scene-s1')
  const live = models.find(m => m.assetSource === 'assets')
  assert.deepEqual([live.sha256, live.glbUrl, live.meshes.map(m => [m.primitiveIndex, m.presetId])],
    [sha256, glbUrl, [[123, null]]])
  assert.equal(staleBindings.length, 1)
  assert.equal(staleBindings[0].sha256, asset.sha256)
  assert.ok(staleBindings[0].meshes.some(m => m.presetId === preset.id))
  assert.equal((await get('/instances/default/meshes')).staleBindings[0].sha256, asset.sha256)
  // 冲突模型同时列出旧摘要绑定的持有实例（含本实例与其他实例）及各自条数。
  const stale = staleBindings[0]
  const defaultName = (await get('/overview')).instances.find(row => row.id === 'default').name
  const holders = (await get('/instances/default/meshes')).models.find(m => m.sha256 === sha256).conflictInstances
  assert.deepEqual(Object.fromEntries(holders.map(row => [row.id, [row.name, row.staleCount]])), {
    default: [defaultName, stale.meshes.filter(m => m.presetId !== null).length],
    [sibling.id]: ['另一个实例', 1],
  })
  await write('/presets/' + preset.id, 'DELETE', {}, 409)
  await write(path, 'PUT', { target: identity, presetId: preset.id }, 409)
  await write(path + '/fork', 'POST', { target: identity, presetId: preset.id, name: '无效', config: preset.config }, 409)
  await write(path + '/batch', 'POST', { bindings: staleBindings[0].meshes.map(m => ({
    target: target(asset, m), presetId: null,
  })) })
  const newBinding = { target: target(live, live.meshes[0]), presetId: preset.id }
  const blocked = await get('/instances/default/meshes')
  assert.deepEqual(blocked.staleBindings, [])
  const conflict = blocked.models.find(m => m.sha256 === sha256)
  assert.equal(conflict.bindingConflict, true)
  // 本实例清理后只剩另一个实例持有旧摘要绑定。
  assert.deepEqual(conflict.conflictInstances, [{ id: sibling.id, name: '另一个实例', staleCount: 1 }])
  const siblingBefore = await get(siblingPath + '/meshes')
  await write(path, 'PUT', newBinding, 409)
  await write('/admin', 'POST', { operation: 'bind', ...newBinding }, 409)
  assert.deepEqual(await get(siblingPath + '/meshes'), siblingBefore)
  assert.equal(siblingBefore.staleBindings[0].meshes[0].presetId, preset.id)
  await write(siblingPath + '/bindings', 'PUT', { target: identity, presetId: null })
  const eligible = await get('/instances/default/meshes')
  const eligibleModel = eligible.models.find(m => m.sha256 === sha256)
  assert.equal(eligibleModel.bindingConflict, false)
  assert.equal('conflictInstances' in eligibleModel, false)
  await write(path, 'PUT', newBinding)
  const rebound = await get('/instances/default/meshes')
  assert.deepEqual(rebound.staleBindings, [])
  assert.deepEqual(rebound.models.find(m => m.sha256 === sha256).meshes.map(m => [m.primitiveIndex, m.presetId]),
    [[123, preset.id]])
  await write(path, 'PUT', { ...newBinding, presetId: null })
  await write('/presets/' + preset.id, 'DELETE')
})

test('容器植被插槽 卸载时中止 409 恢复请求，点击处理器正常结束', async t => {
  const OriginalOption = globalThis.Option
  globalThis.Option = class {}
  t.after(() => { if (OriginalOption) globalThis.Option = OriginalOption; else delete globalThis.Option })
  let click
  const listen = (_, listener) => { click = listener }
  const button = { addEventListener: listen }
  const elements = { select: { replaceChildren() {} }, input: {}, output: {}, '[data-summary]': {}, button }
  const bar = { addEventListener: listen, querySelector: key => elements[key] }
  const controller = new AbortController()
  const recovering = Promise.withResolvers()
  let count = 0
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    if (++count === 1) return Response.json({ revision: 1, instances: [], presets: [], containerBindings: [] })
    if (count === 2) return Response.json({ message: 'conflict' }, { status: 409 })
    recovering.resolve()
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  await mountContainerPanel({ querySelector: () => bar }, { signal: controller.signal, containerId: 'shared' })
  const saving = click({ target: { closest: () => button } })
  await recovering.promise
  controller.abort()
  await assert.doesNotReject(saving)
  assert.equal(elements.output.textContent, 'conflict')
})
