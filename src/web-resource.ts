import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import { asRecord, HttpDomainError } from './domain-error.js'

interface Route {
  kind: 'exact' | 'prefix'
  path: string
  auth: 'required'
}

interface WebServer {
  register(route: Route & ({ resource: (request: Request) => Promise<Response> } | { handler: WebHandler })): () => void
}

// DSH 宿主插件提供；使用本模块的入口都把 webServer 写进了 inject，装配时它必然在线。
declare module '@deepseek-ai/cordis' {
  interface Context {
    webServer: WebServer
  }
}

function host(ctx: Context): WebServer {
  const webServer = ctx.get('webServer')
  if (!webServer) throw new Error('当前作用域没有宿主的 webServer 服务，请把它加入插件的 inject。')
  return webServer
}

export function registerProtectedResource(
  ctx: Context,
  path: string,
  resource: (request: Request) => Promise<Response>,
  kind: Route['kind'] = 'exact',
): () => void {
  return host(ctx).register({ kind, path, auth: 'required', resource })
}

type WebHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

export function registerProtectedHandler(
  ctx: Context,
  path: string,
  handler: WebHandler,
  kind: Route['kind'] = 'exact',
): () => void {
  return host(ctx).register({ kind, path, auth: 'required', handler })
}

/** Numeric version URLs can resolve against a different storage profile on the next visit. */
export async function sendPrivateFile(
  req: IncomingMessage, res: ServerResponse, stream: Readable | null,
  metadata: { type: string; size: number; sha256: string; headers?: Record<string, string> }, signal?: AbortSignal,
) {
  const etag = '"' + metadata.sha256 + '"'
  const headers = { 'cache-control': 'private, no-cache', etag, ...metadata.headers }
  const condition = req.headers['if-none-match']
  const matches = condition?.trim() === '*' || condition?.split(',').some(raw => {
    const tag = raw.trim()
    return tag === etag || tag === 'W/' + etag
  })
  if (matches) {
    stream?.destroy()
    res.writeHead(304, headers).end()
    return
  }
  res.writeHead(200, { ...headers, 'content-type': metadata.type, 'content-length': metadata.size })
  if (req.method === 'HEAD') { stream?.destroy(); res.end(); return }
  if (!stream) { res.end(); return }
  await pipeline(stream, res, { signal })
}

export function allowOrigin(request: IncomingMessage) {
  const origin = request.headers.origin
  const site = request.headers['sec-fetch-site']
  if (!origin && site !== 'cross-site' && site !== 'same-site') return
  if (typeof origin === 'string' && URL.canParse(origin) && site !== 'cross-site' && site !== 'same-site') {
    const url = new URL(origin)
    if (['http:', 'https:'].includes(url.protocol) && url.host === request.headers.host) return
  }
  throw new HttpDomainError(403, '请从当前 DSH 页面提交操作。')
}

export async function readInput(request: IncomingMessage, limit = 8192) {
  allowOrigin(request)
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpDomainError(415, '请使用 JSON 格式提交请求。')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      request.resume()
      throw new HttpDomainError(413, '请求内容过长。')
    }
    chunks.push(chunk)
  }
  try {
    return asRecord(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    throw new HttpDomainError(400, '请求的 JSON 格式错误。')
  }
}
