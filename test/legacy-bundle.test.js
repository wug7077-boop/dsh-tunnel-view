import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as main from 'dsh-tunnel-view'
import * as assetsPlugin from 'dsh-tunnel-view/assets'
import * as environment from 'dsh-tunnel-view/environment'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import { formalContainerDirectoryService } from 'dsh-tunnel-view/formal-scene-contract'
import * as imageAdjustmentsPlugin from 'dsh-tunnel-view/image-adjustments'
import * as legacyBundle from 'dsh-tunnel-view/legacy-bundle'
import { sceneAssetsService } from 'dsh-tunnel-view/scene-assets-contract'
import * as verificationPlugin from 'dsh-tunnel-view/scene-verification'
import * as vegetationPlugin from 'dsh-tunnel-view/vegetation'

const fixture = path => fileURLToPath(new URL('../fixtures/' + path, import.meta.url))
const stageCatalog = fixture('scene-stage/catalog.json')
const presetCatalog = fixture('scene-verification/environment-presets.json')
const emptyAssets = { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) }
// 主入口相对 legacy-bundle 多出的线路域：页面、页面脚本与查询接口。
const lineDomain = [
  '/twin/admin-assets/open-design.css', '/twin/admin-assets/workspace-menu.js', '/twin/line-query/line-query.css',
  '/twin/admin', '/twin/admin/', '/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics',
  '/twin/line-query/line-query.js', '/twin/segment-layout/segment-layout.js', '/twin/mileage-calibration/mileage-calibration.js',
  '/twin/line-diagnostics/line-diagnostics.js', '/twin/admin-assets/layout-csv.js', '/twin/admin-assets/query.js',
  '/twin/api/lines', '/twin/api/linear-spans', '/twin/api/chainage', '/twin/api/segment-detail', '/twin/api/mileage-calibration',
  '/twin/api/reference-point', '/twin/api/linear-bend-config',
]
const sidebarOf = html => /<aside class="admin-sidebar"[^>]*>[\s\S]*?<\/aside>/.exec(html)[0]
// 顶栏、侧边栏和“返回管理”链接随在线插件变化，比较页面正文时去掉。
const navigation = /<header class="top admin-topbar"[\s\S]*?<\/header>|<aside class="admin-sidebar"[^>]*>[\s\S]*?<\/aside>|<a[^>]*>返回管理<\/a>/g

