import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import { loadFormalCatalog } from '../dist/formal-scene-directory.js'
import { openTerrainStore } from '../dist/terrain-store.js'
import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'
import { registerTerrainContributor } from '../dist/terrain-plugin.js'
import { terrainExtensionModuleUrl } from 'dsh-tunnel-view/terrain-contract'

const pose = { position: [1, 2, 3], rotation: [0, 0.2, 0], transform: { upAxis: 'Y', forwardAxis: 'Z', scale: 1 } }
const bend = { enabled: true, bendStart: 1000, radius: 5000, fadeStart: 2000, fadeEnd: 3000 }
const sha256 = 'a'.repeat(64)
const ground = { containerId: 'scene-s0', revision: 7, extensionModuleUrl: terrainExtensionModuleUrl, bend,
  asset: { ...pose, terrainModelId: 5, terrainVersionId: 8, name: '地形', assetKey: sha256,
    url: '/twin/api/terrain/assets/8', bytes: 42, meshPattern: 'ground' } }

async function formalBoard(t, { legacy = false, placements = [], override = false, legacyAssets } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'formal-terrain-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const catalog = JSON.parse(await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url)))
  const overview = catalog.containers.find(row => row.id === 'scene-s0')
  const input = modelId => ({ modelId, tagId: 1, position: [0, 0, 0], rotation: [0, 0, 0] })
  catalog.legacyAssets = legacyAssets ?? (legacy ? [input(1), input(9757)] : [])
  if (legacy) {
    overview.definition.assetRefs.meshRefs = [{ role: 'terrain', modelId: 1, meshPattern: 'ground' }]
    catalog.terrainRules = [{ enabled: true, owner: { templateId: overview.id }, params: { mode: 'altitude' } }]
  } else delete catalog.terrainRules
  const catalogFile = join(dir, 'catalog.json')
  const spaceBindingsFile = join(dir, 'spaces.json')
  await writeFile(catalogFile, JSON.stringify(catalog))
  if (override) await writeFile(spaceBindingsFile, JSON.stringify({ revision: 2, byContainer: { 'scene-s0': [99] } }))

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  const queries = []
  ctx.provide('tunnelSceneAssets', { resolve(rows) {
    queries.push(...rows)
    return rows.map(query => ({ issues: [], assets: [...placements, ...query.legacyAssets].map(row => ({
      ...pose, assetKey: 'model-' + row.modelId, versionId: 8, url: '/twin/api/model-versions/assets/8',
      bytes: 42, name: '工程模型', ...row,
    })) }))
  } })
  await ctx.plugin(formalPlugin, { stateFile: ':memory:', catalogFile, spaceBindingsFile }).await()
  return { ctx, queries, async read(layout = 'layout-overview') {
    const response = await routes.get('/twin/api/formal-scene').resource(new Request('http://local/twin/api/formal-scene?layout=' + layout))
    assert.equal(response.status, 200)
    return response.json()
  } }
}

test('随包全线纵览移除旧地形并保留非地形历史资产', async () => {
  const { containers, legacyAssets, terrainRules } = await loadFormalCatalog()
  const overview = containers.find(row => row.id === 'scene-s0')
  assert.equal(overview.definition.assetRefs.meshRefs, undefined)
  assert.deepEqual(terrainRules, [])
  assert.ok(!legacyAssets.some(row => row.modelId === 1))
  assert.ok(legacyAssets.some(row => row.modelId === 9757))
})

test('随包全线纵览的两座桥各按最具体标签定位，不共用父标签的位置', async () => {
  const { legacyAssets } = await loadFormalCatalog()
  // 旧运行时按离根最远的标签解析普通模型的定位。两座桥同时直接挂在父标签 14259 下，
  // 父标签的 [0, 105, 120] 只负责把它们带进场景。
  assert.deepEqual(legacyAssets.filter(row => [9770, 9773].includes(row.modelId)), [
    { tagId: 14260, modelId: 9770, position: [-30.125, 105, 320], rotation: [0, 0, 0], legacySpacePath: [14259] },
    { tagId: 14261, modelId: 9773, position: [30.125, 105, 320], rotation: [0, 0, 0], legacySpacePath: [14259] },
  ])
})

