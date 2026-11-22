import type { Context } from '@deepseek-ai/cordis'

interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required'
    resource: (request: Request) => Promise<Response>
  }): () => void
}

export function registerProtectedResource(
  ctx: Context,
  path: string,
  resource: (request: Request) => Promise<Response>,
): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({ kind: 'exact', path, auth: 'required', resource })
}
