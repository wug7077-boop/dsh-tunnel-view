import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

interface Route {
  kind: 'exact'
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
): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({ kind: 'exact', path, auth: 'required', resource })
}

type WebHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

export function registerProtectedHandler(ctx: Context, path: string, handler: WebHandler): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({ kind: 'exact', path, auth: 'required', handler })
}
