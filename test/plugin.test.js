import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view'
import * as assetsPlugin from 'dsh-tunnel-view/assets'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import { sceneAssetsService } from 'dsh-tunnel-view/scene-assets-contract'
import * as verificationPlugin from 'dsh-tunnel-view/scene-verification'
import * as environmentPlugin from 'dsh-tunnel-view/environment'
import { vegetationService } from 'dsh-tunnel-view/vegetation-contract'
import * as imageAdjustmentsPlugin from 'dsh-tunnel-view/image-adjustments'

test('正式场景注册 DSH 工具，待确认的目标只能在同一对话的后续回合执行', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register: () => () => {} })
  ctx.provide(sceneAssetsService, {})
  const first = { kind: 'placement', id: 10 }
  const second = { kind: 'placement', id: 11 }
  ctx.provide('tunnelEngineeringObjects', {
    listObjects: async () => [first, second].map(ref => ({ object: { ref, name: '同名设备' }, ancestors: [] })),
  })
  let turn = 4
  ctx.provide('agents', { turnBoundaryOf: () => ({ openTurnStartSeq: turn }) })
  let tool
  ctx.provide('tools', { register(definition) { tool = definition } })
  await ctx.plugin(formalPlugin, { stateFile: ':memory:' }).await()
  assert.equal(tool.name, 'tw_assembly_view')
  const call = (args, id = 'session-1') => tool.execute(args, { agent: { id, session: {} }, signal: new AbortController().signal })
  const initial = await call({ action: 'focus', target: '同名设备', page: 'work', slot: '分段' })
  assert.equal(initial.status, 'ambiguous')
  assert.deepEqual(initial.candidates.map(candidate => candidate.ref), [first, second])
  const choose = { target: 'placement:11', continuationId: initial.continuationId }
  assert.match((await call(choose)).message, /等待用户回复/)
  turn = 12
  assert.match((await call(choose, 'session-2')).message, /本对话/)
  assert.equal((await call({ ...choose, page: 'overview' })).status, 'invalid-request')
  const confirmed = await call(choose)
  assert.equal(confirmed.status, 'page-not-open')
  assert.equal(confirmed.viewport.slotId, 'screen-b')
  assert.equal(confirmed.viewport.layoutId, 'layout-work')
  assert.deepEqual(confirmed.object.ref, second)
  assert.equal(confirmed.continuationId, initial.continuationId)
  assert.equal((await call(choose)).status, 'page-not-open')
  turn = null
  const noTurn = await call({ action: 'select', target: '同名设备' })
  assert.equal(noTurn.status, 'ambiguous')
  assert.equal(noTurn.continuationId, undefined)
})

test('正式容器随图像调整插件装卸显示菜单、发布设置，模型视口始终可用', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  ctx.provide(sceneAssetsService, { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) })
  await ctx.plugin(formalPlugin, { stateFile: ':memory:' }).await()
  const get = path => routes.get(path.split('?')[0]).resource(new Request('http://localhost' + path))
  const layout = () => get('/twin/api/formal-scene?layout=layout-work').then(response => response.json())
  const menu = () => get('/twin/scene-containers').then(response => response.text())
  assert.doesNotMatch(await menu(), /href="\/twin\/image-adjustments"/)
  assert.equal((await layout()).imageAdjustments, undefined)
  const image = await ctx.plugin(imageAdjustmentsPlugin, { stateFile: ':memory:' }).await()
  assert.doesNotMatch(await menu(), /href="\/twin\/image-adjustments"/)
  assert.equal((await get('/twin/image-adjustments')).status,302)
  const active = await layout()
  assert.equal(active.slots.length, 3)
  for (const slot of active.slots) {
    const row = active.imageAdjustments.containers.find(row => row.id === slot.baseline.container.id)
    assert.ok(row && !row.smaa && !row.bloom)
  }
  await image.dispose()
  assert.doesNotMatch(await menu(), /href="\/twin\/image-adjustments"/)
  assert.equal((await layout()).imageAdjustments, undefined)
})

