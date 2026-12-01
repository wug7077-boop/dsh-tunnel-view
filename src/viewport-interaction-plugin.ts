import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { engineeringObjectsService } from './engineering-objects-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { environmentContainers, loadFormalCatalog } from './formal-scene-directory.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import {
  viewportInteractionConfigModuleUrl, viewportInteractionModuleUrl, viewportInteractionPath, viewportInteractionService,
  viewportTelemetryLevels,
  type ViewportInteractionCandidates, type ViewportInteractionConfig, type ViewportInteractionService,
  type ViewportInteractionSnapshot, type ViewportTelemetryEntry, type ViewportTelemetryLevel,
} from './viewport-interaction-contract.js'
import { viewportInteractionArchitecture, viewportInteractionTopology } from './viewport-interaction-detail-diagrams.js'
import {
  defaultViewportInteractionConfig, parseViewportContainerId, parseViewportInteractionRevision, parseViewportPickRule,
  resolveViewportInteractionConfig, viewportPickRuleKey,
} from './viewport-interaction-rules.js'
import { openViewportInteractionStore } from './viewport-interaction-store.js'
import { allowOrigin, readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export const name = 'dsh-tunnel-viewport-interaction'
export const inject = ['webServer']

const telemetryCapacity = 200
const configStylesheetUrl = '/twin/viewport-interaction/assets/config-panel.css'

export interface Config {
  /** Defaults to the data directory under DSH_HOME. Tests may use :memory:. */
  stateFile?: string
  /** Formal container directory used when the directory service is unavailable. */
  catalogFile?: string
}

async function readCandidates(ctx: Context): Promise<ViewportInteractionCandidates> {
  const [directory, objects] = await Promise.all([
    ctx.get(sceneAssetsService)?.listModelDirectory?.(), ctx.get(engineeringObjectsService)?.listObjects(),
  ])
  const models = new Map((directory?.models ?? []).map(({ id, name }) => [id, { id, name }]))
  const metaModels = new Map<number, ViewportInteractionCandidates['metaModels'][number]>()
  const decorative = new Set<number>()
  for (const { id, name, isDecorative } of directory?.metaModels ?? []) {
    if (isDecorative) decorative.add(id)
    else metaModels.set(id, { id, name })
  }
  const placements: ViewportInteractionCandidates['placements'] = []
  for (const { object } of objects ?? []) {
    if (!('modelId' in object) || object.isDecorative === true) continue
    const { ref: { id }, name, modelId, businessType } = object
    const metaModelId = businessType.kind === 'meta-model' ? businessType.metaModelId : undefined
    if (metaModelId !== undefined && decorative.has(metaModelId)) continue
    if (businessType.kind === 'meta-model' && !metaModels.has(businessType.metaModelId)) {
      const id = businessType.metaModelId
      metaModels.set(id, { id, name: businessType.name ?? String(id) })
    }
    if (!models.has(modelId)) models.set(modelId, { id: modelId, name: String(modelId) })
    placements.push({ id, name, modelId, metaModelId })
  }
  return {
    assetsAvailable: Boolean(directory || objects),
    metaModels: [...metaModels.values()], models: [...models.values()], placements,
  }
}

function isTelemetryLevel(value: unknown): value is ViewportTelemetryLevel {
  return viewportTelemetryLevels.some(level => level === value)
}

function telemetryEntry({ level, message, event, containerId, slotId }: Record<string, unknown>): ViewportTelemetryEntry {
  if (!isTelemetryLevel(level) || typeof message !== 'string' || !message.trim()) {
    throw new HttpDomainError(400, '调试事件须包含有效的 level 和 message。')
  }
  if (event !== undefined && (typeof event !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(event))) {
    throw new HttpDomainError(400, '调试事件的 event 无效。')
  }
  for (const [field, value] of Object.entries({ containerId, slotId })) {
    if (value !== undefined && (typeof value !== 'string' || !value || value.trim() !== value || value.length > 180)) {
      throw new HttpDomainError(400, `调试事件的 ${field} 无效。`)
    }
  }
  return {
    level, message: Array.from(message.trim()).slice(0, 1024).join(''), event,
    containerId: typeof containerId === 'string' ? containerId : undefined,
    slotId: typeof slotId === 'string' ? slotId : undefined,
    timestamp: new Date().toISOString(),
  }
}

function createTelemetryBuffer() {
  const entries: ViewportTelemetryEntry[] = []
  let next = 0
  return {
    append(entry: ViewportTelemetryEntry) {
      entries[next] = entry
      next = (next + 1) % telemetryCapacity
      return entry
    },
    read(level: string | null) {
      if (level !== null && !isTelemetryLevel(level)) throw new HttpDomainError(400, '调试级别无效。')
      const ordered = entries.slice(next).concat(entries.slice(0, next))
      return level === null ? ordered : ordered.filter(entry => entry.level === level)
    },
    clear() {
      entries.length = 0
      next = 0
    },
  }
}

type Handler = (req: IncomingMessage, url: URL) => unknown

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const checkDuplicate = () => {
    if (ctx.get(viewportInteractionService, false)) throw new Error('视口交互插件已在当前作用域装配，请勿重复挂载。')
  }
  checkDuplicate()
  const [catalog, ...resources] = await Promise.all([
    loadFormalCatalog(config?.catalogFile),
    ...[viewportInteractionModuleUrl, viewportInteractionConfigModuleUrl, configStylesheetUrl].map(async path => {
      const filename = path.split('/').at(-1)!
      const body = await readFile(new URL('./web/' + filename, import.meta.url), 'utf8')
      const type = filename.endsWith('.css') ? 'text/css' : 'application/javascript'
      return { path, body, type }
    }),
  ] as const)
  const fallback = environmentContainers(catalog)
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const stateFile = config?.stateFile ?? join(home, 'data', 'viewport-interaction.sqlite')
  if (stateFile !== ':memory:') {
    if (!isAbsolute(stateFile)) throw new Error('viewport-interaction.stateFile 需要绝对路径。')
    await mkdir(dirname(stateFile), { recursive: true })
  }
  // Another fiber may have finished loading its directory while we awaited I/O.
  checkDuplicate()

  const store = openViewportInteractionStore(stateFile)
  ctx.effect(() => () => store.close())
  for (const { path, body, type } of resources) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(body, {
      headers: { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' },
    })))
  }
  const telemetry = createTelemetryBuffer()
  const snapshot = (stored: ReturnType<typeof store.read>, containerId?: string): ViewportInteractionSnapshot => ({
    revision: stored.revision, config: resolveViewportInteractionConfig(stored.config, containerId),
    extensionModuleUrl: viewportInteractionModuleUrl,
  })
  const withContainers = (stored: ReturnType<typeof store.read>) => ({
    ...snapshot(stored), containers: (ctx.get(formalContainerDirectoryService)?.containers ?? fallback).map(({ id, name }) => ({ id, name })),
  })
  const service: ViewportInteractionService = { read: async containerId => snapshot(store.read(), containerId) }
  ctx.provide(viewportInteractionService, service)

  const update = (change: (input: Record<string, unknown>, current: ViewportInteractionConfig) => unknown): Handler => async req => {
    const input = await readInput(req, 64 * 1024)
    const expectRevision = parseViewportInteractionRevision(input.expectRevision)
    return withContainers(store.update(expectRevision, current => change(input, current)))
  }
  const routes = new Map<string, Record<string, Handler>>([
    ['', { GET: () => withContainers(store.read()), PUT: update(({ config }) => config) }],
    ['/candidates', { GET: () => readCandidates(ctx) }],
    ['/containers', { PUT: update(({ containerId, override }, current) => {
      const id = parseViewportContainerId(containerId)
      const containerOverrides = { ...current.containerOverrides, [id]: override }
      if (override === null) delete containerOverrides[id]
      return { ...current, containerOverrides }
    }) }],
    ['/rules', {
      POST: update(({ rule }, current) => ({ ...current, rules: [...current.rules, parseViewportPickRule(rule)] })),
      DELETE: update(({ rule }, current) => {
        const key = viewportPickRuleKey(parseViewportPickRule(rule))
        const rules = current.rules.filter(item => viewportPickRuleKey(item) !== key)
        if (rules.length === current.rules.length) throw new HttpDomainError(404, '找不到该拾取策略规则。')
        return { ...current, rules }
      }),
    }],
    ['/reset', { POST: update(defaultViewportInteractionConfig) }],
    ['/telemetry', {
      GET: (_req, url) => telemetry.read(url.searchParams.get('level')),
      POST: async req => telemetry.append(telemetryEntry(await readInput(req))),
      DELETE: () => {
        telemetry.clear()
        return []
      },
    }],
  ])

  ctx.effect(() => registerProtectedHandler(ctx, viewportInteractionPath, async (req, res) => {
    const json = (status: number, data: unknown, message: string) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: status === 200 ? 0 : status, data, message }))
    }
    try {
      allowOrigin(req)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.replace(/\/$/, '')
      const methods = (path === viewportInteractionPath || path.startsWith(viewportInteractionPath + '/'))
        && routes.get(path.slice(viewportInteractionPath.length))
      if (!methods) throw new HttpDomainError(404, '找不到该视口交互接口。')
      const method = req.method ?? 'GET'
      if (!Object.hasOwn(methods, method)) {
        res.setHeader('allow', Object.keys(methods).join(', '))
        throw new HttpDomainError(405, '视口交互接口不支持该操作。')
      }
      json(200, await methods[method](req, url), 'ok')
    } catch (error) {
      if (error instanceof HttpDomainError) return json(error.status, null, error.message)
      if (res.headersSent) return void res.end()
      json(500, null, '无法完成视口交互操作。')
    }
  }, 'prefix'))

  const details = ensurePluginDetailRegistry(ctx)
  ctx.effect(() => details.register({
    pluginId: 'viewport-interaction',
    topology: () => viewportInteractionTopology({
      containers: Boolean(ctx.get(formalContainerDirectoryService)),
      objects: Boolean(ctx.get(engineeringObjectsService)),
      assets: Boolean(ctx.get(sceneAssetsService)),
    }),
    architecture: viewportInteractionArchitecture,
    profileConfigSpecs: () => ({
      description: '部署时指定配置存储与正式容器备用目录。',
      fields: [
        { key: 'stateFile', description: '视口交互专用 SQLite 文件。' },
        { key: 'catalogFile', description: '正式容器目录服务不可用时使用的目录文件。' },
      ],
    }),
    runtimeConfig: () => ({ panelModuleUrl: viewportInteractionConfigModuleUrl }),
    diagnostics: () => ({
      summary: `调试事件仅保存在内存，最多保留最近 ${telemetryCapacity} 条。`,
      events: telemetry.read(null),
    }),
    clearDiagnostics: telemetry.clear,
  }))
}
