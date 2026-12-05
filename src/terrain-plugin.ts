import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { createGlbDeliveryManager } from './glb-delivery.js'
import { formalContainerDirectoryService, type FormalContainerDirectoryService } from './formal-scene-contract.js'
import { ensureContainerConfigRegistry } from './container-config-registry.js'
import { architectureOf } from './plugin-detail-diagram-specs.js'
import type { PluginDiagnosticEvent } from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import {
  terrainApiPath, terrainConfigPanelModuleUrl, terrainContainerPanelModuleUrl, terrainExtensionModuleUrl, terrainService,
  type SceneTerrainService, type TerrainReferenceGuard,
} from './terrain-contract.js'
import { terrainTopology } from './terrain-detail-diagrams.js'
import { openTerrainStore } from './terrain-store.js'
import type { TerrainStorageConfig } from './terrain-storage.js'
import { allowOrigin, readInput, registerProtectedHandler, registerProtectedResource, sendPrivateFile } from './web-resource.js'

export const name = 'dsh-tunnel-terrain'
export const inject = ['webServer']
export type Config = TerrainStorageConfig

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

function containerId(param: string) {
  try { return decodeURIComponent(param) } catch { throw new HttpDomainError(400, '容器标识无效。') }
}

function keyedFence<K>() {
  const tails = new Map<K, Promise<void>>()
  return async function run<T>(key: K, operation: () => Promise<T>) {
    const current = (tails.get(key) ?? Promise.resolve()).then(operation)
    const settled = current.then(() => {}, () => {})
    tails.set(key, settled)
    try { return await current }
    finally { if (tails.get(key) === settled) tails.delete(key) }
  }
}

type Endpoint = (req: IncomingMessage, param: string, url: URL, res: ServerResponse) => unknown
type Route = [path: RegExp, methods: Record<string, Endpoint>]

export function registerTerrainContributor(ctx: Context, service: Pick<SceneTerrainService, 'resolveForContainer'>) {
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'terrain', reloadMode: 'rebuild-slot', broadcastChannel: 'tunnel-terrain',
    async resolveForLayout(ids) {
      const resolved = await Promise.all(ids.map(id => service.resolveForContainer(id)))
      const rows = resolved.filter(row => row !== null)
      const containers = Object.fromEntries(rows.map(row => [row.containerId, {
        revision: row.revision, versionId: row.asset.terrainVersionId, assetKey: row.asset.assetKey, bend: row.bend,
      }]))
      return { layoutState: { online: true, containers }, byContainer: Object.fromEntries(rows.map(row => {
        const { terrainModelId, terrainVersionId, url, bytes, ...geometry } = row.asset
        const { bend, extensionModuleUrl } = row
        return [row.containerId, { data: { bend, extensionModuleUrl }, extensionModuleUrl,
          assets: { [geometry.assetKey]: { url, bytes } },
          geometries: [{ ...geometry, assetSource: 'terrain', modelId: terrainModelId, versionId: terrainVersionId }] }]
      })) }
    },
  }))
}

