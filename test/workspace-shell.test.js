import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as main from 'dsh-tunnel-view'
import * as assetsPlugin from 'dsh-tunnel-view/assets'
import * as dictionariesPlugin from 'dsh-tunnel-view/dictionaries'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import * as imageAdjustmentsPlugin from 'dsh-tunnel-view/image-adjustments'
import * as legacyBundle from 'dsh-tunnel-view/legacy-bundle'
import * as pluginManager from 'dsh-tunnel-view/plugin-manager'
import * as verificationPlugin from 'dsh-tunnel-view/scene-verification'
import * as vegetationPlugin from 'dsh-tunnel-view/vegetation'
import { ensureWorkspaceShell } from '../dist/workspace-shell.js'
import { workspaceShellService } from '../dist/workspace-shell-contract.js'

const titles = {
  '/twin/line-query': '线路与桩号查询', '/twin/segment-layout': '段布局查看', '/twin/mileage-calibration': '里程标定查看',
  '/twin/line-diagnostics': '线路诊断', '/twin/scene-verification': '场景验证', '/twin/environment-presets': '环境预设',
  '/twin/image-adjustments': '图像调整', '/twin/scene-containers': '场景容器', '/twin/vegetation-config': '植被配置',
  '/twin/meta-models': '元模型管理', '/twin/models': '模型管理', '/twin/tags': '空间与对象', '/twin/assembly-management': '装配管理',
  '/twin/models#/mesh-manager': '网格目录', '/twin/vegetation-config?source=mesh': '网格绑定',
  '/twin/plugins': '插件管理', '/twin/dictionaries': '数据字典',
  '/twin/scene-stage': '场景大屏', '/twin/scene-overview': '全线大屏', '/twin/scene-triple': '作业三屏',
}
const menuOf = (...groups) => groups.filter(([, paths]) => paths.length)
  .map(([title, paths]) => ({ title, links: paths.map(path => [path, titles[path]]) }))
const without = (menu, ...paths) => menuOf(...menu.map(({ title, links }) =>
  [title, links.map(([href]) => href).filter(href => !paths.includes(href))]))

/** 本测试的插件全部在线时，分组与组内顺序即侧边栏的顺序。 */
const fullMenu = menuOf(
  ['线路工程', ['/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics']],
  ['场景运维', ['/twin/scene-verification', '/twin/environment-presets', '/twin/image-adjustments', '/twin/scene-containers', '/twin/vegetation-config']],
  ['资源管理', ['/twin/meta-models', '/twin/models', '/twin/tags', '/twin/assembly-management', '/twin/models#/mesh-manager', '/twin/vegetation-config?source=mesh']],
  ['系统管理', ['/twin/plugins', '/twin/dictionaries']],
  ['可视化大屏', ['/twin/scene-stage', '/twin/scene-overview', '/twin/scene-triple']],
)
const extras = {
  verification: [verificationPlugin],
  imageAdjustments: [imageAdjustmentsPlugin, { stateFile: ':memory:' }],
  vegetation: [vegetationPlugin, { stateFile: ':memory:' }],
  pluginManager: [pluginManager],
  dictionaries: [dictionariesPlugin, { stateFile: ':memory:' }],
}
// 主入口自带线路、环境预设、资产与正式场景。其余入口独立登记菜单。
const stages = [
  [[], without(fullMenu, '/twin/scene-verification', '/twin/scene-stage', '/twin/image-adjustments',
    '/twin/vegetation-config', '/twin/vegetation-config?source=mesh', '/twin/plugins', '/twin/dictionaries')],
  [['imageAdjustments'], without(fullMenu, '/twin/scene-verification', '/twin/scene-stage',
    '/twin/vegetation-config', '/twin/vegetation-config?source=mesh', '/twin/plugins', '/twin/dictionaries')],
  [['imageAdjustments', 'vegetation'], without(fullMenu, '/twin/scene-verification', '/twin/scene-stage',
    '/twin/plugins', '/twin/dictionaries')],
  [['imageAdjustments', 'vegetation', 'verification', 'pluginManager', 'dictionaries'], fullMenu],
]
const businessPages = ['/twin/environment-presets', '/twin/image-adjustments', '/twin/vegetation-config', '/twin/meta-models', '/twin/assembly-management', '/twin/plugins', '/twin/dictionaries']

