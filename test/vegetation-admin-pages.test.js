import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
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
  const fiber = ctx.plugin({ name: 'test-vegetation-admin-pages', apply: registerVegetationAdminPages })
  await fiber.await()
  t.after(() => ctx.fiber.dispose())

  const server = createServer((req, res) => routes.get(new URL(req.url, 'http://localhost').pathname).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  for (const path of ['/twin/vegetation-config', '/twin/vegetation-config/']) {
    const url = 'http://127.0.0.1:' + server.address().port + path + '?plugin=wrong&source=mesh&tab=wrong&instance=i&container=c&preset=p&plugin=x'
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = await fetch(url, { method, redirect: 'manual' })
      assert.equal(await response.text(), '')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      if (['GET', 'HEAD'].includes(method)) {
        assert.equal(response.status, 302)
        assert.equal(response.headers.get('location'), '/twin/plugins?plugin=vegetation&tab=config&source=mesh&instance=i&container=c&preset=p')
      } else {
        assert.equal(response.status, 405)
        assert.equal(response.headers.get('allow'), 'GET, HEAD')
      }
    }
  }
  await fiber.dispose()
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
  const built = new URL('../dist/web/', import.meta.url)
  const javascript = 'application/javascript; charset=utf-8'
  for (const [path, file, type] of [
    ['vegetation-editor.js', new URL('vegetation-editor.js', built), javascript],
    ['preview.js', new URL('vegetation-preview.js', built), javascript],
  ]) {
    const url = 'http://localhost/twin/vegetation-config' + (path ? '/' + path : '')
    const respond = options => routes.get(new URL(url).pathname).resource(new Request(url, options))
    const response = await respond()
    assert.equal(response.status, 200, path || '页面')
    assert.equal(response.headers.get('content-type'), type, path || '页面')
    const text = await response.text()
    assert.ok(text.length > 0, path || '页面')
    if (path) assert.equal(text, await readFile(file, 'utf8'), path)
    const head = await respond({ method: 'HEAD' })
    assert.equal(head.status, 200, path || '页面')
    assert.equal(await head.text(), '', path || '页面')
    assert.equal((await respond({ method: 'POST' })).status, 405, path || '页面')
  }
})
