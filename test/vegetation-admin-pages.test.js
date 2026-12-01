import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from '../dist/admin-pages.js'
import { registerVegetationAdminPages } from '../dist/vegetation-admin-pages.js'

test('vegetation admin pages register protected routes, assembly-aware navigation and shared Three assets', async t => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.equal(route.kind, 'exact')
    assert.ok(!routes.has(route.path))
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const mountPages = scope => ctx.plugin({ name: 'test-' + scope + '-admin-pages', apply: async pages => registerAdminPages(pages, scope) })
  const presets = mountPages('environment')
  await presets.await()
  const fiber = ctx.plugin({ name: 'test-vegetation-admin-pages', apply: registerVegetationAdminPages })
  await fiber.await()
  t.after(() => ctx.fiber.dispose())

  const get = path => routes.get(path).resource(new Request('http://localhost' + path))
  assert.ok(routes.has('/twin/vegetation-config'))
  const page = await (await get('/twin/vegetation-config')).text()
  assert.match(page, /<h2>场景运维<\/h2>[\s\S]*植被配置/)
  assert.match(page, /href="\/twin\/environment-presets"/)
  assert.doesNotMatch(page, /href="\/twin\/models#\/mesh-manager"/)
  assert.match(page, /"three":"\/twin\/vegetation-config\/assets\/three\.module\.min\.js"/)
  assert.match(page, /"three\/core":"\/twin\/vegetation-config\/assets\/three\.core\.min\.js"/)
  const meshBinding = await (await get('/twin/vegetation-config')).text()
  assert.match(meshBinding, /href="\/twin\/vegetation-config\?source=mesh"[^>]*>网格绑定/)
  const assets = mountPages('assets')
  await assets.await()
  const withAssets = await (await get('/twin/vegetation-config')).text()
  assert.match(withAssets, /href="\/twin\/models#\/mesh-manager"/)
  assert.equal((await get('/twin/vegetation-config/vegetation-admin.js')).status, 200)
  assert.equal((await get('/twin/vegetation-config/vegetation-admin-porcelain.css')).status, 200)
  assert.equal((await get('/twin/vegetation-config/vegetation-editor.js')).status, 200)
  assert.ok(routes.has('/twin/vegetation-config/assets/three.module.min.js'))
  assert.ok(routes.has('/twin/vegetation-config/assets/three.core.min.js'))
  assert.ok(routes.has('/twin/vegetation-config/preview.js'))
  const denied = await routes.get('/twin/vegetation-config').resource(new Request('http://localhost/twin/vegetation-config', { method: 'POST' }))
  assert.equal(denied.status, 405)
  await fiber.dispose()
  assert.equal(routes.has('/twin/vegetation-config'), false)
  await presets.dispose()
  await assets.dispose()
  assert.equal(routes.size, 0)
})

test('植被管理页的请求处理不同步读文件，各路由按声明的内容类型返回文件内容', { timeout: 5000 }, async t => {
  const source = await readFile(new URL('../src/vegetation-admin-pages.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /readFileSync/, '请求处理中不得同步读文件')
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const fiber = ctx.plugin({ name: 'test-vegetation-admin-assets', apply: registerVegetationAdminPages })
  await fiber.await()
  t.after(() => fiber.dispose())
  const web = new URL('../web/', import.meta.url)
  const built = new URL('../dist/web/', import.meta.url)
  const css = 'text/css; charset=utf-8', javascript = 'application/javascript; charset=utf-8'
  for (const [path, file, type] of [
    ['vegetation-admin-porcelain.css', new URL('vegetation-admin-porcelain.css', web), css],
    ['vegetation-admin-panels.css', new URL('vegetation-admin-panels.css', web), css],
    ['vegetation-admin-vegetation.css', new URL('vegetation-admin-vegetation.css', web), css],
    ['vegetation-editor.js', new URL('vegetation-editor.js', built), javascript],
    ['vegetation-admin.js', new URL('vegetation-admin.js', web), javascript],
    ['assets/three.module.min.js', new URL('three.module.min.js', built), javascript],
    ['assets/three.core.min.js', new URL('three.core.min.js', built), javascript],
    ['preview.js', new URL('vegetation-preview.js', built), javascript],
    ['', new URL('vegetation-admin.html', web), 'text/html; charset=utf-8'],
  ]) {
    const url = 'http://localhost/twin/vegetation-config' + (path ? '/' + path : '')
    const respond = options => routes.get(new URL(url).pathname).resource(new Request(url, options))
    const response = await respond()
    assert.equal(response.status, 200, path || '页面')
    assert.equal(response.headers.get('content-type'), type, path || '页面')
    const text = await response.text()
    assert.ok(text.length > 0, path || '页面')
    // 页面会注入管理菜单并改写 Three 的加载地址，其余资源须与磁盘上的文件逐字一致
    if (path) assert.equal(text, await readFile(file, 'utf8'), path)
    const head = await respond({ method: 'HEAD' })
    assert.equal(head.status, 200, path || '页面')
    assert.equal(await head.text(), '', path || '页面')
    assert.equal((await respond({ method: 'POST' })).status, 405, path || '页面')
  }
})