test('正式场景按实际版本和内容摘要装配普通林带模型', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const surfacePreset = { id: 'surface-soil', name: '土壤表面', type: 'shader', config: { color: '#665544' } }
  const input = { modelId: 9757, versionId: 9764, sha256: 'matching', surfacePresets: [surfacePreset],
    meshes: [{ presetId: 'redMaple' }], presets: [{ id: 'redMaple', config: { enabled: true } }] }
  const rows = ['matching', 'matching', 'other'].map(assetKey =>
    ({ modelId: input.modelId, versionId: input.versionId, assetKey, url: '/test', bytes: 100 }))
  ctx.provide(sceneAssetsService, { resolve: async () => [{ assets: rows, issues: [] }] })
  let reads = 0
  ctx.provide(vegetationService, { hasBindings: async () => true, async resolve() { reads++; return input } })
  await ctx.plugin(formalPlugin, { stateFile: ':memory:' }).await()
  const response = await routes.get('/twin/api/formal-scene').resource(new Request('http://localhost/twin/api/formal-scene?layout=layout-overview'))
  assert.equal(response.status, 200)
  const { slots, vegetationInputs, vegetationRenderer, surfacePresets } = await response.json()
  assert.equal(vegetationRenderer, null)
  assert.equal(reads, 1)
  assert.deepEqual(vegetationInputs['assets:9757/9764'], input)
  assert.deepEqual(surfacePresets, [surfacePreset])
  assert.deepEqual(slots[0].geometries.map(row => row.vegetationBound), [true, true, undefined])
  assert.deepEqual(slots[0].geometries.map(row => row.vegetationEnabled), [true, true, undefined])
  assert.ok(slots[0].issues.some(row => row.modelId === 9757 && row.message.includes('摘要')))
  input.presets[0].config.enabled = false
  const disabled = await routes.get('/twin/api/formal-scene').resource(new Request('http://localhost/twin/api/formal-scene?layout=layout-overview'))
  assert.deepEqual((await disabled.json()).slots[0].geometries.map(row => row.vegetationEnabled), [false, false, undefined])
})

