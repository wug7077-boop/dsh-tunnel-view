import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { registerProtectedResource } from './web-resource.js'

const root = '/twin/vegetation-config'
const packageWeb = new URL('../web/', import.meta.url)
const hostBuild = new URL('./web/', import.meta.url)
const pageSource = new URL('vegetation-admin.html', packageWeb)
const routes = [
  ['vegetation-admin-porcelain.css', new URL('vegetation-admin-porcelain.css', packageWeb), 'text/css; charset=utf-8'],
  ['vegetation-admin-panels.css', new URL('vegetation-admin-panels.css', packageWeb), 'text/css; charset=utf-8'],
  ['vegetation-admin-vegetation.css', new URL('vegetation-admin-vegetation.css', packageWeb), 'text/css; charset=utf-8'],
  ['vegetation-editor.js', new URL('vegetation-editor.js', hostBuild), 'application/javascript; charset=utf-8'],
  ['vegetation-admin.js', new URL('vegetation-admin.js', packageWeb), 'application/javascript; charset=utf-8'],
  ['assets/three.module.min.js', new URL('three.module.min.js', hostBuild), 'application/javascript; charset=utf-8'],
  ['assets/three.core.min.js', new URL('three.core.min.js', hostBuild), 'application/javascript; charset=utf-8'],
  ['preview.js', new URL('vegetation-preview.js', hostBuild), 'application/javascript; charset=utf-8'],
] as const

function menu(ctx: Context) {
  const environment = ctx.get('tunnelMainAdmin')
    ? '<a href="/twin/environment-presets" class="admin-menu-link">环境预设</a>' : ''
  const meshDirectory = ctx.get('tunnelAssetsAdmin')
    ? '<a href="/twin/models#/mesh-manager" class="admin-menu-link">网格目录</a>' : ''
  const imageAdjustments = ctx.get('tunnelImageAdjustmentsAdmin')
    ? '<a href="/twin/image-adjustments" class="admin-menu-link">图像调整</a>' : ''
  return `<aside class="admin-sidebar"><nav data-od-slot="nav" aria-label="管理菜单">
    <section><h2>场景运维</h2>${environment}${imageAdjustments}<a href="${root}" aria-current="page" class="admin-menu-link">植被配置</a></section>
    <section><h2>资源管理</h2>${meshDirectory}
      <a href="${root}?source=mesh" class="admin-menu-link">网格绑定</a></section>
  </nav></aside>`
}

function html(ctx: Context, page: string) {
  return page
    .replace(/<aside class="admin-sidebar">[\s\S]*?<\/aside>/, menu(ctx))
    .replaceAll('"/twin/vegetation-config/three.module.min.js"', '"/twin/vegetation-config/assets/three.module.min.js"')
    .replaceAll('"/twin/vegetation-config/three.core.min.js"', '"/twin/vegetation-config/assets/three.core.min.js"')
}

async function response(request: Request, contentType: string, body: () => Promise<string>) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })
  }
  try {
    return new Response(request.method === 'HEAD' ? null : await body(), {
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  }
}

/** Register the protected vegetation editor page and its allow-listed static assets. */
export function registerVegetationAdminPages(ctx: Context): void {
  ctx.provide('tunnelVegetationAdmin', true)
  ctx.effect(() => registerProtectedResource(ctx, root, request =>
    response(request, 'text/html; charset=utf-8', async () => html(ctx, await readFile(pageSource, 'utf8')))))
  ctx.effect(() => registerProtectedResource(ctx, root + '/', async request => request.method === 'GET' || request.method === 'HEAD'
    ? new Response(null, { status: 302, headers: { location: root, 'cache-control': 'no-store' } })
    : new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })))
  for (const [path, file, type] of routes) {
    ctx.effect(() => registerProtectedResource(ctx, root + '/' + path, request =>
      response(request, type, () => readFile(file, 'utf8'))))
  }
}
