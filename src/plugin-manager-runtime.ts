import { types } from 'node:util'
import { FiberState, type Context, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import { HttpDomainError } from './domain-error.js'
import type {
  PluginDetailImpact, PluginDetailJson, PluginDetailProvider, PluginDetailStatus, PluginDetailTabs,
} from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { pluginDirectory, type PluginDefinition } from './plugin-manager-catalog.js'
import { vegetationRenderer } from './vegetation-renderer.js'
import type { WorkspaceShellService } from './workspace-shell-contract.js'

// The DSH Loader associates a profile entry with its root fiber. Nested plugins
// can inherit that association, but they do not own the entry's persistence.
interface ProfileEntry {
  options: { name: string; disabled?: unknown }
  fiber?: Fiber
  disabled: boolean
}
type HostFiber = Fiber & { entry?: ProfileEntry; rawConfig?: unknown }
type ServiceImplementation = { fiber?: Fiber; ctx?: Context }
type Action = 'enable' | 'disable'
type Resume = { parent: Context; callback: Plugin.Object; config: unknown; entry?: ProfileEntry }

const byEntry = new Map(pluginDirectory.map(plugin => [plugin.entry, plugin]))
const byRuntime = new Map(pluginDirectory.map(plugin => [plugin.runtimeName, plugin]))

function profileEntry(fiber: HostFiber) {
  const entry = fiber.entry
  return entry?.fiber?.ctx.fiber === fiber ? entry : undefined
}

function belongsTo(fiber: Fiber, owner: Fiber) {
  for (;;) {
    if (fiber === owner) return true
    const parent = fiber.parent.fiber
    if (fiber === parent) return false
    fiber = parent
  }
}

function providerOf(fiber: Fiber, service: string) {
  // Query from the consumer's scope so isolated services with identical names
  // do not count as dependencies. Cordis 4.1 records the provider's context.
  const provider: ServiceImplementation | undefined = fiber.ctx.reflect._getImpl(service)
  return provider?.ctx?.fiber ?? provider?.fiber
}

function disposeForInstance(fiber: Fiber, entry: ProfileEntry | undefined) {
  if (!entry) return fiber.dispose()
  const { options } = entry
  const hasDisabled = Object.hasOwn(options, 'disabled')
  const disabled = options.disabled
  // Cordis notifies the Loader synchronously inside dispose(). The Loader
  // writes self-disposals back to the Profile unless the entry is already
  // marked disabled. Hold that marker only for the notification, never the wait.
  options.disabled = true
  try {
    return fiber.dispose()
  } finally {
    if (hasDisabled) options.disabled = disabled
    else delete options.disabled
  }
}

function registrySnapshot(ctx: Context) {
  const fibers: Fiber[] = []
  const plugins = new Map<string, Fiber[]>()
  for (const runtime of ctx.root.registry.values()) {
    for (const fiber of runtime.fibers) {
      if (fiber.uid === null) continue
      fibers.push(fiber)
      const entry = profileEntry(fiber)
      const definition = byEntry.get(entry?.options.name ?? '') ?? byRuntime.get(runtime.name ?? '')
      if (!definition) continue
      const matches = plugins.get(definition.id) ?? []
      matches.push(fiber)
      plugins.set(definition.id, matches)
    }
  }
  return { fibers, plugins }
}

type RegistrySnapshot = ReturnType<typeof registrySnapshot>

function downstream(target: Fiber, { fibers, plugins }: RegistrySnapshot): PluginDetailImpact[] {
  const unloaded = new Set(fibers.filter(fiber => belongsTo(fiber, target)))
  const affected = new Set(unloaded)
  let previousSize: number
  do {
    previousSize = affected.size
    for (const fiber of fibers) {
      if (fiber.state !== FiberState.ACTIVE || affected.has(fiber)) continue
      if (affected.has(fiber.parent.fiber) || Object.keys(fiber.inject).some(service => {
        const provider = providerOf(fiber, service)
        return provider && affected.has(provider)
      })) affected.add(fiber)
    }
  } while (previousSize !== affected.size)

  const impacts: PluginDetailImpact[] = []
  for (const { id, name, optional } of pluginDirectory) {
    const others = (plugins.get(id) ?? []).filter(fiber => fiber !== target)
    if (others.some(fiber => unloaded.has(fiber))) impacts.push({ id, name, kind: 'unload' })
    else if (others.some(fiber => affected.has(fiber))) impacts.push({ id, name, kind: 'pending' })
    else if (others.some(fiber => fiber.state === FiberState.ACTIVE && optional.some(service => {
      const provider = providerOf(fiber, service)
      return provider && affected.has(provider)
    }))) impacts.push({ id, name, kind: 'optional' })
  }
  return impacts
}

const fiberStatus: Record<FiberState, PluginDetailStatus> = {
  [FiberState.ACTIVE]: 'running', [FiberState.PENDING]: 'pending', [FiberState.FAILED]: 'failed',
  [FiberState.LOADING]: 'starting', [FiberState.UNLOADING]: 'stopping', [FiberState.DISPOSED]: 'disabled',
}

function rawFiberConfig(fiber: HostFiber): unknown {
  return 'rawConfig' in fiber ? fiber.rawConfig : fiber._config
}

const redacted = '[已脱敏]'

function sensitiveKey(key: string) {
  const joined = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return /password|passwd|passphrase|secret|token|credential|dsn|connection(?:string|url|uri)|database(?:url|uri)|authorization|cookie|signature/.test(joined)
    || /apikey|accesskey|privatekey|key$/.test(joined)
    || /(?:^|[^a-z0-9])(?:keys?|pwd|auth|sig)(?:[^a-z0-9]|$)/i.test(key)
    || /Keys?(?:$|[A-Z])/.test(key)
}

function containsCredentials(text: string) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return true
  if (!URL.canParse(text)) return false
  const url = new URL(text)
  return Boolean(url.username || url.password || [...url.searchParams.keys()].some(sensitiveKey))
}