test('Cordis 加载包入口，卸载时释放只读路由', async () => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      const management = ['/twin/api/meta-models', '/twin/api/models', '/twin/api/model-versions', '/twin/api/tags',
        '/twin/api/spaces', '/twin/api/engineering-objects', '/twin/api/business-objects', '/twin/api/assembly-groupings']
      assert.equal(route.kind, [...management, '/twin/api/formal-scene/containers', '/twin/api/mileage-config', '/twin/formal-scene/assets/seedthree-assets'].includes(route.path) ? 'prefix' : 'exact')
      assert.equal(route.auth, 'required')
      assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
      routes.set(route.path, route.resource ?? route.handler)
      return () => routes.delete(route.path)
    },
  })

  try {
    assert.equal(plugin.name, 'dsh-tunnel-view')
    const fiber = ctx.plugin(plugin, { formalScene: { stateFile: ':memory:' } })
    await fiber.await()
    for (const path of ['/twin/admin', '/twin/admin/']) {
      const entry = await routes.get(path)(new Request(`http://localhost${path}`))
      assert.equal(entry.status, 302)
      assert.equal(entry.headers.get('location'), '/twin/monomer-overview')
    }
    const page = await routes.get('/twin/monomer-overview')(new Request('http://localhost/twin/monomer-overview'))
    assert.match(page.headers.get('content-type'), /text\/html/)
    assert.match(await page.text(), /href="\/twin\/monomer-overview" aria-current="page"/)
    const calibrationPage = await routes.get('/twin/mileage-calibration')(new Request('http://localhost/twin/mileage-calibration'))
    assert.match(await calibrationPage.text(), /href="\/twin\/mileage-calibration" aria-current="page"/)
    // 旧线路页地址按 302 重定向并保留查询参数。
    const legacyQuery = await routes.get('/twin/line-query')(new Request('http://localhost/twin/line-query?lineTagId=6035&tagId=86001'))
    assert.equal(legacyQuery.status, 302)
    assert.equal(legacyQuery.headers.get('location'), '/twin/monomer-overview?lineTagId=6035&tagId=86001')
    const legacyLayout = await routes.get('/twin/segment-layout')(new Request('http://localhost/twin/segment-layout?lineTagId=6035'))
    assert.equal(legacyLayout.status, 302)
    assert.equal(legacyLayout.headers.get('location'), '/twin/monomer-overview?lineTagId=6035')
    const legacyDiag = await routes.get('/twin/line-diagnostics')(new Request('http://localhost/twin/line-diagnostics?lineTagId=6035'))
    assert.equal(legacyDiag.status, 302)
    assert.equal(legacyDiag.headers.get('location'), '/twin/mileage-calibration?lineTagId=6035&tab=diagnostics')
    assert.equal(routes.has('/twin/scene-verification'), false)
    const verification = ctx.plugin(verificationPlugin)
    await verification.await()
    const scene = await routes.get('/twin/scene-verification')(new Request('http://localhost/twin/scene-verification'))
    assert.match(await scene.text(), /href="\/twin\/scene-verification" aria-current="page"/)
    assert.equal(typeof routes.get('/twin/api/scene-verification/runs'), 'function')
    assert.match(await (await routes.get('/twin/monomer-overview')()).text(), /href="\/twin\/scene-verification"/)
    await verification.dispose()
    assert.equal(routes.has('/twin/scene-verification'), false)
    assert.equal(routes.has('/twin/api/scene-stage'), false)
    assert.equal(routes.has('/twin/formal-scene/assets/scene-viewport.js'), true)
    const moduleRoute = routes.get('/twin/formal-scene/assets/seedthree-viewport.js')
    const textureRoot = '/twin/formal-scene/assets/seedthree-assets'
    const texture = suffix => routes.get(textureRoot)(new Request('http://localhost' + textureRoot + suffix))
    assert.equal((await moduleRoute()).status, 404)
    let desc = { apiMajor: 1, version: '1.3.0', moduleUrl: '/renderer/1.3.0/main.js', textureRoot: '/renderer/1.3.0/images/' }
    const removeRenderer = ctx.provide('seedThreeRenderer', { describe() { return desc } })
    assert.equal((await moduleRoute()).headers.get('location'), desc.moduleUrl)
    const bark = await texture('/bark/red_maple_albedo.png')
    assert.equal(bark.status, 307)
    assert.equal(bark.headers.get('location'), '/renderer/1.3.0/images/bark/red_maple_albedo.png')
    assert.equal((await texture('/unrelated.js')).status, 404)
    desc = { ...desc, apiMajor: 2 }
    assert.equal((await moduleRoute()).status, 404)
    removeRenderer()
    assert.equal((await texture('/bark/red_maple_albedo.png')).status, 404)
    assert.equal(routes.has('/twin/scene-verification/assets/scene-viewport.js'), false)
    assert.doesNotMatch(await (await routes.get('/twin/monomer-overview')()).text(), /href="\/twin\/scene-verification"/)
    const presetsPath = '/twin/api/environment-presets'
    const presetRequest = (suffix = '') => routes.get(presetsPath)(new Request('http://localhost' + presetsPath + suffix))
    assert.equal(routes.has(presetsPath), false)
    const environment = ctx.plugin(environmentPlugin, {
      catalogFile: new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url).pathname,
      stateFile: ':memory:', skyComparison: true,
    })
    await environment.await()
    try {
      const page = await routes.get('/twin/environment-presets')(new Request('http://localhost/twin/environment-presets'))
      assert.equal(page.status, 302)
      assert.equal(page.headers.get('location'), '/twin/plugins?plugin=environment&tab=config')
      const list = await (await presetRequest()).json()
      assert.equal(list.presets.length, 5)
      assert.equal(list.presets.find(item => item.id === list.defaultId).revision, 138)
      const preset = list.presets.find(item => item.name.includes('单体'))
      const detail = await (await presetRequest('?id=' + preset.id + '&zone=detail&theme=dark')).json()
      assert.equal(detail.resolved.background.color, '#16222c')
      assert.equal(detail.original.background.color, '#16222c')
      assert.equal(detail.original.appearance.light.background.color, '#e9f1f3')
      assert.equal((await presetRequest('?id=verify-sky-off')).status, 404)
      assert.equal((await presetRequest('?id=' + preset.id + '&theme=unknown')).status, 400)
    } finally {
      environment.dispose()
    }
    const query = routes.get('/twin/api/linear-spans')
    assert.equal(typeof query, 'function')
    const send = suffix => query(new Request(`http://localhost/twin/api/linear-spans${suffix}`))

    for (const suffix of ['', '?lineTagId=foo', '?lineTagId=1.5', '?lineTagId=1&lineTagId=2', '?lineTagId=9007199254740993']) {
      const response = await send(suffix)
      assert.equal(response.status, 400)
      assert.equal((await response.json()).code, 400)
    }
    assert.equal((await send('?lineTagId=9')).status, 503)

    const directory = routes.get('/twin/api/lines')
    const list = () => directory(new Request('http://localhost/twin/api/lines'))
    assert.equal((await list()).status, 503)

    const reads = []
    let calibrated = true
    let captured = true
    const rawReference = {
      id: 11, tagId: 2, offsetX: 1, offsetY: 2, offsetZ: 3, axis: 'z', enabled: true,
      rotation: [0, 0, 0], anchorType: null, anchorId: null, revision: 2,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }
    const disposeSource = ctx.provide('tunnelLineSnapshots', {
      list: () => [{ lineTagId: 9, name: '右线', status: 'ready' }],
      readReferencePoint: (_lineTagId, tagId) => captured ? (tagId === 2 ? rawReference : null) : undefined,
      async read(lineTagId) {
        reads.push(lineTagId)
        if (lineTagId !== 9) return null
        return {
          lineTagId: 9,
          layout: 'active',
          membership: { lineTagId: 9, ok: true, source: 'explicit', segmentIds: [2, 3], conflicts: [] },
          knownSegmentIds: [2, 3],
          segmentNames: new Map([[2, 'ZK6_690-700']]),
          lengths: new Map([[2, { length: 10, source: 'override' }], [3, { length: 10, source: 'override' }]]),
          curves: new Map(),
          positioning: new Map([[2, {
            tagId: 2, ok: true, source: 'explicit', axis: 'z', offsetX: 0, offsetY: 0,
            offsetZ: 5, rotation: [0, 0, 0], anchorPath: [2], conflicts: [],
          }], [3, {
            tagId: 3, ok: true, source: 'explicit', axis: 'z', offsetX: 0, offsetY: 0,
            offsetZ: 15, rotation: [0, 0, 0], anchorPath: [3], conflicts: [],
          }]]),
          revision: '测试快照',
          mileage: calibrated ? {
            names: new Map([[2, 'ZK6_690-700'], [3, 'ZK6_680-690']]),
            thresholds: { mismatchMeters: 1 },
            calibration: {
              axis: 'z', originAxisValue: 0, originChainage: 6700, increasesToward: 'negative',
              source: 'surveyed', revision: '测试标定',
            },
          } : null,
        }
      },
    })

    const directoryResponse = await list()
    assert.equal(directoryResponse.status, 200)
    assert.deepEqual((await directoryResponse.json()).data, [
      { lineTagId: 9, name: '右线', status: 'ready' },
    ])

    const response = await send('?lineTagId=9')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const result = await response.json()
    assert.equal(result.code, 0)
    assert.deepEqual(result.data.order, [2, 3])
    assert.equal(result.data.spans[0].linearEnd, 10)
    assert.equal(result.data.spans[0].mileage.mid, 6695)
    assert.equal(result.data.revision, '测试快照')

    const calibration = routes.get('/twin/api/mileage-calibration')
    const readCalibration = async (lineTagId) => calibration(new Request(
      `http://localhost/twin/api/mileage-calibration?lineTagId=${lineTagId}`,
    ))
    assert.equal((await readCalibration('bad')).status, 400)
    const settings = await readCalibration(9)
    assert.equal(settings.status, 200)
    const { data: config } = await settings.json()
    assert.equal(config.calibration.originChainage, 6700)
    assert.deepEqual(config.thresholds, { mismatchMeters: 1 })
    assert.equal((await readCalibration(8)).status, 404)

    const unknown = await send('?lineTagId=8')
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json()).data, null)
    assert.deepEqual(reads, [9, 9, 8, 8])
    const lookup = routes.get('/twin/api/chainage')
    const find = expression => lookup(new Request(
      `http://localhost/twin/api/chainage?lineTagId=9&chainage=${encodeURIComponent(expression)}`,
    ))
    const found = await find('K6+695')
    assert.equal(found.status, 200)
    const hit = (await found.json()).data.hits[0]
    assert.equal(hit.tagId, 2)
    assert.equal(hit.positioning.offsetZ, 5)

    const intersection = await find('6+69')
    assert.equal(intersection.status, 409)
    assert.deepEqual((await intersection.json()).data.hits.map(row => row.tagId), [2, 3])
    assert.equal((await find('100')).status, 404)
    for (const invalid of ['', 'K6+6900', '9007199254740993']) {
      assert.equal((await find(invalid)).status, 400)
    }

    calibrated = false
    assert.equal((await find('6695')).status, 422)
    assert.deepEqual((await (await readCalibration(9)).json()).data, {
      lineTagId: 9, calibration: null, thresholds: null,
    })
    const detail = routes.get('/twin/api/segment-detail')
    const getSegment = query => detail(new Request(`http://localhost/twin/api/segment-detail?${query}`))
    const segmentReply = await getSegment('lineTagId=9&tagId=2')
    assert.equal(segmentReply.status, 200)
    const { data: segment } = await segmentReply.json()
    assert.equal(segment.name, 'ZK6_690-700')
    assert.deepEqual(segment.length, { length: 10, source: 'override' })
    assert.equal(segment.positioning.offsetZ, 5)
    assert.equal(segment.mileage, null)
    const unnamed = await getSegment('lineTagId=9&tagId=3')
    assert.equal((await unnamed.json()).data.name, '段 #3')
    assert.equal((await getSegment('lineTagId=9&tagId=8')).status, 404)
    assert.equal((await getSegment('lineTagId=9&tagId=2&tagId=3')).status, 400)

    const ref = routes.get('/twin/api/reference-point')
    const getReference = params => ref(new Request(`http://localhost/twin/api/reference-point?${params}`))
    const stored = await getReference('lineTagId=9&tagId=2')
    assert.equal(stored.status, 200)
    const storedData = (await stored.json()).data
    assert.deepEqual(storedData.referencePoint, rawReference)
    assert.equal(storedData.positioning.offsetZ, 5)
    const absentRecord = await getReference('lineTagId=9&tagId=3')
    assert.equal(absentRecord.status, 200)
    assert.equal((await absentRecord.json()).data.referencePoint, null)
    assert.equal((await getReference('lineTagId=9&tagId=123')).status, 404)
    assert.equal((await getReference('lineTagId=9')).status, 400)
    captured = false
    assert.equal((await getReference('lineTagId=9&tagId=2')).status, 503)

    disposeSource()
    assert.equal((await send('?lineTagId=9')).status, 503)

    await fiber.dispose()
    assert.equal(routes.size, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})


