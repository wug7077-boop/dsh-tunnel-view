// 容器模型清单：真实资产插件与正式场景插件进程内装配，覆盖空间多选、微调规则和旧绑定文件的兼容。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as assetsPlugin from 'dsh-tunnel-view/assets'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import { vegetationService } from 'dsh-tunnel-view/vegetation-contract'

const route = '/twin/api/formal-scene/containers'
const world = x => ({ kind: 'world', position: [x, 0, 0], rotation: [0, 0, 0] })
const placement = (id, modelId, spaceId, anchor = world(id)) => ({ id, name: '摆放' + id, modelId, spaceId, anchor, revision: 1 })

// 空间：隧道 1 下分右线 2（一区 21、二区 22）与左线 3（一区 31）。
function assetState() {
  return {
    schemaVersion: 1, nextId: 1000,
    templates: [{ id: 50, modelId: 103, name: '装饰灯模板', codePrefix: null, isDecorative: true, createdAt: '2026-01-01', modules: [] }],
    models: [[101, '闸机'], [102, '风机'], [103, '装饰灯']].map(([id, name]) => ({ id, name, enabled: true, tagIds: [],
      createdAt: '2026-01-01', currentVersionId: id + 900, revision: 1 })),
    resources: [101, 102, 103].map(id => ({ id: id + 900, modelId: id, version: 'v1', notes: null, fileSize: 10,
      sha256: String(id).padStart(64, '0'), fileToken: 't' + id, createdAt: '2026-01-01',
      transform: { upAxis: 'Y', forwardAxis: 'Z', scale: 1 } })),
    placements: [
      placement(501, 101, 21), placement(502, 101, 22), placement(503, 102, 21), placement(504, 102, 31),
      placement(505, 102, 22, null),
      // 桩号锚点需要线路的生效段序；这里没有线路快照，所以无法定位。
      placement(506, 102, 22, { kind: 'chainage', lineId: 2, metres: 10, lateral: 0, vertical: 0, heading: 0 }),
      { ...placement(507, 103, 22), metaModelId: 50 }, placement(508, 101, null, null),
    ],
    spaces: [
      { id: 1, name: '示例隧道', kind: 'tunnel', parentId: null, revision: 1 },
      { id: 2, name: '右线', kind: 'line', parentId: 1, revision: 1 },
      { id: 21, name: '右线一区', kind: 'segment', parentId: 2, revision: 1 },
      { id: 22, name: '右线二区', kind: 'segment', parentId: 2, revision: 1 },
      { id: 3, name: '左线', kind: 'line', parentId: 1, revision: 1 },
      { id: 31, name: '左线一区', kind: 'segment', parentId: 3, revision: 1 },
    ],
  }
}

// 沿用随包夹具的容器与布局，只把原场景范围指向上面的空间，并留一条右线上的历史资产。
async function formalCatalog() {
  const catalog = JSON.parse(await readFile(new URL('../fixtures/formal-scene/catalog.json', import.meta.url)))
  for (const [id, tagId] of [['scene-s0', 2], ['scene-s1', 22], ['scene-s2', 21], ['scene-s3', 2]]) {
    catalog.containers.find(row => row.id === id).definition.assetRefs.tagRefs = [{ role: 'main', tagIds: [tagId], recursive: true }]
  }
  catalog.legacyAssets = [{ tagId: 2, modelId: 101, position: [60, 0, 40], rotation: [0, 0, 0] }]
  return catalog
}