/** Copy a bounded JSON view using descriptors so getters and toJSON never run. */
function redactConfig(config: unknown): PluginDetailJson {
  const ancestors = new WeakSet<object>()
  let budget = 256
  function visit(value: unknown, depth: number): PluginDetailJson {
    if (--budget < 0 || depth > 6) return redacted
    if (typeof value === 'string') return value.length > 512 || containsCredentials(value) ? redacted : value
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value !== 'object' || types.isProxy(value) || ancestors.has(value)) return redacted

    const array = Array.isArray(value)
    const prototype = Object.getPrototypeOf(value)
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) return redacted
    const property = (key: string) => visit(sensitiveKey(key) ? undefined : Object.getOwnPropertyDescriptor(value, key)?.value, depth + 1)
    ancestors.add(value)
    try {
      if (array) {
        if (value.length > 64) return redacted
        return Array.from({ length: value.length }, (_, index) => property(String(index)))
      }
      const keys = Object.keys(value)
      if (keys.length > 64 || keys.some(key => key.length > 128)) return redacted
      const copy: Record<string, PluginDetailJson> = Object.create(null)
      for (const key of keys) {
        if (budget <= 0) return redacted
        copy[key] = property(key)
      }
      return copy
    } finally {
      ancestors.delete(value)
    }
  }
  return visit(config, 0)
}

function panelModuleUrl(value: string | undefined) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512 || !URL.canParse(value, 'http://localhost')) return
  const url = new URL(value, 'http://localhost')
  if (url.origin === 'http://localhost' && url.pathname + url.search === value &&
    ![...url.searchParams.keys()].some(sensitiveKey)) return value
}

const statusLabel: Record<PluginDetailStatus, string> = {
  running: '运行中', disabled: '已停用', pending: '等待依赖', failed: '启动失败',
  unassembled: '未装配', exclusive: '互斥不可用', starting: '启动中', stopping: '停用中',
}

interface DiagramNode {
  id: string
  label: string
  caption: string
  status: string
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
}