async function temp(t, name) {
  const dir = await mkdtemp(join(tmpdir(), name))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function host(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const resource = (path, init) => routes.get(path.split('?')[0]).resource(new Request('http://localhost' + path, init))
  return {
    ctx, routes, resource,
    page: async path => (await resource(path)).text(),
    json: async path => (await resource(path)).json(),
  }
}

/** Node 风格的处理器经本机端口调用。 */
async function poster(t, routes, path) {
  const server = createServer(routes.get(path).handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + path
  return {
    get: async () => (await fetch(url)).json(),
    post: async input => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
      return { status: response.status, body: await response.json() }
    },
  }
}

const containersOf = layout => layout.slots.map(slot => [slot.baseline.container.name, slot.baseline.container.id])

test('legacy-bundle 按旧组合配置装配，与主入口相比只少线路域', async t => {
  const dir = await temp(t, 'legacy-bundle-')
  const config = {
    management: { dataDir: join(dir, 'data') },
    sceneStage: { catalogFile: stageCatalog, editableCatalogFile: join(dir, 'stage.json') },
    formalScene: { stateFile: ':memory:', environmentBindingsFile: join(dir, 'formal.environment.json') },
  }
  assert.equal(legacyBundle.name, 'dsh-tunnel-view-legacy-bundle')
  const bundle = host(t)
  const kernel = host(t)
  await bundle.ctx.plugin(legacyBundle, config).await()
  await kernel.ctx.plugin(main, config).await()
  for (const path of bundle.routes.keys()) assert.ok(kernel.routes.has(path), `主入口缺少 ${path}`)
  assert.deepEqual([...kernel.routes.keys()].filter(path => !bundle.routes.has(path)).sort(), [...lineDomain].sort())

  assert.equal(bundle.routes.has('/twin/environment-presets'), false)
  const pages = ['/twin/meta-models', '/twin/models', '/twin/tags', '/twin/scene-containers',
    '/twin/scene-overview', '/twin/scene-triple', '/twin/scene-verification', '/twin/scene-stage']
  for (const path of pages) {
    const [page, reference] = await Promise.all([bundle.page(path), kernel.page(path)])
    // 侧边栏只少线路工程一组；去掉导航后的正文与主入口逐字一致。
    assert.equal(sidebarOf(page), sidebarOf(reference).replace(/<section data-surface="group"><h2>线路工程<\/h2>[\s\S]*?<\/section>/, ''), path)
    assert.equal(page.replace(navigation, ''), reference.replace(navigation, ''), path)
    assert.doesNotMatch(page, /href="\/twin\/admin"/, path)
    for (const [, asset] of page.matchAll(/<(?:link|script)[^>]*?(?:href|src)="(\/twin[^"]*)"/g)) {
      assert.ok(bundle.routes.has(asset), `${path} 引用的 ${asset} 应已登记`)
    }
  }
  assert.match(await bundle.page('/twin/scene-stage'), /href="\/twin\/scene-verification"[^>]*>返回管理/)
  assert.match(await kernel.page('/twin/scene-stage'), /href="\/twin\/admin"[^>]*>返回管理/)
  // 页面脚本继续引用的模块同样由 legacy-bundle 自己提供。
  for (const [path, route] of bundle.routes) {
    if (!path.endsWith('.js')) continue
    const source = await (await route.resource(new Request('http://localhost' + path))).text()
    for (const [, target] of source.matchAll(/(?:from|import)\s*\(?\s*['"](\/twin[^'"]+)['"]/g)) {
      assert.ok(bundle.routes.has(target), `${path} 引用的 ${target} 应已登记`)
    }
  }
  for (const [layout, expected] of [['layout-overview', [['全线纵览', 'scene-s0']]],
    ['layout-work', [['单体场景', 'scene-s1'], ['分段场景', 'scene-s2'], ['构件与设备场景', 'scene-s3']]]]) {
    assert.deepEqual(containersOf(await bundle.json('/twin/api/formal-scene?layout=' + layout)), expected)
    assert.deepEqual(containersOf(await kernel.json('/twin/api/formal-scene?layout=' + layout)), expected)
  }
})

test('同一作用域重复装配同一插件时立即报错，不影响已装配的实例', async t => {
  const dir = await temp(t, 'duplicate-mount-')
  const inMemory = { stateFile: ':memory:' }
  const route = path => ({ routes }) => routes.has(path)
  // 环境插件只提供服务、不登记路由，以服务是否在线为准。
  const entries = [
    ['资产与空间插件', [assetsPlugin], route('/twin/meta-models')],
    ['正式场景插件', [formalPlugin, inMemory], route('/twin/scene-containers')],
    ['环境预设插件', [environment, { catalogFile: presetCatalog, stateFile: ':memory:' }], ({ ctx }) => Boolean(ctx.get(environment.environmentService))],
    ['场景验证插件', [verificationPlugin], route('/twin/scene-verification')],
    ['植被插件', [vegetationPlugin, inMemory], route('/twin/vegetation-config')],
    ['图像调整插件', [imageAdjustmentsPlugin, inMemory], route('/twin/image-adjustments')],
    ['主插件', [main, { formalScene: inMemory, management: { dataDir: join(dir, 'main') } }], route('/twin/line-query')],
    ['主插件', [legacyBundle, { formalScene: inMemory, management: { dataDir: join(dir, 'bundle') } }], route('/twin/scene-containers')],
  ]
  for (const [label, entry, alive] of entries) {
    const target = host(t)
    const { ctx, routes } = target
    if (entry[0] === formalPlugin) ctx.provide(sceneAssetsService, emptyAssets)
    const first = ctx.plugin(...entry)
    await first.await()
    const count = routes.size
    await assert.rejects(ctx.plugin(...entry).await(), new RegExp(label + '已在当前作用域装配，请勿重复挂载。'), label)
    assert.equal(routes.size, count, label)
    await first.dispose()
    assert.equal(routes.size, 0, label)
    assert.equal(alive(target), false, `${label} 卸载后应已下线`)
    await ctx.plugin(...entry).await()
    assert.equal(alive(target), true, `${label} 重新装配后应已恢复`)
  }
  // 主入口与 legacy-bundle 互相排斥；主入口内部装配的插件已被独立装配时，主入口整体失败且不留残余。
  const mixed = [
    [[main, undefined], [legacyBundle, /主插件已在当前作用域装配，请勿重复挂载。/]],
    [[legacyBundle, undefined], [main, /legacy-bundle 已在当前作用域装配，主插件与它只能装配一个/]],
    [[assetsPlugin, undefined], [main, /资产与空间插件已在当前作用域装配/]],
  ]
  for (const [index, [first, second]] of mixed.entries()) {
    const { ctx, routes } = host(t)
    const management = { formalScene: inMemory, management: { dataDir: join(dir, 'mixed-' + index) } }
    await ctx.plugin(first[0], first[0] === assetsPlugin ? undefined : management).await()
    const count = routes.size
    await assert.rejects(ctx.plugin(second[0], second[0] === assetsPlugin ? undefined : management).await(), second[1])
    assert.equal(routes.size, count)
    assert.equal(routes.has('/twin/line-query'), first[0] === main, '失败的主入口不留线路域页面')
  }
})

test('正式容器目录经 catalogFile 外置后，正式场景与图像调整按自定义目录渲染和保存', async t => {
  const dir = await temp(t, 'formal-catalog-')
  // 以默认夹具为底，换掉全部容器编号和名称。
  const names = { 全线纵览: '港口总览', 单体场景: '泊位场景', 分段场景: '岸线场景', '构件|设备场景': '门机|设备场景' }
  const custom = JSON.parse((await readFile(fixture('formal-scene/catalog.json'), 'utf8')).replaceAll('scene-s', 'harbor-'))
  for (const row of [...custom.containers, ...custom.layouts]) row.name = names[row.name] ?? row.name
  const catalogFile = join(dir, 'harbor-catalog.json')
  await writeFile(catalogFile, JSON.stringify(custom))
  const harbor = [['harbor-0', '港口总览'], ['harbor-1', '泊位场景'], ['harbor-2', '岸线场景'], ['harbor-3', '门机与设备场景']]

  const { ctx, routes, resource, page, json } = host(t)
  ctx.provide(sceneAssetsService, emptyAssets)
  await ctx.plugin(formalPlugin, { stateFile: ':memory:', catalogFile }).await()
  await ctx.plugin(imageAdjustmentsPlugin, { stateFile: ':memory:' }).await()
  await ctx.plugin(environment, { catalogFile: presetCatalog, stateFile: ':memory:' }).await()
  await ctx.plugin(legacyBundle, { formalScene: { stateFile: ':memory:' }, modules: { assets: false, formal: false } }).await()
  assert.deepEqual(ctx.get(formalContainerDirectoryService).containers.map(({ id, name }) => [id, name]), harbor)
  const overview = await json('/twin/api/formal-scene?layout=layout-overview')
  assert.deepEqual(containersOf(overview), [['港口总览', 'harbor-0']])
  assert.deepEqual(overview.imageAdjustments.containers.map(({ id, name }) => [id, name]), harbor)
  assert.deepEqual(containersOf(await json('/twin/api/formal-scene?layout=layout-work')).map(([name]) => name),
    ['泊位场景', '岸线场景', '门机与设备场景'])
  assert.match(await page('/twin/scene-overview'), /href="\/twin\/scene-overview" target="_blank" rel="noopener" aria-current="page"/)
  // 预设管理页的容器列表同样来自这份目录，链接按容器所在的布局推导。
  const { containers } = await json('/twin/api/environment-presets?bindings=1')
  assert.deepEqual(containers.map(({ id, name, kind }) => [id, name, kind]),
    harbor.map(([id, name]) => [id, name, 'formal']))

  const image = await poster(t, routes, '/twin/api/image-adjustments')
  const initial = await image.get()
  assert.deepEqual(initial.containers.map(({ id, name }) => [id, name]), harbor)
  const saved = await image.post({ containerId: 'harbor-0', revision: initial.revision, smaa: true, bloom: false })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.containers.map(({ id, smaa }) => [id, smaa]), harbor.map(([id], index) => [id, index === 0]))
  assert.equal((await image.post({ containerId: 'scene-s0', revision: saved.body.revision, smaa: true, bloom: false })).status, 404)
  assert.equal((await resource('/twin/image-adjustments')).status, 200)

  // 图像调整单独装配、没有正式场景时，按自己的 catalogFile 取容器。
  const alone = host(t)
  await alone.ctx.plugin(imageAdjustmentsPlugin, { stateFile: ':memory:', catalogFile }).await()
  const read = await alone.ctx.get('tunnelImageAdjustments').read()
  assert.deepEqual(read.containers.map(({ id, name }) => [id, name]), harbor)

  // 目录读不出或结构不对时在装配阶段报错，不留半装配的插件。
  const empty = join(dir, 'empty.json')
  await writeFile(empty, '{"containers":[]}')
  for (const [file, message] of [[join(dir, 'missing.json'), /无法读取正式场景目录/], [empty, /正式场景目录格式无效/]]) {
    const broken = host(t)
    broken.ctx.provide(sceneAssetsService, emptyAssets)
    await assert.rejects(broken.ctx.plugin(formalPlugin, { stateFile: ':memory:', catalogFile: file }).await(), message)
    assert.equal(broken.routes.size, 0)
  }
  // 目录只在装配时异步读取，模块顶层不再同步读盘。
  assert.doesNotMatch(await readFile(new URL('../src/formal-scene-directory.ts', import.meta.url), 'utf8'), /readFileSync/)
})

