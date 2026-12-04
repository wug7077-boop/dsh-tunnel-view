import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { registerProtectedHandler, allowOrigin } from './web-resource.js'
import type { PluginDiagnosticEvent, PluginDetailJson } from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
export function storageFor(plugin: string, config: { stateFile?: string; storageConfigFile?: string }, root?: object) {
  return {
    ...config,
    root,
    stateFile:
      config.stateFile ??
      join(process.env.DSH_HOME ?? join(homedir(), '.local/state/dsh-tunnel-view'), 'data', plugin + '.sqlite'),
  }
}
export function diagnostics(ctx: Context, pluginId: string, values: () => PluginDetailJson | Promise<PluginDetailJson>, panelModuleUrl?: string) {
  const events: PluginDiagnosticEvent[] = []
  ctx.effect(() =>
    ensurePluginDetailRegistry(ctx).register({
      pluginId,
      runtimeConfig: async () => ({ values: await values(), panelModuleUrl }),
      diagnostics: () => ({ events: [...events] }),
      clearDiagnostics: () => {
        events.length = 0
      },
    }),
  )
  return (message: string, level: PluginDiagnosticEvent['level'] = 'info') => {
    events.push({ message, level, timestamp: new Date().toISOString() })
    if (events.length > 200) events.shift()
  }
}
export const streaming = Symbol('streaming')
type Route = (
  method: string,
  path: string,
  params: URLSearchParams,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<unknown>
export function deviceRoutes(ctx: Context, base: string, route: Route) {
  ctx.effect(() =>
    registerProtectedHandler(
      ctx,
      base,
      async (req, res) => {
        function json(status: number, data: unknown, message: string) {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ code: status < 300 ? 0 : status, data, message }))
        }
        try {
          allowOrigin(req)
          const url = new URL(req.url ?? '/', 'http://localhost')
          const path = url.pathname.slice(base.length)
          const data = await route(req.method ?? 'GET', path, url.searchParams, req, res)
          if (data !== streaming) json(req.method === 'POST' && path === '/commands' ? 202 : 200, data, 'ok')
        } catch (err) {
          if (res.headersSent || res.destroyed) return void res.end()
          json(
            err instanceof HttpDomainError ? err.status : 500,
            null,
            err instanceof HttpDomainError ? err.message : '请求失败。',
          )
        }
      },
      'prefix',
    ),
  )
}
