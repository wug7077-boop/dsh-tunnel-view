import { FiberState, type Context, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import { HttpDomainError } from './domain-error.js'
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
type Impact = { id: string; name: string; kind: 'unload' | 'pending' | 'optional' }
type Status = 'running' | 'disabled' | 'pending' | 'failed' | 'unassembled' | 'exclusive' | 'starting' | 'stopping'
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

function downstream(target: Fiber, { fibers, plugins }: RegistrySnapshot): Impact[] {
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

  const impacts: Impact[] = []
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

const fiberStatus: Record<FiberState, Status> = {
  [FiberState.ACTIVE]: 'running', [FiberState.PENDING]: 'pending', [FiberState.FAILED]: 'failed',
  [FiberState.LOADING]: 'starting', [FiberState.UNLOADING]: 'stopping', [FiberState.DISPOSED]: 'disabled',
}

export async function createPluginManager(ctx: Context, shell: WorkspaceShellService) {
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

  function describe(plugin: PluginDefinition, snapshot: RegistrySnapshot) {
    const { id, entry, runtimeName: _, bootstrap, exclusiveWith, ...metadata } = plugin
    const fibers = snapshot.plugins.get(id) ?? []
    const fiber = fibers.find(candidate => candidate.state === FiberState.ACTIVE) ?? fibers[0]
    const action: Action = fiber ? 'disable' : 'enable'
    const resume = suspended.get(id)
    const counterpart = pluginDirectory.find(candidate => candidate.id === exclusiveWith)
    const exclusive = counterpart && snapshot.plugins.get(counterpart.id)?.some(peer => peer.state !== FiberState.FAILED)
    const inProgress = operation?.id === id ? operation.action : null
    const status: Status = inProgress ? (inProgress === 'enable' ? 'starting' : 'stopping')
      : fiber ? fiberStatus[fiber.state] : exclusive ? 'exclusive' : resume ? 'disabled' : 'unassembled'
    const required = [...new Set([...metadata.required, ...fibers.flatMap(candidate => Object.keys(candidate.inject))])]
    const missing = status === 'pending' && fiber ? required.filter(service => !fiber.ctx.get(service)) : []
    const guarded = fibers.some(candidate => belongsTo(ctx.fiber, candidate))
    let blockedBy: string | undefined
    if (id === 'plugin-manager' || guarded) blockedBy = '当前页面由这个插件承载，运行时不可停用。'
    else if (fibers.length > 1) blockedBy = '当前实例有多个同名挂载，请先在 Profile 中处理重复装配。'
    else if (status === 'starting' || status === 'stopping') blockedBy = 'Cordis 正在切换状态，请稍后刷新。'
    else if (!fiber && exclusive) blockedBy = `与当前已装配的「${counterpart.name}」互斥。`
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

  async function change(id: string, action: Action, confirmed: readonly string[]) {
    const plugin = pluginDirectory.find(candidate => candidate.id === id)
    if (!plugin) throw new HttpDomainError(404, '找不到该插件。')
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
        const fiber = snapshot.plugins.get(id)![0] as HostFiber
        const runtime = fiber.runtime!
        const entry = profileEntry(fiber)
        // Keep raw config, schema and inject metadata so Cordis can resolve the
        // original plugin again, including dependencies that are now missing.
        suspended.set(id, { parent: fiber.parent, entry,
          callback: { name: runtime.name, apply: runtime.callback as Plugin.Function, Config: runtime.Config, inject: fiber.inject },
          config: 'rawConfig' in fiber ? fiber.rawConfig : fiber._config })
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

  return { list, change }
}
