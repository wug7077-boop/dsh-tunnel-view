import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as main from 'dsh-tunnel-view'
import * as environment from 'dsh-tunnel-view/environment'

test('预设编辑保持源快照，连续保存和复制按修订约束', async t => {
  const catalogFile = fileURLToPath(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url))
  const original = await readFile(catalogFile, 'utf8')
  const folder = await mkdtemp(join(tmpdir(), 'environment-editor-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const editableCatalogFile = join(folder, 'presets.json')
  async function open(config) {
    const ctx = new Context()
    const fiber = ctx.plugin(environment, { catalogFile, ...config })
    await fiber.await()
    t.after(() => fiber.dispose())
    return ctx.get(environment.environmentService)
  }
  const readOnly = await open({})
  assert.equal((await readOnly.listOriginals()).editable, false)
  await assert.rejects(readOnly.saveOriginal({ action: 'create' }), { status: 503 })
  const service = await open({ editableCatalogFile })
  const { defaultId } = await service.listOriginals()
  const seed = await service.readOriginal(defaultId)
  const config = structuredClone(seed.original)
  config.lighting.zones.overview.directional.intensity = 2
  config.lighting.zones.overview.directional.direction = { mode: 'offset', offset: [30, 40, 0] }
  const item = await service.saveOriginal({ action: 'create', name: ' 环境草稿 ', config })
  assert.equal(item.revision, 1)
  assert.equal(item.name, '环境草稿')
  assert.notEqual(item.id, defaultId)
  const copy = await service.saveOriginal({ action: 'copy', id: item.id, expectRevision: 1, name: '副本', config: {} })
  assert.notEqual(copy.id, item.id)
  assert.deepEqual((await service.readOriginal(copy.id)).original, config)
  const update = name => service.saveOriginal({ action: 'update', id: item.id, expectRevision: 1, name, config })
  const simultaneous = await Promise.allSettled([update('重命名'), update('旧草稿')])
  assert.equal(simultaneous[0].value.revision, 2)
  assert.equal(simultaneous[1].reason.status, 409)
  await assert.rejects(service.saveOriginal({ action: 'create', name: '无效配置', config: {} }), { status: 400 })
  const restarted = await open({ editableCatalogFile })
  assert.equal((await restarted.readOriginal(item.id)).name, '重命名')
  const { directional } = (await restarted.resolve(item.id, 2)).lighting
  assert.equal(directional.intensity, 2)
  assert.deepEqual(directional.direction, [0.6, 0.8, 0])
  assert.equal(directional.distance, 50)
  await assert.rejects(restarted.resolve(item.id, 1), { status: 409 })
  assert.equal(await readFile(catalogFile, 'utf8'), original)
})

test('停用验证插件后，离线容器引用仍阻止删除预设', async t => {
  const fixture = path => fileURLToPath(new URL('../fixtures/' + path, import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'environment-offline-references-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const catalogFile = fixture('scene-verification/environment-presets.json')
  const stageFile = fixture('scene-stage/catalog.json')
  const savedStage = join(root, 'stage.json')
  const routes = new Map()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  await ctx.plugin(environment, { catalogFile, editableCatalogFile: join(root, 'presets.json') }).await()
  await ctx.plugin(main, { formalScene: {
    stateFile: ':memory:', verificationPresetReferences: { catalogFile: stageFile, editableCatalogFile: savedStage },
  } }).await()
  assert.equal(routes.has('/twin/api/scene-stage'), false)
  const service = ctx.get(environment.environmentService)
  const { defaultId } = await service.listOriginals()
  const { revision } = await service.readOriginal(defaultId)
  const copy = await service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '离线引用' })
  const stage = JSON.parse(await readFile(stageFile, 'utf8'))
  stage.containers[0].presetId = copy.id
  stage.containers[0].enabled = false
  await writeFile(savedStage, JSON.stringify(stage))

  const request = query => routes.get('/twin/api/environment-presets').resource(new Request(
    'http://localhost/twin/api/environment-presets?' + query,
  ))
  const { references } = await (await request('id=' + copy.id + '&references=1')).json()
  assert.deepEqual(references.map(({ id, editable, enabled }) => ({ id, editable, enabled })),
    [{ id: stage.containers[0].id, editable: false, enabled: false }])
  const server = createServer(routes.get('/twin/api/environment-presets/save').handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const remove = () => fetch('http://127.0.0.1:' + server.address().port, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'delete', id: copy.id, expectRevision: copy.revision }),
  })
  const blocked = await remove()
  assert.equal(blocked.status, 409)
  assert.match((await blocked.json()).error, /预设仍被场景容器引用/)
  stage.containers[0].presetId = null
  await writeFile(savedStage, JSON.stringify(stage))
  assert.equal((await remove()).status, 200)
})

