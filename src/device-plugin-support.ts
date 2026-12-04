import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PointConfigurationError } from './physical-points.js'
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
export function diagnostics(
  ctx: Context,
  pluginId: string,
  values: () => PluginDetailJson | Promise<PluginDetailJson>,
  panelModuleUrl?: string,
) {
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
          const domain = err instanceof HttpDomainError || err instanceof PointConfigurationError
          json(domain ? err.status : 500, null, domain ? err.message : '请求失败。')
        }
      },
      'prefix',
    ),
  )
}

/** Scope each raw stream to its request. Drain normal large frames, disconnect clients that fall behind. */
export function rawStream(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const limit = 1024 * 1024
  const queued: string[] = []
  let bytes = 0
  let timeout: ReturnType<typeof setTimeout> | undefined
  function write(frame: string) {
    if (res.write(frame)) return
    timeout = setTimeout(() => res.destroy(), 10000)
    timeout.unref()
    res.once('drain', drain)
  }
  function drain() {
    clearTimeout(timeout)
    timeout = undefined
    while (!timeout && queued.length && !res.destroyed) {
      const frame = queued.shift()!
      bytes -= Buffer.byteLength(frame)
      write(frame)
    }
  }
  res.once('close', () => {
    clearTimeout(timeout)
    queued.length = 0
    res.off('drain', drain)
  })
  return (type: string, value: unknown) => {
    if (res.destroyed || res.writableEnded) return
    const frame = 'event: ' + type + '\ndata: ' + JSON.stringify(value) + '\n\n'
    const size = Buffer.byteLength(frame)
    if (size + bytes + res.writableLength > limit || queued.length >= 512) {
      res.destroy()
      return
    }
    if (!timeout) write(frame)
    else {
      queued.push(frame)
      bytes += size
    }
  }
}
