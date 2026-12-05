import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { apiMajor, seedThreeRenderer, type SeedThreeRendererService } from './contract.js'

interface ProtectedWebServer {
  register(route: {
    kind: 'prefix'
    path: string
    auth: 'required'
    resource(request: Request): Promise<Response>
  }): () => void
}

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const versionedPrefix = `/seedthree/${packageJson.version}`
const description = Object.freeze({
  apiMajor,
  version: packageJson.version,
  moduleUrl: `${versionedPrefix}/renderer.js`,
  textureRoot: `${versionedPrefix}/seedthree-assets/`,
})

export function describe() {
  return description
}

export const name = 'dsh-seedthree-renderer'
export const inject = ['webServer']

export function apply(ctx: Context): void {
  const service: SeedThreeRendererService = { describe }
  ctx.provide(seedThreeRenderer, service)
  ctx.effect(() => {
    const server = ctx.get('webServer') as ProtectedWebServer
    return server.register({ kind: 'prefix', path: versionedPrefix, auth: 'required', async resource(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      const pathname = new URL(request.url).pathname
      if (!pathname.startsWith(versionedPrefix + '/')) return new Response(null, { status: 404 })
      const suffix = pathname.slice(versionedPrefix.length + 1)
      const isModule = suffix === 'renderer.js'
      const isTexture = /^seedthree-assets\/(bark|leaves|ground)\/[a-z0-9_]+\.(png|webp)$/.test(suffix)
      if (!isModule && !isTexture) {
        return new Response(null, { status: 404 })
      }
      try {
        const file = fileURLToPath(new URL('./public/' + suffix, import.meta.url))
        const bytes = await readFile(file)
        const contentType = isModule
          ? 'application/javascript; charset=utf-8'
          : suffix.endsWith('.webp') ? 'image/webp' : 'image/png'
        const headers = new Headers({ 'content-type': contentType,
          'cache-control': isModule ? 'private, no-cache' : 'private, max-age=31536000, immutable' })
        if (isModule) {
          const etag = '"' + createHash('sha256').update(bytes).digest('hex') + '"'
          headers.set('etag', etag)
          const condition = request.headers.get('if-none-match')
          const matches = condition === '*' || condition?.split(',').some(raw => {
            const tag = raw.trim()
            return tag === etag || tag === 'W/' + etag
          })
          if (matches) return new Response(null, { status: 304, headers })
        }
        headers.set('content-length', String(bytes.length))
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), { headers })
      } catch {
        // 滚动升级期间兼容已缓存旧模块对 ground/*.png 的直连请求，存在同名 WebP 时 307 重定向。
        if (/^seedthree-assets\/ground\/[a-z0-9_]+\.png$/.test(suffix)) {
          const webpSuffix = suffix.slice(0, -4) + '.webp'
          try {
            await readFile(fileURLToPath(new URL('./public/' + webpSuffix, import.meta.url)))
            return new Response(null, {
              status: 307,
              headers: { location: `${versionedPrefix}/${webpSuffix}`, 'cache-control': 'no-store' },
            })
          } catch {
            // 同名 WebP 也不存在时落回 404
          }
        }
        return new Response(null, { status: 404 })
      }
    } })
  })
}

export default { name, inject, apply }
