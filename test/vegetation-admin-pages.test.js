import assert from 'node:assert/strict'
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
  ctx.provide('tunnelMainAdmin', true)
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
  ctx.provide('tunnelAssetsAdmin', true)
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
  assert.equal(routes.size, 0)
})
