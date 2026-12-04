import { FiberState, type Context, type Fiber, type Plugin } from '@deepseek-ai/cordis'

interface ProfileEntry {
  options: { name: string; disabled?: unknown }
  fiber?: Fiber
  disabled: boolean
}

type HostFiber = Fiber & { entry?: ProfileEntry; rawConfig?: unknown }

/** 依赖数据库/对象库的有状态插件运行名及重建优先级（数值越小越先恢复）。 */
const statefulPluginPriority = new Map<string, number>([
  ['dsh-tunnel-dictionaries', 10],
  ['dsh-tunnel-view-environment', 20],
  ['dsh-tunnel-terrain', 30],
  ['dsh-tunnel-image-adjustments', 40],
  ['dsh-tunnel-viewport-interaction', 50],
  ['dsh-tunnel-device-linkage', 60],
  ['dsh-tunnel-device-simulator', 70],
  ['dsh-tunnel-data-sources', 79],
  ['dsh-tunnel-device-gateway', 80],
  ['dsh-tunnel-assets', 90],
  ['dsh-tunnel-vegetation', 100],
  ['dsh-tunnel-formal-scene', 110],
  ['dsh-tunnel-view', 120],
  ['dsh-tunnel-view-legacy-bundle', 125],
])

function profileEntry(fiber: HostFiber): ProfileEntry | undefined {
  const entry = fiber.entry
  return entry?.fiber?.ctx.fiber === fiber ? entry : undefined
}

function belongsTo(fiber: Fiber, owner: Fiber): boolean {
  for (;;) {
    if (fiber === owner) return true
    const parent = fiber.parent.fiber
    if (fiber === parent) return false
    fiber = parent
  }
}

function rawFiberConfig(fiber: HostFiber): unknown {
  return 'rawConfig' in fiber ? fiber.rawConfig : fiber._config
}

function disposeForInstance(fiber: Fiber, entry: ProfileEntry | undefined) {
  if (!entry) return fiber.dispose()
  const { options } = entry
  const hasDisabled = Object.hasOwn(options, 'disabled')
  const disabled = options.disabled
  // 与 plugin-manager-runtime 保持一致：仅在同步通知 Loader 期间临时标记 disabled，不改写 Profile 文件。
  options.disabled = true
  try {
    return fiber.dispose()
  } finally {
    if (hasDisabled) options.disabled = disabled
    else delete options.disabled
  }
}

export interface ReloadCandidate {
  runtimeName: string
  priority: number
  fiber: HostFiber
  parent: Context
  entry?: ProfileEntry
  callback: Plugin.Object
  config: unknown
}

export function captureReloadCandidates(ctx: Context): ReloadCandidate[] {
  const matched: ReloadCandidate[] = []
  for (const runtime of ctx.root.registry.values()) {
    const runtimeName = runtime.name ?? ''
    const priority = statefulPluginPriority.get(runtimeName)
    if (priority === undefined) continue
    for (const fiber of runtime.fibers) {
      if (fiber.uid === null || fiber.state === FiberState.DISPOSED) continue
      // 不卸载当前切库插件或承载它的祖先 Fiber。
      if (belongsTo(ctx.fiber, fiber)) continue
      matched.push({
        runtimeName,
        priority,
        fiber: fiber as HostFiber,
        parent: fiber.parent,
        entry: profileEntry(fiber as HostFiber),
        callback: {
          name: runtime.name,
          apply: runtime.callback as Plugin.Function,
          Config: runtime.Config,
          inject: fiber.inject,
        },
        config: rawFiberConfig(fiber as HostFiber),
      })
    }
  }
  // 去掉祖先已在列表中的子 Fiber（例如 core 内部挂载的 assets / formal-scene 会随 core 自动重建）。
  const fibers = new Set(matched.map(item => item.fiber))
  const topLevel = matched.filter(item => {
    let cursor = item.fiber.parent.fiber
    while (cursor && cursor !== cursor.parent.fiber) {
      if (fibers.has(cursor as HostFiber)) return false
      cursor = cursor.parent.fiber
    }
    return !fibers.has(cursor as HostFiber)
  })
  return topLevel.sort((a, b) => a.priority - b.priority || a.runtimeName.localeCompare(b.runtimeName))
}

/**
 * 热重载指定（或当前捕获的）有状态业务插件；若中途有插件启动失败，会清理本轮已半挂载的 Fiber 后抛错，
 * 以便调用方在恢复原数据源后调用 restoreReloadCandidates 完整恢复全部插件。
 */
export async function reloadStatefulPlugins(ctx: Context, snapshot = captureReloadCandidates(ctx)): Promise<string[]> {
  if (!snapshot.length) return []

  // 先逆序释放旧 Fiber（消费方先停、提供方后停），确保连接池、文件句柄与路由干净释放。
  for (const candidate of [...snapshot].reverse()) {
    if (candidate.fiber.state !== FiberState.DISPOSED) {
      await disposeForInstance(candidate.fiber, candidate.entry)
    }
  }

  const mounted: { candidate: ReloadCandidate; fiber: Fiber }[] = []
  try {
    // 按优先级顺序同步注册全部 Fiber，由 Cordis 并发初始化无直接依赖的业务插件并自动协调 inject 依赖，避免远端高延迟下串行阻塞。
    for (const candidate of snapshot) {
      if (candidate.parent.fiber.state !== FiberState.ACTIVE) continue
      const next = candidate.parent.plugin(candidate.callback, candidate.config)
      if (candidate.entry) candidate.entry.fiber = next
      mounted.push({ candidate, fiber: next })
    }
    const results = await Promise.allSettled(mounted.map(item => item.fiber.await()))
    const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (firstRejected) throw firstRejected.reason
  } catch (error) {
    // 清理本轮已创建（含刚失败）的 Fiber，防止残留路由或半残状态阻塞后续回滚恢复。
    for (const item of [...mounted].reverse()) {
      await disposeForInstance(item.fiber, item.candidate.entry).catch(() => {})
    }
    throw error
  }

  return mounted.map(item => item.candidate.runtimeName)
}

/** 在切换失败并回滚数据源后，按切换前捕获的完整候选列表恢复全部业务插件。 */
export async function restoreReloadCandidates(snapshot: readonly ReloadCandidate[]): Promise<string[]> {
  const mounted: { candidate: ReloadCandidate; fiber: Fiber }[] = []
  for (const candidate of snapshot) {
    if (candidate.parent.fiber.state !== FiberState.ACTIVE) continue
    const next = candidate.parent.plugin(candidate.callback, candidate.config)
    if (candidate.entry) candidate.entry.fiber = next
    mounted.push({ candidate, fiber: next })
  }
  await Promise.allSettled(mounted.map(item => item.fiber.await()))
  return mounted.map(item => item.candidate.runtimeName)
}