function availabilityNode(id: string, label: string, caption: string, online: boolean): DiagramNode {
  return { id, label, caption: `${caption} · ${online ? '在线' : '未就绪'}`, status: online ? 'online' : 'offline' }
}

function renderDiagram(kind: 'topology' | 'architecture', hub: DiagramNode, inputs: DiagramNode[], outputs: DiagramNode[]) {
  const title = kind === 'topology' ? '架构拓扑' : '功能架构图'
  const nodeWidth = 284
  const nodeHeight = 46
  const step = 56
  const columnWidth = nodeWidth + 50
  const height = Math.max(inputs.length, outputs.length, 1) * step + 16
  const hubY = (height - nodeHeight) / 2
  const marker = `${kind}-${hub.id}-arrow`
  const node = ({ id, label, caption, status }: DiagramNode, x: number, y: number) => {
    const shorten = (line: string) => line.length > 40 ? line.slice(0, 39) + '…' : line
    return `<g data-node-id="${escapeHtml(id)}" data-status="${escapeHtml(status)}" transform="translate(${x} ${y})">
      <title>${escapeHtml(label)} · ${escapeHtml(caption)}</title>
      <rect width="${nodeWidth}" height="${nodeHeight}" rx="6" fill="#fff" stroke="#94a3b8"/>
      <text x="10" y="18" fill="#0f172a" font-size="12">${escapeHtml(shorten(label))}</text>
      <text x="10" y="35" fill="#475569" font-size="11">${escapeHtml(shorten(caption))}</text>
    </g>`
  }
  const edge = (from: string, to: string, x: number, y: number, endY: number) =>
    `<line data-from="${escapeHtml(from)}" data-to="${escapeHtml(to)}" x1="${x + nodeWidth}" y1="${y + nodeHeight / 2}" x2="${x + columnWidth}" y2="${endY + nodeHeight / 2}" stroke="#64748b" marker-end="url(#${marker})"/>`
  const rowY = (index: number, count: number) => (height - (count - 1) * step - nodeHeight) / 2 + index * step
  const left = 8
  const middle = left + columnWidth
  const right = middle + columnWidth
  return `<figure><figcaption>${title}</figcaption>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${right + nodeWidth + left} ${height}" role="img" aria-label="${title}">
      <defs><marker id="${marker}" markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto">
        <path d="M0 0L6 3L0 6Z" fill="#64748b"/>
      </marker></defs>
      ${inputs.map((input, i) => edge(input.id, hub.id, left, rowY(i, inputs.length), hubY)).join('')}
      ${outputs.map((output, i) => edge(hub.id, output.id, middle, hubY, rowY(i, outputs.length))).join('')}
      ${inputs.map((input, i) => node(input, left, rowY(i, inputs.length))).join('')}
      ${node(hub, middle, hubY)}
      ${outputs.map((output, i) => node(output, right, rowY(i, outputs.length))).join('')}
    </svg></figure>`
}

function requirePlugin(id: string) {
  const plugin = pluginDirectory.find(candidate => candidate.id === id)
  if (!plugin) throw new HttpDomainError(404, '找不到该插件。')
  return plugin
}

function requiredServices(plugin: PluginDefinition, fibers: Fiber[]) {
  return [...new Set([...plugin.required, ...fibers.flatMap(candidate => Object.keys(candidate.inject))])]
}

