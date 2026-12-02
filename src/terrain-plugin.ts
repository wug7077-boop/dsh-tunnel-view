import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { HttpDomainError } from './domain-error.js'
import { formalContainerDirectoryService, type FormalContainer } from './formal-scene-contract.js'
import { loadFormalCatalog } from './formal-scene-directory.js'
import { architectureOf } from './plugin-detail-diagram-specs.js'
import type { PluginDiagnosticEvent } from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import {
  terrainApiPath, terrainConfigPanelModuleUrl, terrainExtensionModuleUrl, terrainService,
  type SceneTerrainService, type TerrainReferenceGuard,
} from './terrain-contract.js'
import { terrainTopology } from './terrain-detail-diagrams.js'
import { openTerrainStore } from './terrain-store.js'
import type { TerrainStorageConfig } from './terrain-storage.js'
import { allowOrigin, readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export const name = 'dsh-tunnel-terrain'
export const inject = ['webServer']
export interface Config extends TerrainStorageConfig {
  catalogFile?: string
}

const capacity = 200
function terrainTelemetry() {
  const entries: PluginDiagnosticEvent[] = []
  let next = 0
  function append(event: Omit<PluginDiagnosticEvent, 'timestamp'>) {
    const entry = { ...event, timestamp: new Date().toISOString() }
    entries[next] = entry
    next = (next + 1) % capacity
    return entry
  }
  return {
    append,
    read: () => entries.slice(next).concat(entries.slice(0, next)),
    clear() { entries.length = 0; next = 0 },
  }
}

function telemetryInput({ level, message, event, containerId, slotId }: Record<string, unknown>): Omit<PluginDiagnosticEvent, 'timestamp'> {
  if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') throw new HttpDomainError(400, '诊断级别无效。')
  if (typeof message !== 'string' || !message.trim() || message.length > 1024) throw new HttpDomainError(400, '诊断消息须为 1 至 1024 字的文本。')
  function tag(value: unknown) {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !value.trim() || value.length > 180) throw new HttpDomainError(400, '诊断事件标识无效。')
    return value.trim()
  }
  return { level, message: message.trim(), event: tag(event), containerId: tag(containerId), slotId: tag(slotId) }
}

function positiveId(value: unknown) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new HttpDomainError(400, '地形标识无效。')
  return id
}

type Endpoint = (req: IncomingMessage, param: string, url: URL, res: ServerResponse) => unknown
type Route = [path: RegExp, methods: Record<string, Endpoint>]