/** 侧边栏的分组与链接，不含标记当前页的 aria-current。 */
function sidebar(html) {
  const aside = /<aside class="admin-sidebar"[^>]*>([\s\S]*?)<\/aside>/.exec(html)?.[1]
  assert.ok(aside, '页面应有工作台侧边栏')
  return [...aside.matchAll(/<h2>([^<]*)<\/h2>([^<]*(?:<(?!h2>)[^<]*)*)/g)].map(([, title, links]) => ({
    title, links: [...links.matchAll(/<a [^>]*?href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(([, href, name]) => [href, name]),
  }))
}

function open(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  return {
    ctx, routes,
    async page(path) {
      const route = routes.get(path.split(/[?#]/, 1)[0])
      assert.ok(route, `缺少路由 ${path}`)
      return (await route.resource(new Request('http://localhost' + path))).text()
    },
  }
}

async function mount(ctx, ...names) {
  const fibers = {}
  for (const name of names) {
    const [plugin, config] = extras[name]
    fibers[name] = ctx.plugin(plugin, config)
    await fibers[name].await()
  }
  return fibers
}

test('插件逐个上线后，线路查询、图像调整与植被配置页的侧边栏分组和链接完全一致', async t => {
  const { ctx, routes, page } = open(t)
  await ctx.plugin(main, { formalScene: { stateFile: ':memory:' } }).await()
  const online = new Set()
  for (const [names, menu] of stages) {
    await mount(ctx, ...names.filter(name => !online.has(name)))
    for (const name of names) online.add(name)
    for (const path of ['/twin/line-query', '/twin/environment-presets', '/twin/image-adjustments', '/twin/vegetation-config',
      '/twin/meta-models', '/twin/assembly-management', '/twin/scene-containers', '/twin/scene-verification', '/twin/scene-overview',
      '/twin/plugins', '/twin/dictionaries']) {
      if (!routes.has(path)) continue
      const html = await page(path)
      assert.deepEqual(sidebar(html), menu, path)
      // 可视化大屏在新标签页打开，链接上多一个 target。
      assert.ok(html.includes(`href="${path}" aria-current="page"`) || html.includes(`href="${path}" target="_blank" rel="noopener" aria-current="page"`),
        `${path} 应标出当前页`)
      const script = /<script type="module" src="([^"]*workspace-menu\.js)"><\/script>/.exec(html)
      if (script) assert.ok(routes.has(script[1]), `${path} 的菜单脚本地址应可访问`)
    }
  }
})

test('卸载插件后它的菜单项与路由立即消失，重新装配后恢复', async t => {
  const { ctx, routes, page } = open(t)
  await ctx.plugin(main, { formalScene: { stateFile: ':memory:' } }).await()
  const fibers = await mount(ctx, 'verification', 'imageAdjustments', 'vegetation', 'pluginManager', 'dictionaries')
  for (const path of ['/twin/line-query', '/twin/image-adjustments', '/twin/vegetation-config', '/twin/plugins', '/twin/dictionaries']) {
    assert.deepEqual(sidebar(await page(path)), fullMenu, path)
  }
  // 植被页沿用模板自带的顶栏开关；web/vegetation-admin.js 已绑定开关点击，再加载 workspace-menu.js 会二次翻转。
  const vegetation = await page('/twin/vegetation-config')
  assert.match(vegetation, /id="admin-menu-toggle"/)
  assert.doesNotMatch(vegetation, /workspace-menu\.js/)

  let expected = fullMenu
  const step = async (name, title, ...paths) => {
    await fibers[name].dispose()
    expected = without(expected, ...paths)
    for (const path of ['/twin/line-query', '/twin/environment-presets', ...businessPages]) {
      if (!routes.has(path)) continue
      const html = await page(path)
      assert.deepEqual(sidebar(html), expected, `${name} 卸载后的 ${path}`)
      assert.doesNotMatch(html, new RegExp(`>${title}<`), `${name} 卸载后的 ${path} 不应再有${title}`)
    }
    assert.equal(routes.has(paths[0].split(/[?#]/, 1)[0]), false)
  }
  await step('vegetation', '植被配置', '/twin/vegetation-config', '/twin/vegetation-config?source=mesh')
  await step('imageAdjustments', '图像调整', '/twin/image-adjustments')
  await step('verification', '场景验证', '/twin/scene-verification', '/twin/scene-stage')
  await step('pluginManager', '插件管理', '/twin/plugins')
  await step('dictionaries', '数据字典', '/twin/dictionaries')
  await mount(ctx, 'imageAdjustments', 'vegetation', 'verification', 'pluginManager', 'dictionaries')
  for (const path of ['/twin/line-query', '/twin/image-adjustments', '/twin/vegetation-config', '/twin/plugins', '/twin/dictionaries']) {
    assert.deepEqual(sidebar(await page(path)), fullMenu, `重新装配后的 ${path}`)
  }
})

test('不含主入口时各插件经 legacy-bundle 与独立入口装配，正式场景卸载后菜单随之增减', async t => {
  const { ctx, routes, page } = open(t)
  await ctx.plugin(legacyBundle, { formalScene: { stateFile: ':memory:' }, modules: { assets: false, formal: false } }).await()
  await ctx.plugin(assetsPlugin).await()
  const formal = ctx.plugin(formalPlugin, { stateFile: ':memory:' })
  await formal.await()
  await mount(ctx, 'verification', 'imageAdjustments', 'vegetation', 'pluginManager', 'dictionaries')
  const pages = [...businessPages, '/twin/scene-containers', '/twin/scene-verification']
  const business = without(fullMenu, ...fullMenu[0].links.map(([href]) => href))
  for (const path of pages) assert.deepEqual(sidebar(await page(path)), business, path)
  assert.match(await page('/twin/image-adjustments'), /<a class="brand admin-brand" href="\/twin\/image-adjustments">/)
  // 线路域的页面与接口只由主入口提供。
  for (const path of ['/twin/admin', '/twin/line-query', '/twin/api/lines', '/twin/api/linear-spans']) {
    assert.equal(routes.has(path), false, path)
  }
  await formal.dispose()
  const shrunk = without(business, '/twin/scene-containers', '/twin/scene-overview', '/twin/scene-triple')
  for (const path of pages.filter(path => path !== '/twin/scene-containers')) {
    assert.deepEqual(sidebar(await page(path)), shrunk, `正式场景卸载后的 ${path}`)
  }
  assert.equal(routes.has('/twin/scene-containers'), false)
  assert.equal(routes.has('/twin/scene-overview'), false)
  await ctx.plugin(formalPlugin, { stateFile: ':memory:' }).await()
  assert.deepEqual(sidebar(await page('/twin/image-adjustments')), business)
})

test('工作台壳层在同一根作用域内共用同一份登记表', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const shell = ensureWorkspaceShell(ctx)
  assert.equal(ensureWorkspaceShell(ctx), shell)
  assert.equal(ctx.get(workspaceShellService), shell)
  const child = ctx.plugin({ name: 'test-shell-consumer', apply: scope => {
    scope.effect(() => shell.register({ scope: 'test', home: '/test', entries: [] }))
    assert.equal(ensureWorkspaceShell(scope), shell)
    assert.equal(scope.tunnelWorkspaceShell, shell)
  } })
  await child.await()
  assert.equal(shell.has('test'), true)
  await child.dispose()
  assert.equal(shell.has('test'), false)
  assert.notEqual(ensureWorkspaceShell(new Context()), shell)
})

test('管理页的请求处理器不同步读盘', async t => {
  const { ctx, page } = open(t)
  await ctx.plugin(main, { formalScene: { stateFile: ':memory:' } }).await()
  await mount(ctx, 'verification', 'imageAdjustments', 'vegetation', 'pluginManager', 'dictionaries')
  const sync = fs.readFileSync
  fs.readFileSync = () => { throw new Error('请求期同步读盘') }
  syncBuiltinESMExports()
  t.after(() => { fs.readFileSync = sync; syncBuiltinESMExports() })
  for (const path of ['/twin/admin-assets/workspace-menu.js', '/twin/admin-assets/open-design.css', '/twin/line-query/line-query.css',
    '/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics', '/twin/line-query/line-query.js',
    '/twin/environment-presets', '/twin/environment-presets/environment-presets.js', '/twin/admin-assets/environment-editor.js',
    '/twin/meta-models', '/twin/models', '/twin/tags', '/twin/assembly-management', '/twin/admin-assets/management.js', '/twin/admin-assets/management.css',
    '/twin/scene-containers', '/twin/scene-overview', '/twin/scene-triple', '/twin/formal-scene/formal-scene.js',
    '/twin/scene-verification', '/twin/scene-stage', '/twin/scene-verification/assets/workspace-menu.js',
    '/twin/image-adjustments', '/twin/image-adjustments/assets/image-adjustments.js', '/twin/vegetation-config',
    '/twin/vegetation-config/vegetation-admin.js', '/twin/plugins', '/twin/plugins/assets/plugin-manager.js',
    '/twin/dictionaries', '/twin/dictionaries/assets/dictionaries.js', '/twin/dictionaries/assets/dictionaries.css']) {
    assert.ok((await page(path)).length > 0, path)
  }
})