export async function createPluginManager(ctx: Context, shell: WorkspaceShellService) {
  const details = ensurePluginDetailRegistry(ctx)
  // Load only the catalog's default-capable public modules during assembly.
  // Node can read module source synchronously on a cold import. On enable,
  // only the Cordis fiber is created, with no module loading in the request.
  const defaults = new Map<string, Plugin.Object>()
  await Promise.all(pluginDirectory.filter(plugin => plugin.bootstrap === true).map(async plugin => {
    try {
      defaults.set(plugin.id, await import(plugin.entry) as Plugin.Object)
    } catch (error) {
      ctx.logger.error(error)
    }
  }))
  const suspended = new Map<string, Resume>()
  let operation: { id: string; action: Action } | null = null

  function inspect(plugin: PluginDefinition, snapshot: RegistrySnapshot) {
    const { id, exclusiveWith } = plugin
    const fibers = snapshot.plugins.get(id) ?? []
    const fiber = fibers.find(candidate => candidate.state === FiberState.ACTIVE) ?? fibers[0]
    const resume = suspended.get(id)
    const counterpart = pluginDirectory.find(candidate => candidate.id === exclusiveWith)
    const exclusive = counterpart && snapshot.plugins.get(counterpart.id)?.some(peer => peer.state !== FiberState.FAILED)
    const inProgress = operation?.id === id ? operation.action : null
    const status: PluginDetailStatus = inProgress ? (inProgress === 'enable' ? 'starting' : 'stopping')
      : fiber ? fiberStatus[fiber.state] : exclusive ? 'exclusive' : resume ? 'disabled' : 'unassembled'
    return { fibers, fiber, resume, counterpart, exclusive, status }
  }

  function describe(plugin: PluginDefinition, snapshot: RegistrySnapshot, state = inspect(plugin, snapshot)) {
    const { id, entry, runtimeName: _, bootstrap, exclusiveWith: __, ...metadata } = plugin
    const { fiber, fibers, resume, counterpart, exclusive, status } = state
    const action: Action = fiber ? 'disable' : 'enable'
    const required = requiredServices(plugin, fibers)
    const missing = status === 'pending' && fiber ? required.filter(service => !fiber.ctx.get(service)) : []
    const guarded = fibers.some(candidate => belongsTo(ctx.fiber, candidate))
    let blockedBy: string | undefined
    if (id === 'plugin-manager' || guarded) blockedBy = '当前页面由这个插件承载，运行时不可停用。'
    else if (fibers.length > 1) blockedBy = '当前实例有多个同名挂载，请先在 Profile 中处理重复装配。'
    else if (status === 'starting' || status === 'stopping') blockedBy = 'Cordis 正在切换状态，请稍后刷新。'
    else if (!fiber && counterpart && exclusive) blockedBy = `与当前已装配的「${counterpart.name}」互斥。`
    else if (!fiber && resume?.entry?.disabled) blockedBy = '该入口已在 Profile 中禁用。'
    else if (!fiber && resume && resume.parent.fiber.state !== FiberState.ACTIVE) {
      blockedBy = '原装配作用域已退出，请先恢复所属组合或在 Profile 中重新装配。'
    } else if (!fiber && !resume) {
      if (typeof bootstrap === 'string') blockedBy = bootstrap
      else if (!defaults.has(id)) blockedBy = '此实例无法加载该包入口，请检查安装和 DSH 日志。'
      else if (!ctx.root.get('webServer')) blockedBy = '根作用域缺少 WebServer，请在 Profile 中装配。'
    }

    const renderer = id === 'seedthree-renderer' && status === 'running' && fiber ? vegetationRenderer(fiber.ctx) : null
    return {
      id, entry, ...metadata, required, package: entry.split('/')[0], status, missing, action, blockedBy,
      pages: metadata.pages.map(page => ({ ...page, online: status === 'running' && shell.hasPage(page.path) })),
      api: renderer ? [renderer.moduleUrl, renderer.textureRoot] : metadata.api,
      impacts: fiber && !blockedBy ? downstream(fiber, snapshot) : [],
      ...(status === 'failed' ? { statusMessage: '启动失败，请查看 DSH 日志并核对 Profile 配置。' } : {}),
    }
  }

  function list() {
    const snapshot = registrySnapshot(ctx)
    return { plugins: pluginDirectory.map(plugin => describe(plugin, snapshot)), operation }
  }

  function diagramViews(
    current: ReturnType<typeof describe>, state: ReturnType<typeof inspect>, snapshot: RegistrySnapshot,
    topology: string | undefined, architecture: string | undefined,
  ) {
    if (topology != null && architecture != null) return { topology, architecture }
    const { fiber, resume } = state
    const scope = fiber?.ctx ?? resume?.parent ?? ctx.root
    const hub: DiagramNode = {
      id: current.id, label: current.name, caption: `${current.layer} · ${statusLabel[current.status]}`, status: current.status,
    }
    const services = new Set([...current.required, ...current.optional])
    const inputs = [...services].map(service => availabilityNode(`dependency:${service}`, service,
      current.required.includes(service) ? '必需依赖' : '可选依赖', scope.get(service) !== undefined))
    const outputs = [
      ...current.services.map(service => availabilityNode(`service:${service}`, service,
        '提供服务', current.status === 'running' && scope.get(service) !== undefined)),
      ...current.pages.map(page => availabilityNode(`page:${page.path}`, page.path, page.title, page.online)),
      ...current.api.map(path => availabilityNode(`api:${path}`, path, 'API / 资源前缀', current.status === 'running')),
    ]
    const consumers = pluginDirectory.flatMap(consumer => {
      if (consumer.id === current.id) return []
      const peer = inspect(consumer, snapshot)
      const dependencies = [...requiredServices(consumer, peer.fibers), ...consumer.optional]
      const uses = current.services.filter(service => dependencies.includes(service))
      if (!uses.length) return []
      const connected = fiber && peer.fibers.some(candidate => candidate.state === FiberState.ACTIVE && uses.some(service => {
        const provider = providerOf(candidate, service)
        return provider && belongsTo(provider, fiber)
      }))
      return [{
        id: `consumer:${consumer.id}`, label: consumer.name, status: peer.status,
        caption: `消费方 · ${statusLabel[peer.status]}${connected ? ' · 已连接' : ''} · ${uses.join('、')}`,
      }]
    })
    return {
      topology: topology ?? renderDiagram('topology', hub, inputs, [...outputs, ...consumers]),
      architecture: architecture ?? renderDiagram('architecture', { ...hub, caption: current.entry }, inputs, outputs),
    }
  }

  async function readContribution<T>(read: () => T | undefined | Promise<T | undefined>) {
    try {
      return await read()
    } catch (error) {
      ctx.logger.error(error)
      return undefined
    }
  }

  async function diagnosticView(
    current: ReturnType<typeof describe>, state: ReturnType<typeof inspect>, snapshot: RegistrySnapshot,
    provider: PluginDetailProvider | undefined,
  ): Promise<PluginDetailTabs['diagnostics']> {
    const { fiber, resume } = state
    const scope = fiber?.ctx ?? resume?.parent ?? ctx.root
    const diagnostics = {
      status: current.status,
      fiber: fiber ? { uid: fiber.uid, state: fiberStatus[fiber.state] } : null,
      statusMessage: current.statusMessage ?? current.blockedBy,
      missing: current.required.filter(service => !scope.get(service)),
      impacts: fiber && current.blockedBy ? downstream(fiber, snapshot) : current.impacts,
      canClear: current.status === 'running' && typeof provider?.clearDiagnostics === 'function',
    }
    const custom = await readContribution(() => provider?.diagnostics?.())
    return { ...diagnostics, summary: custom?.summary, events: custom?.events ?? [] }
  }

  async function detail(id: string): Promise<ReturnType<typeof describe> & PluginDetailTabs> {
    const plugin = requirePlugin(id)
    const snapshot = registrySnapshot(ctx)
    const state = inspect(plugin, snapshot)
    const current = describe(plugin, snapshot, state)
    const provider = details.get(id)
    const rawConfig = state.fiber ? rawFiberConfig(state.fiber) : state.resume?.config
    const profileValues = rawConfig === undefined ? null : redactConfig(rawConfig)
    const [topology, architecture, profileConfigSpecs, runtimeConfig, diagnostics] = await Promise.all([
      readContribution(() => provider?.topology?.()),
      readContribution(() => provider?.architecture?.()),
      readContribution(() => provider?.profileConfigSpecs?.()),
      readContribution(() => provider?.runtimeConfig?.()),
      diagnosticView(current, state, snapshot, provider),
    ])
    return {
      ...current,
      ...diagramViews(current, state, snapshot, topology, architecture),
      profileConfigSpecs: {
        description: profileConfigSpecs?.description ?? current.configuration,
        fields: profileConfigSpecs?.fields?.map(({ key, description, required }) => ({ key, description, required })),
      },
      runtimeConfig: {
        profileSource: state.fiber ? 'fiber' : state.resume ? 'suspended' : null,
        profileValues,
        panelModuleUrl: panelModuleUrl(runtimeConfig?.panelModuleUrl),
        values: runtimeConfig?.values === undefined ? undefined : redactConfig(runtimeConfig.values),
      },
      diagnostics,
    }
  }

  async function clearDiagnostics(id: string) {
    const plugin = requirePlugin(id)
    const state = inspect(plugin, registrySnapshot(ctx))
    if (state.status !== 'running') throw new HttpDomainError(409, '插件未运行，无法清空诊断。')
    const provider = details.get(id)
    if (!provider?.clearDiagnostics) throw new HttpDomainError(501, '该插件不支持清空诊断。')
    try {
      await provider.clearDiagnostics()
    } catch (error) {
      ctx.logger.error(error)
      throw new HttpDomainError(500, '清空诊断失败，请查看 DSH 日志。')
    }
    const snapshot = registrySnapshot(ctx)
    const latest = inspect(plugin, snapshot)
    return diagnosticView(describe(plugin, snapshot, latest), latest, snapshot, details.get(id))
  }

  async function change(id: string, action: Action, confirmed: readonly string[]) {
    const plugin = requirePlugin(id)
    if (operation) throw new HttpDomainError(409, '已有插件操作正在执行，请稍后刷新。')

    const snapshot = registrySnapshot(ctx)
    const current = describe(plugin, snapshot)
    if (current.blockedBy) throw new HttpDomainError(409, current.blockedBy)
    if (current.action !== action) throw new HttpDomainError(409, '插件状态已变化，请刷新后重试。')
    if (current.impacts.some(impact => !confirmed.includes(`${impact.id}:${impact.kind}`))) {
      throw new HttpDomainError(409, '停用会影响其他插件，请刷新并确认依赖影响。')
    }

    operation = { id, action }
    try {
      if (action === 'disable') {
        const fiber = snapshot.plugins.get(id)![0]
        const runtime = fiber.runtime!
        const entry = profileEntry(fiber)
        // Keep raw config, schema and inject metadata so Cordis can resolve the
        // original plugin again, including dependencies that are now missing.
        suspended.set(id, { parent: fiber.parent, entry,
          callback: { name: runtime.name, apply: runtime.callback as Plugin.Function, Config: runtime.Config, inject: fiber.inject },
          config: rawFiberConfig(fiber) })
        await disposeForInstance(fiber, entry)
      } else {
        const resume = suspended.get(id)
        let next: Fiber
        if (resume) {
          next = resume.parent.plugin(resume.callback, resume.config)
          if (resume.entry) resume.entry.fiber = next
        } else {
          const callback = defaults.get(id)!
          if (ctx.root.registry.has(callback)) {
            throw new HttpDomainError(409, '插件已被其他装配入口挂载，请刷新状态。')
          }
          next = ctx.root.plugin(callback)
        }
        try {
          await next.await()
        } catch {
          throw new HttpDomainError(500, '插件启动失败，请查看 DSH 日志并核对 Profile 配置。')
        }
        suspended.delete(id)
        // A restored provider can cause Cordis to reload a pending consumer.
        // Settle that consumer so its routes and menu agree with the response.
        const consumers = registrySnapshot(ctx).fibers.filter(fiber => fiber !== next.ctx.fiber &&
          Object.keys(fiber.inject).some(service => {
            const provider = providerOf(fiber, service)
            return provider && belongsTo(provider, next.ctx.fiber)
          }))
        await Promise.allSettled(consumers.map(fiber => fiber.await()))
      }
    } finally {
      operation = null
    }
    return list()
  }

  return { list, change, detail, clearDiagnostics }
}