test('验证插件先挂载时独立提供页面，主插件挂载和卸载后仍可访问共享资源', async () => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
      routes.set(route.path, route.resource ?? route.handler)
      return () => routes.delete(route.path)
    },
  })

  try {
    let validation = ctx.plugin(verificationPlugin)
    await validation.await()
    const editor = await (await routes.get('/twin/scene-verification')()).text()
    assert.match(editor, /id="container-form"/)
    assert.match(editor, /id="stage-layout"/)
    const page = () => routes.get('/twin/scene-stage')()
    assert.match(await (await page()).text(), /href="\/twin\/scene-verification"[^>]+>返回管理/)
    assert.equal(routes.has('/twin/api/formal-scene'), false)
    const main = ctx.plugin(plugin, { formalScene: { stateFile: ':memory:' } })
    await main.await()
    assert.match(await (await page()).text(), /href="\/twin\/admin"[^>]+>返回管理/)
    await main.dispose()
    assert.equal(routes.has('/twin/api/formal-scene'), false)
    assert.equal((await routes.get('/twin/scene-verification/assets/scene-viewport.js')()).status, 200)
    assert.equal(routes.has('/twin/formal-scene/assets/scene-viewport.js'), false)
    await validation.dispose()
    assert.equal(routes.size, 0)
    validation = ctx.plugin(verificationPlugin)
    await validation.await()
    assert.equal((await page()).status, 200)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(routes.size, 0)
})