test('容器绑定与预设删除互斥，正式绑定、验证目录和预设目录并行写入不死锁', { timeout: 10000 }, async t => {
  const fixture = path => fileURLToPath(new URL('../fixtures/' + path, import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'environment-bind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stageFile = fixture('scene-stage/catalog.json')
  const savedStage = join(root, 'stage.json')
  const bindingsFile = join(root, 'environment.json')
  const routes = new Map()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  await writeFile(savedStage, await readFile(stageFile))
  await ctx.plugin(environment, {
    catalogFile: fixture('scene-verification/environment-presets.json'), editableCatalogFile: join(root, 'presets.json'),
  }).await()
  await ctx.plugin(main, {
    formalScene: { stateFile: ':memory:', environmentBindingsFile: bindingsFile },
    sceneStage: { catalogFile: stageFile, editableCatalogFile: savedStage },
  }).await()
  const service = ctx.get(environment.environmentService)
  const { defaultId } = await service.listOriginals()
  const { revision } = await service.readOriginal(defaultId)
  const preset = await service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '绑定目标' })
  const server = createServer((req, res) => routes.get(req.url).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  // 写入若死锁，请求会一直挂着；先断开连接再关服务，测试才会以失败收场而不是挂起。
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const post = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const presets = '/twin/api/environment-presets'
  const bind = (kind, containerId, presetId, expectRevision) =>
    post(presets + '/save', { action: 'bind', kind, containerId, presetId, expectRevision })
  const listed = await routes.get(presets).resource(new Request('http://localhost' + presets + '?bindings=1'))
  const containers = (await listed.json()).containers
  const formal = containers.filter(({ kind, editable }) => kind === 'formal' && editable)
  const stage = containers.filter(({ kind, editable }) => kind === 'stage' && editable)
  assert.ok(formal.length >= 2 && stage.length >= 1)
  // 两个正式容器基于同一修订并发绑定：一个落盘，另一个被明确拒绝而不是覆盖
  const racing = await Promise.all(formal.slice(0, 2).map(({ id }) => bind('formal', id, null, 1)))
  const winner = racing.findIndex(({ status }) => status === 200)
  assert.deepEqual(racing.map(({ status }) => status).sort(), [200, 409])
  assert.deepEqual(JSON.parse(await readFile(bindingsFile, 'utf8')).overrides, { [formal[winner].id]: null })
  // 正式绑定、验证目录绑定与保存预设分属三个文件，同时提交都能完成
  const [bound, staged, created] = await Promise.all([
    bind('formal', formal[1 - winner].id, null, 2),
    bind('stage', stage[0].id, preset.id, 1),
    service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name: '并发保存' }),
  ])
  assert.equal(bound.status, 200)
  assert.equal(staged.status, 200)
  assert.ok(created.id)
  const stageContainers = async () => JSON.parse(await readFile(savedStage, 'utf8')).containers
  assert.equal((await stageContainers()).find(({ id }) => id === stage[0].id).presetId, preset.id)
  // 仍被验证场景容器引用的预设不能删除，解除绑定后才能删除
  const remove = () => post(presets + '/save', { action: 'delete', id: preset.id, expectRevision: preset.revision })
  assert.equal((await remove()).status, 409)
  assert.equal((await bind('stage', stage[0].id, null, 2)).status, 200)
  assert.equal((await remove()).status, 200)
  // 验证目录的整目录保存先取全局锁再取目录文件的锁，与容器绑定共用同一修订序列
  const layout = JSON.parse(await readFile(savedStage, 'utf8')).layouts[0]
  const saved = await post('/twin/api/scene-stage/save', { expectRevision: 3, kind: 'layout', value: layout })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).revision, 4)
})