test('历史资产的定位标签不在容器引用内时，按旧空间祖先链判定归属', async t => {
  const bridge = { tagId: 14260, modelId: 9770, position: [-30.125, 105, 320], rotation: [0, 0, 0] }
  const inside = await formalBoard(t, { legacyAssets: [{ ...bridge, legacySpacePath: [14259] }, bridge] })
  const view = await inside.read()
  assert.deepEqual(inside.queries[0].legacyAssets, [{ ...bridge, legacySpacePath: [14259] }])
  assert.deepEqual(view.slots[0].geometries.map(row => [row.modelId, row.position]),
    [[9770, [-30.125, 105, 320]]])
  const outside = await formalBoard(t, { legacyAssets: [{ ...bridge, legacySpacePath: [7] }] })
  await outside.read()
  assert.deepEqual(outside.queries[0].legacyAssets, [])
})

test('旧 catalogFile 的历史注入和空间摆放两路均排除地形，保留其余模型及相机预设', async t => {
  const board = await formalBoard(t, { legacy: true, placements: [{ modelId: 1, placementId: 10 }] })
  const view = await board.read()
  const slot = view.slots[0]
  assert.deepEqual(slot.geometries.map(row => row.modelId), [9757])
  assert.deepEqual(board.queries[0].legacyAssets.map(row => row.modelId), [9757])
  assert.equal(Object.hasOwn(board.queries[0], 'meshPrefixes'), false)
  assert.equal(Object.hasOwn(view.assets, 'model-1'), false)
  assert.equal(slot.autoFrame, true)
  assert.ok(slot.cameras.some(camera => camera.name === '总览'))
  assert.equal(slot.terrain, null)
  assert.equal(slot.terrainModuleUrl, undefined)
  assert.deepEqual(view.terrainState, { online: false, containers: {} })
  const work = await board.read('layout-work')
  assert.ok(work.slots.every(row => row.geometries.every(asset => asset.modelId !== 1)))

  const overridden = await formalBoard(t, { legacy: true, override: true })
  assert.deepEqual((await overridden.read()).slots[0].geometries, [])
  assert.deepEqual(overridden.queries[0].spaceIds, [99])
  assert.deepEqual(overridden.queries[0].legacyAssets, [])
})

test('同号工程与地形来自各自的服务，地形版本、位姿、网格和参数随布局发布', async t => {
  const board = await formalBoard(t, { placements: [{ modelId: 5, placementId: 10 }] })
  let current = ground
  registerTerrainContributor(board.ctx, { async resolveForContainer(id) { assert.equal(id, 'scene-s0'); return current } })
  const lookups = []
  board.ctx.provide('tunnelSceneVegetation', {
    async hasBindings(...ids) { lookups.push(ids); return true },
    async resolve(modelId, versionId, assetSource) {
      return { modelId, versionId, assetSource, sha256: assetSource === 'terrain' ? sha256 : 'model-5',
        meshes: [{ presetId: assetSource }], presets: [{ id: assetSource, config: { enabled: assetSource === 'terrain' } }] }
    },
  })
  const view = await board.read()
  const slot = view.slots[0]
  assert.deepEqual(slot.geometries.map(row => [row.modelId, row.placementId]), [[5, 10], [5, undefined]])
  const terrain = slot.geometries[1]
  assert.deepEqual(terrain, { ...pose, assetKey: sha256, name: '地形', assetSource: 'terrain', modelId: 5,
    versionId: 8, meshPattern: 'ground', vegetationBound: true, vegetationEnabled: true })
  assert.deepEqual(lookups, [[5, 8, 'assets'], [5, 8, 'terrain']])
  assert.equal(slot.geometries[0].vegetationBound, true)
  assert.equal(slot.geometries[0].vegetationEnabled, false)
  assert.deepEqual(Object.keys(view.vegetationInputs).sort(), ['assets:5/8', 'terrain:5/8'])
  assert.equal(view.vegetationInputs['assets:5/8'].meshes[0].presetId, 'assets')
  assert.equal(view.vegetationInputs['terrain:5/8'].meshes[0].presetId, 'terrain')
  assert.deepEqual(view.assets[sha256], { url: '/twin/api/terrain/assets/8', bytes: 42 })
  assert.deepEqual(slot.terrain, bend)
  assert.equal(slot.terrainModuleUrl, terrainExtensionModuleUrl)
  assert.equal(slot.autoFrame, false)
  assert.deepEqual(view.terrainState, { online: true, containers: {
    'scene-s0': { revision: 7, versionId: 8, assetKey: sha256, bend },
  } })
  current = { ...ground, asset: { ...ground.asset, terrainVersionId: 9, url: '/twin/api/terrain/assets/9' } }
  const updated = await board.read()
  assert.notDeepEqual(updated.terrainState, view.terrainState)
  assert.equal(updated.assets[sha256].url, '/twin/api/terrain/assets/9')
})