test('组合入口转交独立数据库，种子移除后仍能上线并提供离线动态环境引用', async t => {
  const dir = await temp(t, 'formal-offline-db-')
  const formalScene = { stateFile: join(dir, 'state.sqlite'), catalogFile: join(dir, 'seed.json'),
    environmentBindingsFile: join(dir, 'bindings.json') }
  await writeFile(formalScene.catalogFile, await readFile(fixture('formal-scene/catalog.json')))
  const { ctx, routes } = host(t)
  ctx.provide(sceneAssetsService, emptyAssets)
  await ctx.plugin(environment, { catalogFile: presetCatalog, stateFile: ':memory:' }).await()
  const config = { formalScene, modules: { assets: false } }
  const online = await ctx.plugin(legacyBundle, config).await()
  const api = await poster(t, routes, '/twin/api/formal-scene/containers')
  const { body: c, status } = await api.post({ name: '动态引用' })
  assert.equal(status, 200)
  const { defaultId } = await ctx.tunnelSceneEnvironment.listOriginals()
  await ctx.get('tunnelFormalEnvironmentBindings').save(c.id, defaultId, 1)
  await online.dispose()
  await rm(formalScene.catalogFile)
  const offline = await ctx.plugin(main, { formalScene, modules: { assets: false, formal: false } }).await()
  const refs = await ctx.get(environment.environmentService).listReferences(defaultId)
  assert.deepEqual(refs.filter(row => row.id === c.id).map(row => [row.id, row.editable]), [[c.id, false]])
  await offline.dispose()
  await ctx.plugin(legacyBundle, config).await()
  assert.equal(await ctx.get(formalContainerDirectoryService).hasContainer(c.id), true)
})