export async function apply(ctx: Context, config: Config = {}) {
  const checkDuplicate = () => {
    if (ctx.get(terrainService, false)) throw new Error('地形插件已在当前作用域装配，请勿重复挂载。')
  }
  checkDuplicate()
  const resources = await Promise.all([terrainConfigPanelModuleUrl, terrainExtensionModuleUrl, '/twin/terrain/assets/config-panel.css'].map(async path => {
    const filename = path.split('/').at(-1)!
    const body = await readFile(new URL('./web/terrain/' + filename, import.meta.url), 'utf8')
    const type = filename.endsWith('.css') ? 'text/css' : 'application/javascript'
    return { path, body, type }
  }))
  const store = await openTerrainStore(config)
  const stopping = new AbortController()
  const requests = new Map<IncomingMessage, Promise<void>>()
  try {
    ctx.effect(() => async () => {
      stopping.abort()
      // Wake stalled request-body iterators before waiting for their upload compensation and temporary-file cleanup.
      for (const req of requests.keys()) req.destroy()
      await Promise.allSettled(requests.values())
      await store.close()
    })
  } catch (error) {
    // The fiber may already have been disposed while the database connection was opening.
    await store.close()
    throw error
  }
  checkDuplicate()

  let fallback: Pick<FormalContainer, 'id' | 'name'>[] | undefined
  async function containers() {
    const online = ctx.get(formalContainerDirectoryService)
    if (online) return online.containers.map(({ id, name }) => ({ id, name }))
    return fallback ??= (await loadFormalCatalog(config.catalogFile)).containers.map(({ id, name }) => ({ id, name: name.replace('|', '与') }))
  }
  const guards = new Map<string, TerrainReferenceGuard>()
  const service: SceneTerrainService = {
    resolveForContainer: id => store.resolveForContainer(id),
    listPublishedModels: () => store.listPublishedModels(),
    registerReferenceGuard(guard) {
      if (guards.has(guard.id)) throw new Error('地形引用守卫已登记：' + guard.id)
      guards.set(guard.id, guard)
      return () => { if (guards.get(guard.id) === guard) guards.delete(guard.id) }
    },
  }
  ctx.provide(terrainService, service)
  for (const { path, body, type } of resources) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(body, {
      headers: { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' },
    })))
  }
  const telemetry = terrainTelemetry()
  const routes: Route[] = [
    [/^$/, { GET: async () => ({ ...await store.snapshot(), containers: await containers() }) }],
    [/^\/models$/, { POST: async req => store.createModel((await readInput(req)).name) }],
    [/^\/models\/([^/]+)$/, { DELETE: async (req, param) => {
      const id = positiveId(param)
      const { expectRevision } = await readInput(req)
      const reasons = await Promise.all([...guards.values()].map(guard => guard.hasReferences(id)))
      const blocked = reasons.filter(reason => reason !== null)
      if (blocked.length) throw new HttpDomainError(409, blocked.join('；'))
      await store.deleteModel(id, expectRevision)
      telemetry.append({ level: 'info', event: 'delete', message: '已删除地形模型 ' + id })
      return { id }
    } }],
    [/^\/models\/([^/]+)\/versions$/, { POST: async (req, param) => store.reserve(positiveId(param), await readInput(req)) }],
    [/^\/models\/([^/]+)\/current-version$/, { PUT: async (req, param) => {
      const { versionId, expectRevision } = await readInput(req)
      const row = await store.switchVersion(positiveId(param), positiveId(versionId), expectRevision)
      telemetry.append({ level: 'info', event: 'version.switch', message: `地形 ${row.id} 已切换至版本 ${row.currentVersionId}` })
      return row
    } }],
    [/^\/assets\/([^/]+)$/, {
      PUT: async (req, param, url) => {
        // Allow size/GLB failures to return an HTTP envelope while the incoming request is still open.
        const data = await store.upload(positiveId(param), url.searchParams.get('upload'), req.iterator({ destroyOnReturn: false }), stopping.signal)
        telemetry.append({ level: 'info', event: 'upload', message: '已发布地形版本 ' + data.versionId })
        return data
      },
      GET: async (_req, param, _url, res) => {
        const file = await store.download(positiveId(param))
        res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': file.size, etag: '"' + file.sha256 + '"' })
        await pipeline(file.stream, res, { signal: stopping.signal })
      },
    }],
    [/^\/containers\/([^/]+)$/, { PUT: async (req, param) => {
      let id: string
      try { id = decodeURIComponent(param) } catch { throw new HttpDomainError(400, '容器标识无效。') }
      if (!(await containers()).some(row => row.id === id)) throw new HttpDomainError(404, '找不到正式场景容器。')
      return store.bind(id, await readInput(req))
    } }],
    [/^\/telemetry$/, {
      GET: () => telemetry.read(),
      POST: async req => telemetry.append(telemetryInput(await readInput(req))),
      DELETE: () => { telemetry.clear(); return [] },
    }],
  ]
  async function handle(req: IncomingMessage, res: ServerResponse) {
    function json(status: number, data: unknown, message: string) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: status === 200 ? 0 : status, data, message }))
    }
    res.setHeader('cache-control', 'no-store')
    try {
      const method = req.method ?? 'GET'
      if (method !== 'GET') allowOrigin(req)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.replace(/\/$/, '')
      if (path === terrainApiPath || path.startsWith(terrainApiPath + '/')) {
        for (const [pattern, methods] of routes) {
          const match = pattern.exec(path.slice(terrainApiPath.length))
          if (!match) continue
          if (!Object.hasOwn(methods, method)) {
            res.setHeader('allow', Object.keys(methods).join(', '))
            throw new HttpDomainError(405, '地形接口不支持该方法。')
          }
          const data = await methods[method](req, match[1], url, res)
          if (!res.headersSent) json(200, data, 'ok')
          return
        }
      }
      throw new HttpDomainError(404, '找不到该地形接口。')
    } catch (error) {
      req.resume()
      if (res.headersSent || res.destroyed) return void res.destroy()
      if (error instanceof HttpDomainError) json(error.status, null, error.message)
      else json(500, null, '无法完成地形操作。')
    }
  }
  ctx.effect(() => registerProtectedHandler(ctx, terrainApiPath, (req, res) => {
    const task = handle(req, res)
    requests.set(req, task)
    return task.finally(() => requests.delete(req))
  }, 'prefix'))

  const details = ensurePluginDetailRegistry(ctx)
  ctx.effect(() => details.register({
    pluginId: 'terrain',
    topology: () => terrainTopology(store.mode, Boolean(ctx.get(formalContainerDirectoryService))),
    architecture: () => architectureOf('terrain'),
    profileConfigSpecs: () => ({
      description: '设置独立仓储、上传上限和备用容器目录。',
      fields: [
        { key: 'storageConfigFile', description: '含数据库和对象库连接配置的文件路径。' },
        { key: 'stateFile', description: '本地回退使用的 SQLite 文件。' },
        { key: 'catalogFile', description: '正式容器目录服务离线时使用的目录。' },
        { key: 'maxUploadBytes', description: '单个 GLB 的最大字节数，默认 1 GiB。' },
      ],
    }),
    runtimeConfig: () => ({ panelModuleUrl: terrainConfigPanelModuleUrl }),
    diagnostics: () => ({ summary: `仓储：${store.mode}。保留最近 ${capacity} 条地形事件。`, events: telemetry.read() }),
    clearDiagnostics: telemetry.clear,
  }))
}