test('省略 terrainRules 且地形服务在线、容器未绑定时仍自动取景并解释空态', async t => {
  const board = await formalBoard(t)
  registerTerrainContributor(board.ctx, { async resolveForContainer() { return null } })
  const view = await board.read()
  const slot = view.slots[0]
  assert.equal(view.terrainState.online, true)
  assert.deepEqual(slot.geometries, [])
  assert.equal(slot.autoFrame, true)
  assert.ok(slot.issues.some(row => row.message.includes('未绑定工程主体且地形未启用')))
})

async function verifyRecreatedBinding(t, config) {
  const board = await formalBoard(t)
  const store = await openTerrainStore(config)
  // Each run uses its own physical binding key, even on a shared integration database.
  const namespace = randomUUID()
  const key = namespace + '/scene-s0'
  registerTerrainContributor(board.ctx, {
    async resolveForContainer(id) {
      const resolved = await store.resolveForContainer(namespace + '/' + id)
      return resolved && { ...resolved, containerId: id }
    },
  })
  const model = await store.createModel('共享山体 ' + namespace)
  t.after(async () => {
    try {
      await store.unbind(key)
      const { instances, models } = await store.snapshot()
      for (const item of instances.filter(row => row.modelId === model.id)) await store.deleteInstance(item.id, item.revision)
      await store.deleteModel(model.id, models.find(row => row.id === model.id).revision)
    } finally { await store.close() }
  })
  const bytes = minimalGlb()
  const upload = await store.reserve(model.id, { expectRevision: 1, fileName: 'mountain.glb', fileSize: bytes.length })
  await store.upload(upload.versionId, upload.uploadToken, [bytes])
  const near = await store.createInstance({ name: '近景 ' + namespace, modelId: model.id, bend })
  const far = await store.createInstance({ name: '远景 ' + namespace, modelId: model.id, position: [10, 20, 30], bend })
  await store.bind(key, { instanceId: near.id, enabled: true, expectRevision: 0 })
  const first = await board.read()
  await store.unbind(key, 1)
  await store.bind(key, { instanceId: far.id, enabled: true, expectRevision: 0 })
  const second = await board.read()
  assert.notDeepEqual(first.terrainState, second.terrainState)
  assert.deepEqual(second.slots[0].geometries[0].position, far.position)
  assert.deepEqual(second.slots[0].terrain, far.bend)
  await store.updateInstance(far.id, { expectRevision: far.revision, position: [1, 1, 1] })
  const edited = await board.read()
  assert.notDeepEqual(edited.terrainState, second.terrainState)
  assert.deepEqual(edited.slots[0].geometries[0].position, [1, 1, 1])
}

test('SQLite 重建绑定或修改位姿时，同一布局发布新的绑定修订及对应几何', t =>
  verifyRecreatedBinding(t, { stateFile: ':memory:' }))

test('PostgreSQL 重建绑定或修改位姿时，同一布局发布新的绑定修订及对应几何', {
  skip: !process.env.TERRAIN_TEST_STORAGE_CONFIG,
}, t => verifyRecreatedBinding(t, { storageConfigFile: process.env.TERRAIN_TEST_STORAGE_CONFIG }))
