import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { registerProtectedHandler, registerProtectedResource } from './web-resource.js'

const root = '/twin/vegetation-config'
const hostBuild = new URL('./web/', import.meta.url)
const routes = [
  ['vegetation-editor.js', new URL('vegetation-editor.js', hostBuild), 'application/javascript; charset=utf-8', false],
  ['preview.js', new URL('vegetation-preview.js', hostBuild), 'application/javascript; charset=utf-8', false],
  ['decoders/basis/basis_transcoder.js', new URL('decoders/basis/basis_transcoder.js', hostBuild), 'application/javascript; charset=utf-8', false],
  ['decoders/basis/basis_transcoder.wasm', new URL('decoders/basis/basis_transcoder.wasm', hostBuild), 'application/wasm', true],
  ['decoders/draco/draco_wasm_wrapper.js', new URL('decoders/draco/draco_wasm_wrapper.js', hostBuild), 'application/javascript; charset=utf-8', false],
  ['decoders/draco/draco_decoder.wasm', new URL('decoders/draco/draco_decoder.wasm', hostBuild), 'application/wasm', true],
] as const

async function response(request: Request, contentType: string, body: () => Promise<string | Uint8Array>) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })
  }
  try {
    const payload = request.method === 'HEAD' ? null : await body()
    return new Response(payload === null || typeof payload === 'string' ? payload : new Uint8Array(payload), {
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  }
}

/** Register the protected vegetation editor page and its allow-listed static assets. */
export function registerVegetationAdminPages(ctx: Context): void {
  for (const path of [root, root + '/']) {
    ctx.effect(() => registerProtectedHandler(ctx, path, async (req, res) => {
      res.setHeader('cache-control', 'no-store')
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }).end()
        return
      }
      const query = new URLSearchParams({ plugin: 'vegetation', tab: 'config' })
      for (const [key, value] of new URL(req.url ?? path, 'http://localhost').searchParams) {
        if (key !== 'plugin' && key !== 'tab') query.append(key, value)
      }
      res.writeHead(302, { location: '/twin/plugins?' + query }).end()
    }))
  }
  for (const [path, file, type, binary] of routes) {
    ctx.effect(() => registerProtectedResource(ctx, root + '/' + path, request =>
      response(request, type, () => binary
        ? readFile(file).then(buf => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        : readFile(file, 'utf8'))))
  }
}
