import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import type { Context } from '@deepseek-ai/cordis'
import { registerInstanceAssets, registerInstanceManagement } from './plugin-instance-management.js'
import type { IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { engineeringObjectsService } from './engineering-objects-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import {
  viewportInteractionConfigModuleUrl, viewportInteractionModuleUrl, viewportInteractionPath, viewportInteractionService,
  viewportTelemetryLevels,
  type ViewportInteractionCandidates, type ViewportInteractionConfig, type ViewportInteractionOverride,
  type ViewportInteractionSnapshot, type ViewportTelemetryEntry, type ViewportTelemetryLevel,
} from './viewport-interaction-contract.js'
import { viewportInteractionArchitecture, viewportInteractionTopology } from './viewport-interaction-detail-diagrams.js'
import { defaultViewportInteractionConfig, isViewportContainerId } from './viewport-interaction-rules.js'
import { openViewportInteractionStore } from './viewport-interaction-store.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'

export const name = 'dsh-tunnel-viewport-interaction'
export const inject = ['webServer']

const telemetryCapacity = 200


export interface Config {
  /** Defaults to the data directory under DSH_HOME. Tests may use :memory:. */
  stateFile?: string
  storageConfigFile?: string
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

// Earlier boards resolve these three per-container fields from the root config.
function legacyOverrides(base: ViewportInteractionConfig, policies: Record<string, ViewportInteractionConfig | null>) {
  const entries: [string, ViewportInteractionOverride][] = []
  for (const [id, policy] of Object.entries(policies)) {
    if (!policy || !isViewportContainerId(id)) continue
    const override: ViewportInteractionOverride = {}
    if (policy.selectionGranularity !== base.selectionGranularity) override.selectionGranularity = policy.selectionGranularity
    if (policy.focus.enabled !== base.focus.enabled) override.focusEnabled = policy.focus.enabled
    if (policy.focus.maxDistance !== base.focus.maxDistance && policy.focus.maxDistance >= base.focus.minDistance) {
      override.maxDistance = policy.focus.maxDistance
    }
    if (Object.keys(override).length) entries.push([id, override])
  }
  return Object.fromEntries(entries)
}

type Handler = (req: IncomingMessage, url: URL) => unknown

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const checkDuplicate = () => {
    if (ctx.get(viewportInteractionService, false)) throw new Error('视口交互插件已在当前作用域装配，请勿重复挂载。')
  }
  checkDuplicate()
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const stateFile = config?.stateFile ?? join(home, 'data', 'viewport-interaction.sqlite')
  const store = await openViewportInteractionStore({ ...config, stateFile, root: ctx.root })
  ctx.effect(() => () => store.close())
  checkDuplicate()
  const telemetry = createTelemetryBuffer()
  const read = async (containerId?: string): Promise<ViewportInteractionSnapshot> => {
    const { revision, instances, bindings } = await store.snapshot()
    const policies = new Map(instances.map(row => [row.id, row.config]))
    const fallback = policies.get('default') ?? defaultViewportInteractionConfig()
    const containerConfigs = Object.fromEntries(bindings.map(row => [row.containerId, row.enabled ? policies.get(row.instanceId)! : null]))
    const config = containerId && Object.hasOwn(containerConfigs, containerId)
      ? containerConfigs[containerId] : { ...fallback, containerOverrides: legacyOverrides(fallback, containerConfigs) }
    return { revision, config: config ?? defaultViewportInteractionConfig(), containerConfigs, extensionModuleUrl: config ? viewportInteractionModuleUrl : null }
  }
  ctx.provide(viewportInteractionService, { read })
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'viewport-interaction', reloadMode: 'hot-update', broadcastChannel: 'tunnel-viewport-interaction',
    async resolveForLayout(ids) {
      const { revision, config, containerConfigs = {}, extensionModuleUrl } = await read()
      return { layoutState: { revision, config, containerConfigs, moduleUrl: extensionModuleUrl },
        byContainer: Object.fromEntries(ids.map(id => {
          const policy = Object.hasOwn(containerConfigs, id) ? containerConfigs[id] : config
          return [id, { data: policy, extensionModuleUrl: policy ? extensionModuleUrl : null }]
        })) }
    },
  }))
  const manage = registerInstanceManagement(ctx, 'viewport-interaction', '视口交互', 40, store)
  await registerInstanceAssets(ctx, 'viewport-interaction', ['viewport-extension.js', 'config-panel.js', 'config-panel.css', 'container-panel.js'])
  const routes = new Map<string, Record<string, Handler>>([
    ['', { GET: async () => ({ ...await read(), containers: (await ctx.get(formalContainerDirectoryService)?.listContainers() ?? []).map(({ id, name }) => ({ id, name })) }) }],
    ['/candidates', { GET: () => readCandidates(ctx) }],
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
      if (!methods) return json(200, await manage(req, res, path.slice(viewportInteractionPath.length)), 'ok')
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
      description: '实例和容器绑定使用插件独立表。',
      fields: [
        { key: 'stateFile', description: '视口交互专用 SQLite 文件。' },
        { key: 'storageConfigFile', description: 'PostgreSQL 存储配置文件。' },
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