test('资产插件可独立挂载和卸载，提供场景查询与管理页面', async t => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.ok(!routes.has(route.path))
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  try {
    const dataDir = await mkdtemp(join(tmpdir(), 'tunnel-assets-'))
    t.after(() => rm(dataDir, { recursive: true, force: true }))
    const assets = await ctx.plugin(assetsPlugin, { dataDir }).await()
    assert.ok(routes.has('/twin/models'))
    assert.ok(routes.has('/twin/api/spaces'))
    assert.ok(routes.has('/twin/assets/static/open-design.css'))
    const page = await routes.get('/twin/models').resource()
    assert.doesNotMatch(await page.text(), /href="\/twin\/scene-overview"/)
    const service = ctx.get(sceneAssetsService)
    assert.deepEqual(await service.listSpaces(), [])
    const [result] = await service.resolve([{
      spaceIds: [1], reportMissingSpaces: true, legacyAssets: [],
    }])
    assert.deepEqual(result.assets, [])
    assert.match(result.issues[0].message, /空间节点 #1 不存在/)
    await assets.dispose()
    assert.equal(ctx.get(sceneAssetsService), undefined)
    assert.equal(routes.size, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('正式场景随资产依赖启停，验证路由保持独立', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tunnel-formal-assets-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  try {
    const verification = await ctx.plugin(verificationPlugin).await()
    const formal = await ctx.plugin(formalPlugin, { stateFile: ':memory:' }).await()
    assert.equal(routes.has('/twin/scene-overview'), false)
    const assets = await ctx.plugin(assetsPlugin, { dataDir }).await()
    await formal.await()
    assert.ok(routes.has('/twin/scene-overview'))
    assert.ok(routes.has('/twin/api/formal-scene/containers'))
    assert.ok(routes.has('/twin/formal-scene/assets/scene-viewport.js'))
    await assets.dispose()
    await formal.await()
    assert.equal(routes.has('/twin/scene-overview'), false)
    assert.ok(routes.has('/twin/scene-verification'))
    await ctx.plugin(assetsPlugin, { dataDir }).await()
    await formal.await()
    assert.ok(routes.has('/twin/scene-triple'))
    await formal.dispose()
    assert.equal(routes.has('/twin/scene-triple'), false)
    assert.ok(routes.has('/twin/api/spaces'))
    await verification.dispose()
    assert.equal(routes.has('/twin/scene-verification'), false)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(routes.size, 0)
})