async function setup(t, saved, withoutSeed = false) {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-container-selection-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = { spaces: join(dir, 'spaces.json'), assets: join(dir, 'assets', 'catalog.json') }
  const catalogFile = join(dir, 'formal.json')
  await mkdir(join(dir, 'assets'))
  await writeFile(files.assets, JSON.stringify(assetState()))
  await writeFile(catalogFile, JSON.stringify(await formalCatalog()))
  if (saved) await writeFile(files.spaces, saved)

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  await ctx.plugin(assetsPlugin, { dataDir: join(dir, 'assets') }).await()
  const config = { catalogFile, stateFile: join(dir, 'formal.sqlite'), ...(withoutSeed ? {} : { spaceBindingsFile: files.spaces }) }
  let formal = await ctx.plugin(formalPlugin, config).await()
  const restart = async () => { await formal.dispose(); formal = await ctx.plugin(formalPlugin, config).await() }
  const server = createServer((req, res) => {
    const entry = routes.get(new URL(req.url, 'http://local').pathname)
    if (entry?.handler) return entry.handler(req, res)
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const api = async (path, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, { method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, ...await response.json() }
  }
  const board = async layout => (await routes.get('/twin/api/formal-scene')
    .resource(new Request('http://local/twin/api/formal-scene?layout=' + layout))).json()
  return { api, board, files, ctx, restart }
}

const sorted = values => [...values].sort((a, b) => a - b)
const ids = models => sorted(models.flatMap(row => row.placementIds))
const legacy = models => models.reduce((sum, row) => sum + (row.legacyCount ?? 0), 0)
// 大屏一个槽位里可对账的几何：有摆放编号的，以及原场景的历史资产（地形另有来源，不在这里）。
const drawn = slot => [sorted(slot.geometries.flatMap(row => row.placementId === undefined ? [] : [row.placementId])),
  slot.geometries.filter(row => row.placementId === undefined && row.assetSource !== 'terrain').length]
const diagnosed = issues => issues.map(({ modelId, placementId }) => [modelId, placementId])
const unplaced = [102, 505]
const unresolved = [102, 506]

test('空间多选与微调规则的预览清单同保存后的大屏几何逐项一致，未摆放或无法定位的只给诊断', async t => {
  const { api, board } = await setup(t)
  const settings = await api(route)
  const row = settings.containers.find(item => item.id === 'scene-s1')
  assert.deepEqual([settings.revision, row.usesOriginal, row.spaceIds, row.defaultSpaceIds, row.excludeSpaceIds, row.includePlacementIds],
    [1, true, [22], [22], [], []])
  assert.deepEqual(settings.models.map(item => item.name), ['闸机', '风机', '装饰灯'])
  assert.deepEqual(settings.placements.find(item => item.id === 505),
    { id: 505, name: '摆放505', modelId: 102, spaceId: 22, placed: false })

  const work = { id: 'scene-s1', layout: 'layout-work' }
  const overview = { id: 'scene-s0', layout: 'layout-overview' }
  const both = { spaceIds: [21, 22] }
  const previews = new Map()
  for (const [label, selection, hits, legacyCount, issues] of [
    ['沿用原场景范围', { ...work, spaceIds: null }, [502, 507], 0, [unplaced, unresolved]],
    ['多选两个空间', { ...work, ...both }, [501, 502, 503, 507], 0, [unplaced, unresolved]],
    ['排除子空间', { ...work, ...both, excludeSpaceIds: [22] }, [501, 503], 0, []],
    ['排除模型', { ...work, ...both, excludeModelIds: [101] }, [503, 507], 0, [unplaced, unresolved]],
    ['排除摆放', { ...work, ...both, excludePlacementIds: [503, 507] }, [501, 502], 0, [unplaced, unresolved]],
    ['追加的摆放优先于空间排除，同一摆放只进入一次', { ...work, spaceIds: [22], excludePlacementIds: [507], includePlacementIds: [502, 503, 504] },
      [502, 503, 504], 0, [unplaced, unresolved]],
    ['追加模型带上它尚未摆放和未归属的实例诊断', { ...work, spaceIds: [21], includeModelIds: [101, 102] },
      [501, 502, 503, 504], 0, [unplaced, unresolved, [101, 508]]],
    ['显式选择不带原场景的历史资产', { ...overview, spaceIds: [21] }, [501, 503], 0, []],
    ['原场景范围叠加排除摆放并保留历史资产', { ...overview, spaceIds: null, excludePlacementIds: [501, 503] },
      [502, 507], 1, [unplaced, unresolved]],
    ['排除模型同时扣除历史资产', { ...overview, spaceIds: null, excludeModelIds: [101] }, [503, 507], 0, [unplaced, unresolved]],
    ['原场景范围内追加左线的摆放', { ...overview, spaceIds: null, excludeModelIds: [101], includePlacementIds: [504] },
      [503, 504, 507], 0, [unplaced, unresolved]],
  ]) {
    // 预览在保存之前，大屏在保存之后：两者取自同一段解析，清单里的摆放应与槽位几何逐项相同。
    const preview = await api(route + '/preview', 'POST', selection)
    assert.equal(preview.status, 200, label + ' ' + preview.error)
    assert.deepEqual([ids(preview.models), legacy(preview.models), diagnosed(preview.issues)], [hits, legacyCount, issues], label)
    const saved = await api(route, 'POST', { ...selection, expectRevision: (await api(route)).revision })
    assert.equal(saved.status, 200, label + ' ' + saved.error)
    const slot = (await board(selection.layout)).slots.find(slot => slot.baseline.container.id === selection.id)
    assert.deepEqual(drawn(slot), [hits, legacyCount], label)
    assert.deepEqual(slot.issues.slice(0, preview.issues.length), preview.issues, label)
    for (const geometry of slot.geometries) {
      assert.ok(preview.models.some(row => row.modelId === geometry.modelId && row.versionId === geometry.versionId), label)
    }
    previews.set(label, preview)
  }
  const models = label => previews.get(label).models
  assert.deepEqual(models('多选两个空间'), [
    { modelId: 101, modelName: '闸机', versionId: 1001, placementCount: 2, placementIds: [501, 502], spaceIds: [21, 22], isDecorative: false, source: 'space' },
    { modelId: 102, modelName: '风机', versionId: 1002, placementCount: 1, placementIds: [503], spaceIds: [21], isDecorative: false, source: 'space' },
    { modelId: 103, modelName: '装饰灯', versionId: 1003, placementCount: 1, placementIds: [507], spaceIds: [22], isDecorative: true, source: 'space' },
  ])
  assert.deepEqual(previews.get('沿用原场景范围').issues, [
    { modelId: 102, placementId: 505, message: '尚未设置定位锚点。' },
    { modelId: 102, placementId: 506, message: '缺少线路的生效段序。' },
  ])
  assert.deepEqual(models('追加的摆放优先于空间排除，同一摆放只进入一次'), [
    { modelId: 101, modelName: '闸机', versionId: 1001, placementCount: 1, placementIds: [502], spaceIds: [22], isDecorative: false, source: 'space' },
    { modelId: 102, modelName: '风机', versionId: 1002, placementCount: 2, placementIds: [503, 504], spaceIds: [21, 31], isDecorative: false, source: 'included' },
  ])
  assert.deepEqual(models('追加模型带上它尚未摆放和未归属的实例诊断'), [
    { modelId: 101, modelName: '闸机', versionId: 1001, placementCount: 2, placementIds: [501, 502], spaceIds: [21, 22], isDecorative: false, source: 'mixed' },
    { modelId: 102, modelName: '风机', versionId: 1002, placementCount: 2, placementIds: [503, 504], spaceIds: [21, 31], isDecorative: false, source: 'mixed' },
  ])
  assert.deepEqual(previews.get('追加模型带上它尚未摆放和未归属的实例诊断').issues, [
    { modelId: 102, placementId: 505, message: '尚未设置定位锚点。' },
    { modelId: 102, placementId: 506, message: '缺少线路的生效段序。' },
    { modelId: 101, placementId: 508, message: '尚未归属空间，无法定位。' },
  ])
  assert.deepEqual(models('原场景范围叠加排除摆放并保留历史资产').find(row => row.modelId === 101),
    { modelId: 101, modelName: '闸机', versionId: 1001, placementCount: 1, placementIds: [502], spaceIds: [22], isDecorative: false, source: 'space', legacyCount: 1 })
})

test('旧格式的空间绑定无损读取，保存仅更新数据库，重启保留修订与微调规则', async t => {
  const saved = JSON.stringify({ revision: 4, byContainer: { 'scene-s1': [21] } }, null, 2) + '\n'
  const { api, board, files, restart } = await setup(t, saved)
  const slotOf = async (layout, id) => (await board(layout)).slots.find(slot => slot.baseline.container.id === id)
  const settings = await api(route)
  const row = settings.containers.find(item => item.id === 'scene-s1')
  assert.deepEqual([settings.revision, row.usesOriginal, row.spaceIds, row.excludeSpaceIds, row.excludeModelIds,
    row.excludePlacementIds, row.includeModelIds, row.includePlacementIds], [4, false, [21], [], [], [], [], []])
  assert.deepEqual(drawn(await slotOf('layout-work', 'scene-s1')), [[501, 503], 0])
  assert.equal(await readFile(files.spaces, 'utf8'), saved)

  // 只带空间编号的旧载荷仍然可用：端到端用例和对话运行器共用这一种写法。
  const save = (body, revision) => api(route, 'POST', { ...body, expectRevision: revision })
  assert.equal((await save({ id: 'scene-s0', spaceIds: [21] }, 4)).status, 200)
  assert.equal((await save({ id: 'scene-s0', spaceIds: [21], excludePlacementIds: [503] }, 5)).status, 200)
  await restart()
  assert.equal(await readFile(files.spaces, 'utf8'), saved)
  assert.equal((await api(route)).revision, 6)
  assert.deepEqual(drawn(await slotOf('layout-overview', 'scene-s0')), [[501], 0])
  // 恢复原场景范围即删除条目，其余容器的条目原样保留。
  assert.equal((await save({ id: 'scene-s0', spaceIds: null }, 6)).status, 200)
  assert.equal(await readFile(files.spaces, 'utf8'), saved)
  // 只写微调规则时沿用原场景范围，规则随条目保存并回显。
  assert.equal((await save({ id: 'scene-s0', spaceIds: null, excludeModelIds: [101] }, 7)).status, 200)
  const overview = (await api(route)).containers.find(item => item.id === 'scene-s0')
  assert.deepEqual([overview.usesOriginal, overview.spaceIds, overview.excludeModelIds], [true, [2], [101]])
  assert.deepEqual(drawn(await slotOf('layout-overview', 'scene-s0')), [[503, 507], 0])

  // 规则引用的摆放后来被删除：保存的绑定照常读取，大屏只给诊断，不编造实例。
  assert.equal((await save({ id: 'scene-s0', spaceIds: null, excludeModelIds: [], includePlacementIds: [504] }, 8)).status, 200)
  const state = JSON.parse(await readFile(files.assets, 'utf8'))
  await writeFile(files.assets, JSON.stringify({ ...state, placements: state.placements.filter(item => item.id !== 504) }))
  const slot = await slotOf('layout-overview', 'scene-s0')
  assert.deepEqual(drawn(slot), [[501, 502, 503, 507], 1])
  assert.deepEqual(slot.issues.slice(0, 3).map(({ placementId, message }) => [placementId, message]), [
    [505, '尚未设置定位锚点。'], [506, '缺少线路的生效段序。'], [504, '追加的摆放不存在。'],
  ])
  assert.deepEqual((await api(route)).containers.find(item => item.id === 'scene-s0').includePlacementIds, [504])
})

test('规则冲突或引用已不存在的编号返回 400，过期修订返回 409，文件保持不变', async t => {
  const { api, files } = await setup(t)
  const { revision } = await api(route)
  for (const [body, status, error] of [
    [{ id: 'scene-s1', spaceIds: [21], excludeModelIds: [101], includeModelIds: [101] }, 400, '同一模型不能既排除又追加。'],
    [{ id: 'scene-s1', spaceIds: [21], excludePlacementIds: [501], includePlacementIds: [501] }, 400, '同一摆放不能既排除又追加。'],
    [{ id: 'scene-s1', spaceIds: [] }, 400, '请选择不重复的空间节点。'],
    [{ id: 'scene-s1', spaceIds: [21, 21] }, 400, '请选择不重复的空间节点。'],
    [{ id: 'scene-s1', spaceIds: '21' }, 400, '请选择不重复的空间节点。'],
    [{ id: 'scene-s1', spaceIds: null, excludeModelIds: '101' }, 400, '微调规则须为不重复的编号列表。'],
    [{ id: 'scene-s1', spaceIds: null, includePlacementIds: [504, 504] }, 400, '微调规则须为不重复的编号列表。'],
    [{ id: 'scene-s1', spaceIds: [999] }, 400, '所选空间节点已不存在。'],
    [{ id: 'scene-s1', spaceIds: null, excludeSpaceIds: [999] }, 400, '排除的空间节点已不存在。'],
    [{ id: 'scene-s1', spaceIds: [21], includeModelIds: [999] }, 400, '排除或追加的模型不存在。'],
    [{ id: 'scene-s1', spaceIds: [21], excludePlacementIds: [999] }, 400, '排除或追加的摆放不存在。'],
    [{ id: 'no-such', spaceIds: [21] }, 404, '找不到正式场景容器。'],
  ]) {
    // 预览与保存用同一套校验：不合法的草稿在页面上就存不下去。
    const preview = await api(route + '/preview', 'POST', body)
    assert.deepEqual([preview.status, preview.error], [status, error], JSON.stringify(body))
    const saved = await api(route, 'POST', { ...body, expectRevision: revision })
    assert.deepEqual([saved.status, saved.error], [status, error], JSON.stringify(body))
  }
  assert.equal((await api(route + '/preview')).status, 405)
  const stale = await api(route, 'POST', { id: 'scene-s1', spaceIds: [21], expectRevision: revision + 1 })
  assert.deepEqual([stale.status, stale.error], [409, '空间绑定已更新，请重新加载后保存。'])
  assert.equal((await api(route)).revision, revision)
  await assert.rejects(readFile(files.spaces), { code: 'ENOENT' })
})

test('实例未配置空间绑定文件时仍能保存和预览', async t => {
  const { api } = await setup(t, undefined, true)
  const settings = await api(route)
  assert.equal(settings.editable, true)
  assert.deepEqual(settings.containers.find(row => row.id === 'scene-s1').spaceIds, [22])
  const preview = await api(route + '/preview', 'POST', { id: 'scene-s1', spaceIds: [21], excludeModelIds: [101] })
  assert.deepEqual([preview.status, preview.models.map(row => row.modelId)], [200, [102]])
  const saved = await api(route, 'POST', { id: 'scene-s1', spaceIds: [21], expectRevision: settings.revision })
  assert.deepEqual([saved.status, saved.revision], [200, settings.revision + 1])
})

test('清单标出带植被绑定的模型，绑定引用的版本摘要对不上时与大屏给出同一条诊断', async t => {
  const { api, board, ctx } = await setup(t)
  // 闸机与装饰灯都有绑定，但只有装饰灯的绑定指向当前生效的版本。
  ctx.provide(vegetationService, {
    hasBindings: async (modelId, versionId) => versionId === modelId + 900,
    resolve: async modelId => ({ sha256: modelId === 103 ? String(modelId).padStart(64, '0') : 'stale', meshes: [], presets: [] }),
  })
  const preview = await api(route + '/preview', 'POST', { id: 'scene-s1', spaceIds: null })
  assert.deepEqual(preview.models.map(row => [row.modelId, row.vegetationBound]), [[101, undefined], [103, true]])
  assert.deepEqual(preview.issues.map(({ modelId, placementId, message }) => [modelId, placementId, message]), [
    [102, 505, '尚未设置定位锚点。'], [102, 506, '缺少线路的生效段序。'], [101, undefined, '植被绑定引用的模型摘要与当前资产不一致。'],
  ])
  const slot = (await board('layout-work')).slots[0]
  assert.deepEqual(slot.geometries.map(row => [row.placementId, row.vegetationBound]), [[502, undefined], [507, true]])
  assert.deepEqual(slot.issues.slice(0, 2), preview.issues.slice(0, 2))
  assert.deepEqual(slot.issues.at(-1), preview.issues.at(-1))
})

test('容器混合提交返回 400，集合不支持的方法在解析请求体前返回 405', async t => {
  const { api } = await setup(t)
  const settings = await api(route)
  const id = settings.containers[0].id
  const before = await api(route + '?id=' + id)
  assert.equal((await api(route, 'POST', { id, name: '混合意图', spaceIds: [21], expectRevision: settings.revision })).status, 400)
  assert.deepEqual(await api(route + '?id=' + id), before)
  for (const path of [route, '/twin/api/formal-scene/layouts']) assert.equal((await api(path, 'OPTIONS')).status, 405)
})

test('容器预览使用请求的布局与槽位主题', async t => {
  const { api, board } = await setup(t)
  assert.equal((await api('/twin/api/formal-scene/layouts', 'POST',
    { id: 'extra', name: '额外布局', slots: [{ containerId: 'scene-s2' }] })).status, 200)
  const draft = { id: 'scene-s2', spaceIds: null }
  const row = (await api(route)).containers.find(row => row.id === draft.id)
  assert.deepEqual(row.sourceSpaceIds, [21])
  const fallback = await api(route + '/preview', 'POST', draft)
  assert.deepEqual(ids(fallback.models), [501, 503])
  for (const [layout, expected] of [['layout-work', []], ['extra', [501, 503]]]) {
    const slot = (await board(layout)).slots.find(row => row.baseline.container.id === draft.id)
    assert.deepEqual(drawn(slot)[0], expected)
    for (const address of [{ layout }, { layout, slot: slot.baseline.slot.id }]) {
      const preview = await api(route + '/preview', 'POST', { ...draft, ...address })
      assert.equal(preview.status, 200)
      assert.deepEqual(ids(preview.models), expected)
    }
  }
  assert.equal((await api(route + '/preview', 'POST', { ...draft, layout: 'layout-work', slot: 'screen-a' })).status, 404)
})

test('组件主题以外的追加摆放标为追加', async t => {
  const { api } = await setup(t)
  const preview = await api(route + '/preview', 'POST',
    { id: 'scene-s3', layout: 'layout-work', spaceIds: null, includePlacementIds: [501] })
  assert.equal(preview.status, 200)
  assert.deepEqual(preview.models.map(row => [row.placementIds, row.source]), [[[501], 'included']])
})

test('预览与保存均接受千项选择及千项排除', async t => {
  const { api, files } = await setup(t)
  const state = assetState()
  const spaces = Array.from({ length: 2000 }, (_, i) => ({ ...state.spaces[0], id: 100000000 + i }))
  state.spaces.push(...spaces)
  await writeFile(files.assets, JSON.stringify(state))
  const all = spaces.map(row => row.id)
  const body = { id: 'scene-s1', spaceIds: all.slice(0, 1000), excludeSpaceIds: all.slice(1000) }
  assert.equal((await api(route + '/preview', 'POST', body)).status, 200)
  assert.equal((await api(route, 'POST', { ...body, expectRevision: 1 })).status, 200)
})

test('空间环、缺失父节点与重复摆放均给出诊断，健康几何在预览和大屏各出现一次', async t => {
  const { api, files, board } = await setup(t)
  const state = assetState()
  state.spaces.find(row => row.id === 31).parentId = 31
  state.spaces.push({ ...state.spaces[0], id: 32, parentId: 999 })
  state.placements.push(placement(509, 102, 32), placement(501, 103, 21))
  await writeFile(files.assets, JSON.stringify(state))
  const draft = { id: 'scene-s1', spaceIds: [21], includePlacementIds: [501] }
  const preview = await api(route + '/preview', 'POST', draft)
  assert.equal(preview.status, 200)
  assert.deepEqual(ids(preview.models), [501, 503])
  assert.equal((await api(route, 'POST', { ...draft, expectRevision: 1 })).status, 200)
  const slot = (await board('layout-work')).slots[0]
  assert.deepEqual(drawn(slot)[0], [501, 503])
  for (const issues of [slot.issues, preview.issues]) {
    for (const [id, message] of [[504, /循环/], [509, /找不到空间/], [501, /重复/]]) {
      assert.match(issues.find(issue => issue.placementId === id)?.message, message)
    }
  }
})
