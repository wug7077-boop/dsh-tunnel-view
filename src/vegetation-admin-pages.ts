import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { ensureWorkspaceShell } from './workspace-shell.js'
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

// 模板自带的侧边栏换成工作台菜单，其它插件装卸后随之增减；顶栏和窄屏开关沿用页面自己的。
const html = (menu: string, page: string) => page
  .replace(/<aside class="admin-sidebar">[\s\S]*?<\/aside>/, menu)
  .replaceAll('"/twin/vegetation-config/three.module.min.js"', '"/twin/vegetation-config/assets/three.module.min.js"')
  .replaceAll('"/twin/vegetation-config/three.core.min.js"', '"/twin/vegetation-config/assets/three.core.min.js"')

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
  const shell = ensureWorkspaceShell(ctx)
  ctx.effect(() => shell.register({
    scope: 'vegetation', home: root,
    entries: [
      { path: root, title: '植被配置', group: 'scene-ops', order: 50 },
      { path: root + '?source=mesh', title: '网格绑定', group: 'asset-mgmt', order: 50 },
    ],
  }))
  ctx.effect(() => registerProtectedResource(ctx, root, request =>
    response(request, 'text/html; charset=utf-8', async () => html(shell.renderMenu(root), await readFile(pageSource, 'utf8')))))
  ctx.effect(() => registerProtectedResource(ctx, root + '/', async request => request.method === 'GET' || request.method === 'HEAD'
    ? new Response(null, { status: 302, headers: { location: root, 'cache-control': 'no-store' } })
    : new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })))
  for (const [path, file, type] of routes) {
    ctx.effect(() => registerProtectedResource(ctx, root + '/' + path, request =>
      response(request, type, () => readFile(file, 'utf8'))))
  }
}
