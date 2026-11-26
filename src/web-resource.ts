import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { record, VerificationError } from './scene-baseline.js'

interface Route {
  kind: 'exact' | 'prefix'
  path: string
  auth: 'required'
}

interface WebServer {
  register(route: Route & ({ resource: (request: Request) => Promise<Response> } | { handler: WebHandler })): () => void
}

export function registerProtectedResource(
  ctx: Context,
  path: string,
  resource: (request: Request) => Promise<Response>,
  kind: Route['kind'] = 'exact',
): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({ kind, path, auth: 'required', resource })
}

type WebHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

export function registerProtectedHandler(
  ctx: Context,
  path: string,
  handler: WebHandler,
  kind: Route['kind'] = 'exact',
): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({ kind, path, auth: 'required', handler })
}

export function allowOrigin(request: IncomingMessage) {
  const origin = request.headers.origin
  const site = request.headers['sec-fetch-site']
  if (!origin && site !== 'cross-site' && site !== 'same-site') return
  if (typeof origin === 'string' && URL.canParse(origin) && site !== 'cross-site' && site !== 'same-site') {
    const url = new URL(origin)
    if (['http:', 'https:'].includes(url.protocol) && url.host === request.headers.host) return
  }
  throw new VerificationError(403, '请从当前 DSH 页面提交操作。')
}

export async function readInput(request: IncomingMessage, limit = 8192) {
  allowOrigin(request)
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new VerificationError(415, '请使用 JSON 格式提交请求。')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      request.resume()
      throw new VerificationError(413, '请求内容过长。')
    }
    chunks.push(chunk)
  }
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    throw new VerificationError(400, '请求的 JSON 格式错误。')
  }
}