export async function apply(ctx: Context, config: Config = {}) {
  const checkDuplicate = () => {
    if (ctx.get(terrainService, false)) throw new Error('地形插件已在当前作用域装配，请勿重复挂载。')
  }
  checkDuplicate()
  const resources = await Promise.all([terrainConfigPanelModuleUrl, terrainContainerPanelModuleUrl, terrainExtensionModuleUrl, '/twin/terrain/assets/config-panel.css'].map(async path => {
    const filename = path.split('/').at(-1)!
    const body = await readFile(new URL('./web/terrain/' + filename, import.meta.url), 'utf8')
    const type = filename.endsWith('.css') ? 'text/css' : 'application/javascript'
    return { path, body, type }
  }))
  const store = await openTerrainStore({ ...config, root: ctx.root })
  const telemetry = terrainTelemetry()
  const delivery = createGlbDeliveryManager({
    ephemeral: config.stateFile === ':memory:',
    cacheDir: config.stateFile && config.stateFile !== ':memory:' ? join(dirname(config.stateFile), 'glb-variants') : undefined,
    onEvent: event => telemetry.append(event),
  })
  const stopping = new AbortController()
  const requests = new Map<IncomingMessage, Promise<void>>()
  const referenceWrites = new Set<Promise<unknown>>()
  try {
    ctx.effect(() => async () => {
      stopping.abort()
      // Wake stalled request-body iterators before waiting for their upload compensation and temporary-file cleanup.
      for (const req of requests.keys()) req.destroy()
      await Promise.allSettled([...requests.values(), ...referenceWrites])
      await delivery.close()
      await store.close()
    })
  } catch (error) {
    // The fiber may already have been disposed while the database connection was opening.
    await delivery.close()
    await store.close()
    throw error
  }
  checkDuplicate()

  function directory() {
    const online = ctx.get(formalContainerDirectoryService, false)
    if (!online) throw new HttpDomainError(503, '正式容器目录离线。')
    return online
  }
  function checkDirectory(captured: FormalContainerDirectoryService | undefined) {
    if (ctx.get(formalContainerDirectoryService, false) !== captured) {
      throw new HttpDomainError(409, '正式容器目录已变更，请刷新后重试。')
    }
  }
  async function snapshot(online = ctx.get(formalContainerDirectoryService, false)) {
    const state = await store.snapshot()
    const containers = online ? (await online.listContainers()).map(({ id, name }) => ({ id, name })) : []
    checkDirectory(online)
    const ids = new Set(containers.map(row => row.id))
    const orphans = online ? state.bindings.filter(row => !ids.has(row.containerId)) : []
    return { ...state, containers, directoryOnline: Boolean(online), orphans }
  }
  const containerFence = keyedFence<string>()
  async function saveBinding(req: IncomingMessage, param: string) {
    const id = containerId(param)
    const input = await readInput(req)
    const live = directory()
    const observed = await store.bindingRevision(id)
    const exists = await live.hasContainer(id)
    checkDirectory(live)
    if (!exists) throw new HttpDomainError(404, '找不到正式场景容器。')
    return containerFence(id, async () => {
      const present = await live.hasContainer(id)
      checkDirectory(live)
      if (!present) throw new HttpDomainError(409, '容器已删除，请刷新后重试。')
      return store.bind(id, input, observed, () => checkDirectory(live))
    })
  }
  const registry = ensureContainerConfigRegistry(ctx)
  ctx.effect(() => registry.register({
    id: 'terrain', title: '地形', order: 20, panelModuleUrl: terrainContainerPanelModuleUrl,
    async describeContainerBinding(id) {
      const binding = await store.readBinding(id)
      return binding ? binding.name + (binding.enabled ? '' : '（已停用）') : null
    },
    cleanupContainerBinding(id) {
      const online = ctx.get(formalContainerDirectoryService, false)
      return store.cleanupBinding(id, () => checkDirectory(online))
    },
  }))
  const guards = new Map<string, TerrainReferenceGuard>()
  // 带版本号时按版本核对，只有模型级能力的守卫沿用其模型级结论。
  async function checkReferences(id: number, versionId?: number) {
    const reasons = await Promise.all([...guards.values()].map(guard => {
      if (versionId === undefined || !guard.hasVersionReferences) return guard.hasReferences(id)
      return guard.hasVersionReferences(id, versionId)
    }))
    const blocked = reasons.filter(reason => reason !== null)
    if (blocked.length) throw new HttpDomainError(409, blocked.join('；'))
  }
  const service: SceneTerrainService = {
    resolveForContainer: id => store.resolveForContainer(id),
    listPublishedModels: () => store.listPublishedModels(),
    async withModelReferenceFence(id, operation) {
      if (stopping.signal.aborted) throw new HttpDomainError(503, '地形插件正在停用。')
      const writing = store.withModelReferenceFence(id, operation)
      referenceWrites.add(writing)
      try { return await writing }
      finally { referenceWrites.delete(writing) }
    },
    registerReferenceGuard(guard) {
      if (guards.has(guard.id)) throw new Error('地形引用守卫已登记：' + guard.id)
      guards.set(guard.id, guard)
      return () => { if (guards.get(guard.id) === guard) guards.delete(guard.id) }
    },
  }
  ctx.provide(terrainService, service)
  registerTerrainContributor(ctx, service)
  for (const { path, body, type } of resources) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(body, {
      headers: { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' },
    })))
  }
  const routes: Route[] = [
    [/^$/, { GET: () => snapshot() }],
    [/^\/models$/, { POST: async req => store.createModel((await readInput(req)).name) }],
    [/^\/models\/([^/]+)$/, { DELETE: async (req, param) => {
      const id = positiveId(param)
      const { expectRevision } = await readInput(req)
      await store.deleteModel(id, expectRevision, () => checkReferences(id))
      telemetry.append({ level: 'info', event: 'delete', message: '已删除地形模型 ' + id })
      return { id }
    } }],
    [/^\/models\/([^/]+)\/versions$/, { POST: async (req, param) => store.reserve(positiveId(param), await readInput(req)) }],
    [/^\/models\/([^/]+)\/versions\/[^/]+$/, { DELETE: async (req, param, url) => {
      // 分发器只传首个分组；版本号取自路径末段，其形态已由上面的正则限定。
      const id = positiveId(param), versionId = positiveId(url.pathname.split('/').pop())
      const { expectRevision } = await readInput(req)
      const { objectKey, objectRemoved } = await store.deleteVersion(id, versionId, expectRevision, () => checkReferences(id, versionId))
      telemetry.append({ level: objectRemoved ? 'info' : 'warn', event: 'version.delete',
        message: objectRemoved ? `已删除地形 ${id} 的版本 ${versionId}` : `地形 ${id} 的版本 ${versionId} 已删除，存储对象 ${objectKey} 清理失败` })
      return { id, versionId }
    } }],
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
        void delivery.warm({
          sha256: data.sha256,
          size: data.fileSize,
          openOriginal: async () => (await store.download(data.versionId)).stream,
        })
        return data
      },
      GET: async (req, param, url, res) => {
        const info = await store.assetInfo(positiveId(param))
        const variantParam = url.searchParams.get('variant')
        const requestedVariant = variantParam === 'preview' ? 'preview' : variantParam === 'optimized' ? 'optimized' : 'original'
        const resolved = await delivery.resolveForDelivery({
          sha256: info.sha256,
          size: info.size,
          openOriginal: info.open,
          requestedVariant,
        })
        await sendPrivateFile(req, res, resolved.stream, {
          type: 'model/gltf-binary',
          size: resolved.size,
          sha256: resolved.sha256,
          headers: resolved.headers,
        }, stopping.signal)
      },
      HEAD: async (req, param, url, res) => {
        const info = await store.assetInfo(positiveId(param))
        const variantParam = url.searchParams.get('variant')
        const requestedVariant = variantParam === 'preview' ? 'preview' : variantParam === 'optimized' ? 'optimized' : 'original'
        const resolved = await delivery.resolveForDelivery({
          sha256: info.sha256,
          size: info.size,
          openOriginal: info.open,
          requestedVariant,
          metadataOnly: true,
        })
        await sendPrivateFile(req, res, null, {
          type: 'model/gltf-binary',
          size: resolved.size,
          sha256: resolved.sha256,
          headers: resolved.headers,
        }, stopping.signal)
      },
    }],
    [/^\/instances$/, { POST: async req => store.createInstance(await readInput(req)) }],
    [/^\/instances\/([^/]+)\/copy$/, { POST: async (req, id) => store.createInstance(await readInput(req), id) }],
    [/^\/instances\/([^/]+)$/, {
      PUT: async (req, id) => store.updateInstance(id, await readInput(req)),
      DELETE: async (req, id) => store.deleteInstance(id, (await readInput(req)).expectRevision),
    }],
    [/^\/containers\/([^/]+)$/, {
      GET: (_req, param) => store.readBinding(containerId(param)),
      PUT: saveBinding,
      DELETE: async (req, param) => {
        const { expectRevision } = await readInput(req)
        const id = containerId(param)
        await containerFence(id, () => store.unbind(id, positiveId(expectRevision)))
        return {}
      },
    }],
    [/^\/orphans\/cleanup$/, { POST: async req => {
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) > 0) await readInput(req)
      const online = directory()
      const { orphans } = await snapshot(online)
      const removed: string[] = []
      for (const row of orphans) {
        await containerFence(row.containerId, async () => {
          const exists = await online.hasContainer(row.containerId)
          checkDirectory(online)
          if (exists) return
          await store.unbind(row.containerId, row.revision, () => checkDirectory(online))
          removed.push(row.containerId)
        })
      }
      return { removed }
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
      if (method !== 'GET' && method !== 'HEAD') allowOrigin(req)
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
      description: '设置独立仓储和上传上限。',
      fields: [
        { key: 'storageConfigFile', description: '含数据库和对象库连接配置的文件路径。' },
        { key: 'stateFile', description: '本地回退使用的 SQLite 文件。' },
        { key: 'maxUploadBytes', description: '单个 GLB 的最大字节数，默认 1 GiB。' },
      ],
    }),
    runtimeConfig: () => ({ panelModuleUrl: terrainConfigPanelModuleUrl }),
    diagnostics: () => ({ summary: `仓储：${store.mode}。保留最近 ${capacity} 条地形事件。`, events: telemetry.read() }),
    clearDiagnostics: telemetry.clear,
  }))
}
