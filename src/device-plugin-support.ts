import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PointConfigurationError } from './physical-points.js'
import {
  builtinPhysicalDictionaries, dictionariesService, fixedPhysicalDictionaryKeys, physicalDictionaryCodes,
  physicalDictionariesResource, type PhysicalDictionarySnapshot,
} from './dictionaries-contract.js'
import { HttpDomainError } from './domain-error.js'
import { registerProtectedHandler, registerProtectedResource, allowOrigin } from './web-resource.js'
import type { PluginDiagnosticEvent, PluginDetailJson } from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'

async function physicalDictionaries(ctx: Context, requestSignal: AbortSignal): Promise<PhysicalDictionarySnapshot> {
  const service = ctx.get(dictionariesService, false)
  if (!service) return builtinPhysicalDictionaries
  const timeoutMs = 2500
  const readGroup = new AbortController()
  const signals = [requestSignal, AbortSignal.timeout(timeoutMs), readGroup.signal]
  if (service.signal) signals.push(service.signal)
  const signal = AbortSignal.any(signals)
  if (signal.aborted) return builtinPhysicalDictionaries
  let fallback!: () => void
  const stopped = new Promise<undefined>(resolve => {
    fallback = () => resolve(undefined)
    signal.addEventListener('abort', fallback, { once: true })
  })
  try {
    const reads = Promise.all(physicalDictionaryCodes.map(async code => {
      const fixed = fixedPhysicalDictionaryKeys(code)
      const items = await service.listItems(code, { enabledOnly: true, timeoutMs, signal })
      const options = items
        .filter(item => item.enabled && (!fixed.length || fixed.includes(item.key)))
        .map(({ key, label }) => ({ key, label, fromDictionary: true }))
      const selected = new Set(options.map(item => item.key))
      return [code, [...options, ...builtinPhysicalDictionaries.categories[code].filter(item => !selected.has(item.key))]]
    }))
    const categories = await Promise.race([reads, stopped])
    if (categories && !signal.aborted && ctx.get(dictionariesService, false) === service) {
      return { source: 'dictionaries', categories: Object.fromEntries(categories) as PhysicalDictionarySnapshot['categories'] }
    }
  } catch {
    // The presentation vocabulary is optional, including while storage is unavailable.
  } finally {
    signal.removeEventListener('abort', fallback)
    readGroup.abort()
  }
  return builtinPhysicalDictionaries
}

const physicalDictionaryRoutes = new WeakMap<Context, Promise<void>>()

/** An open workbench can keep reading the vocabulary while its own plugin is stopped or reloaded. */
export function ensurePhysicalDictionaryRoute(ctx: Context): Promise<void> {
  const root = ctx.root
  const existing = physicalDictionaryRoutes.get(root)
  if (existing) return existing
  const path = '/twin/api' + physicalDictionariesResource
  const fiber = root.inject(['webServer'], scope => {
    scope.effect(() => registerProtectedResource(scope, path, async request => {
      const headers = { 'cache-control': 'no-store' }
      if (request.method !== 'GET') {
        return Response.json({ code: 405, data: null, message: '只支持读取点位词表。' },
          { status: 405, headers: { ...headers, allow: 'GET' } })
      }
      return Response.json({ code: 0, data: await physicalDictionaries(scope, request.signal), message: 'ok' }, { headers })
    }))
  })
  const ready = fiber.await().then(() => undefined, async error => {
    physicalDictionaryRoutes.delete(root)
    await fiber.dispose()
    throw error
  })
  physicalDictionaryRoutes.set(root, ready)
  return ready
}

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
