import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { registerProtectedResource } from './web-resource.js'

const pagePath = '/twin/line-query'
const assets = [
  [pagePath, 'line-query.html', 'text/html; charset=utf-8'],
  [`${pagePath}/line-query.js`, 'line-query.js', 'application/javascript; charset=utf-8'],
  [`${pagePath}/line-query.css`, 'line-query.css', 'text/css; charset=utf-8'],
  [`${pagePath}/vendor/porcelain/main.css`, 'vendor/porcelain/main.css', 'text/css; charset=utf-8'],
] as const

export function registerLineQueryPage(ctx: Context): void {
  const loaded = assets.map(([path, file, contentType]) => ({
    path, body: readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8'), contentType,
  }))
  for (const path of ['/twin/admin', '/twin/admin/']) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(null, {
      status: 302,
      headers: { location: pagePath, 'cache-control': 'no-store' },
    })))
  }
  for (const { path, body, contentType } of loaded) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(body, {
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    })))
  }
}
