/**
 * 统一诊断采集 SDK——REST 批量上报器（前端对齐契约 frontend/src/shared/diagnostics/types.ts）。
 *
 * 职责（冻结规格）：
 *  - sink.accept 全同步、绝不 await（3D 渲染路径不等网络）：同步入队 + 按 eventId 去重 +
 *    超 maxQueue 丢最老并计数；入队满 batchSize 触发自动 flush（fire-and-forget，不等网络）；
 *  - flush：POST url，content-type application/json，body 为 {"events":[...]}，fetch 带
 *    keepalive；单批次失败重试至多 2 次，仍失败则整批回队头（保序，新事件排在其后）；
 *  - 定时 flush：flushIntervalMs 到点排空队列；dispose 清定时器；
 *  - 提供 beaconImpl 时改走信标通道（页面卸载等 fetch 不可靠场景），返回 false 视为批次失败，
 *    进入同一套重试/回队路径；
 *  - 持久化旁路（IndexedDB，默认启用）：accept 入队成功即落盘、批次投递成功（服务端接收确认）
 *    后删除对应记录、构造时恢复未发送事件进队头（页面刷新后续传）；无 IDB 环境静默退化为
 *    不持久化；持久化异常一律静默，绝不打断上报主链路；dispose 不清库（刷新续传语义）。
 */
import { redactText } from '../../../../dsh-plugin/src/shared/diagnostics-redaction'
import type { DiagnosticsSink } from './logger'
import { createIdbPersistence, type DiagnosticsPersistence } from './persistence'
import type { DiagnosticsEvent } from './types'

/** REST 上报器入参。 */
export interface RestReporterOptions {
  /** 上报端点（/ai-hub/api/diagnostics/ingest）。 */
  url: string
  /** 批大小，默认 50：队列满即触发自动 flush；单次 flush 按该值分片发送。 */
  batchSize?: number
  /** 定时 flush 间隔（毫秒），默认 5000。 */
  flushIntervalMs?: number
  /** 队列上限，默认 500：超限丢最老并计数（dropped() 可观测）。 */
  maxQueue?: number
  /** fetch 实现，缺省用全局 fetch（测试注入 mock）。 */
  fetchImpl?: typeof fetch
  /** 只接受由 Connection 验证的作用域。 */
  scopeProvider?: (signal?: AbortSignal) => Promise<string | null>
  persistenceFactory?: (scope: string) => DiagnosticsPersistence | null
  /** 单次请求与响应解析的超时。 */
  requestTimeoutMs?: number
  /** 服务临时失败的基础退避时间。 */
  retryBackoffMs?: number
  /** 单次 JSON 请求的 UTF-8 字节上限。 */
  maxBatchBytes?: number
  /** 信标通道（如 navigator.sendBeacon 语义：入队成功返回 true）。提供时优先于 fetch。 */
  beaconImpl?: (url: string, body: string) => boolean
  /**
   * 队列持久化（IndexedDB 旁路，刷新续传）：accept 入队成功即落盘、批次投递成功后删除对应
   * 记录、构造时恢复未发送事件进队头。默认关闭；调用方须先验证主体并隔离作用域。
   */
  persistence?: DiagnosticsPersistence | null
}

/** REST 上报器。 */
export interface RestReporter {
  /** 诊断事件汇（同步入队语义，可交给 createLogger 的 sink）。 */
  sink: DiagnosticsSink
  /** 立即排空队列（按 batchSize 分片；已有 flush 在途时复用其在途 Promise）。 */
  flush(): Promise<void>
  /** 当前待发事件数（含失败回队的批次）。 */
  pending(): number
  /** 因队列超限被丢弃的最老事件计数。 */
  dropped(): number
  /** 本页隔离的超大事件数；尚未确认的持久副本保留。 */
  quarantined(): number
  /** 本上报器已观察到的持久化异常。 */
  persistenceHealth(): {
    available: boolean
    unknownLossWindow: true
    unbound: number
    scopeInvalid: boolean
    writeFailures: number
    readFailures: number
    expired?: number
    evicted?: number
  }
  /** 仅在调用方核验相同主体的会话后恢复发送。 */
  resumeAfterAuthentication(): void
  /** 构造时恢复（持久化未发送事件进队头）的完成信号：内部已静默全部异常，永不 reject；测试/调用方可等它后再读 pending() 或 flush。 */
  restored: Promise<void>
  /** 清定时器（不影响已入队事件的 flush 调用；不清持久化库——刷新续传语义）。 */
  dispose(): void
}

/** 批次失败重试上限（首次发送之外至多重试 2 次，共至多 3 次尝试）。 */
const MAX_RETRIES = 2

const DEFAULT_BATCH_SIZE = 50
const DEFAULT_FLUSH_INTERVAL_MS = 5000
const DEFAULT_MAX_QUEUE = 500

/** 容量/间隔类入参归一：非法值回退缺省，且至少 1（防御 0/负数/NaN）。 */
function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function safeToPersist(event: DiagnosticsEvent): boolean {
  return (
    event.schemaVersion === 1 &&
    typeof event.eventId === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(event.eventId) &&
    typeof event.occurredAt === 'string' &&
    Number.isFinite(Date.parse(event.occurredAt)) &&
    ['ai-hub', 'user-cockpit', 'twin-platform', 'industry-bff', 'ops', 'unknown'].includes(
      event.module,
    ) &&
    ['admin', 'shell', 'server'].includes(event.clientSurface) &&
    ['debug', 'info', 'warn', 'error', 'fatal'].includes(event.severity) &&
    typeof event.eventName === 'string' &&
    typeof event.message === 'string'
  )
}

/** 仅持久化必要且已脱敏的字段，不保存未经审查的结构化属性。 */
function redactForQueue(event: DiagnosticsEvent): DiagnosticsEvent {
  const copy: DiagnosticsEvent = {
    schemaVersion: event.schemaVersion,
    eventId: event.eventId,
    occurredAt: event.occurredAt,
    module: event.module,
    clientSurface: event.clientSurface,
    severity: event.severity,
    eventName: redactText(event.eventName),
    message: redactText(event.message),
  }
  for (const key of ['stack', 'cause', 'componentStack'] as const) {
    if (typeof event[key] === 'string') copy[key] = redactText(event[key])
  }
  return copy
}

/** 从受 Connection 保护的读面获取当前 owner 作用域；不返回 Cookie。 */
export async function readConnectionOwnerScope(signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch('/ai-hub/api/diagnostics/browser-scope', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    })
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (
      typeof body !== 'object' ||
      body === null ||
      !('code' in body) ||
      body.code !== 0 ||
      !('data' in body)
    )
      return null
    const data = body.data
    if (
      typeof data !== 'object' ||
      data === null ||
      !('principal' in data) ||
      data.principal !== 'owner-shared' ||
      !('scope' in data) ||
      typeof data.scope !== 'string' ||
      !/^[a-f0-9]{64}$/.test(data.scope)
    )
      return null
    return data.scope
  } catch {
    return null
  }
}

/** 创建 REST 批量上报器。 */
export function createRestReporter(options: RestReporterOptions): RestReporter {
  const url = options.url
  const batchSize = normalizePositiveInt(options.batchSize, DEFAULT_BATCH_SIZE)
  const flushIntervalMs = normalizePositiveInt(options.flushIntervalMs, DEFAULT_FLUSH_INTERVAL_MS)
  const maxQueue = normalizePositiveInt(options.maxQueue, DEFAULT_MAX_QUEUE)
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const requestTimeoutMs = normalizePositiveInt(options.requestTimeoutMs, 10_000)
  const retryBackoffMs = normalizePositiveInt(options.retryBackoffMs, 250)
  const maxBatchBytes = normalizePositiveInt(options.maxBatchBytes, 60 * 1024)
  const beaconImpl = options.beaconImpl
  // 持久化旁路：缺省 = createIdbPersistence()（无 IDB 环境为 null ⇒ 行为=现状不持久化）
  // 未经验证的浏览器主体不可读写共享队列；只有显式提供经验证作用域的适配器才启用。
  let persistence = options.persistence ?? null
  let verifiedScope: string | null = null
  let scopeReady = false
  let scopeInvalid = false
  const unboundIds = new Set<string>()
  const scopePendingIds = new Map<string, object>()
  const eventGenerations = new Map<string, object>()

  const scopeControllers = new Set<AbortController>()
  const queryScope = async (): Promise<string | null> => {
    if (!options.scopeProvider) return null
    const controller = new AbortController()
    scopeControllers.add(controller)
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs)
    try {
      return await Promise.race([
        options.scopeProvider(controller.signal),
        new Promise<null>(resolve =>
          controller.signal.addEventListener('abort', () => resolve(null), { once: true }),
        ),
      ])
    } catch {
      return null
    } finally {
      clearTimeout(timeout)
      scopeControllers.delete(controller)
    }
  }

  const queue: DiagnosticsEvent[] = []
  /** 在队/在途事件的 ID 集：同 eventId 不重复入队；投递成功或被丢弃后释放。 */
  const activeIds = new Set<string>()
  const savedAtById = new Map<string, number>()
  let droppedCount = 0
  let quarantinedCount = 0
  let authenticationBlocked: 'unauthorized' | 'forbidden' | null = null
  let writeFailures = 0
  let readFailures = 0
  const pendingWrites = new Map<string, Promise<void>>()
  let inFlight: Promise<void> | null = null
  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    void flush()
  }, flushIntervalMs)

  /** 队列超限裁剪：丢最老并计数（accept 入队与构造时恢复合并共用）。 */
  const trimOverflow = (): void => {
    while (queue.length > maxQueue) {
      const oldest = queue.shift()
      if (oldest) {
        activeIds.delete(oldest.eventId)
        unboundIds.delete(oldest.eventId)
        eventGenerations.delete(oldest.eventId)
        scopePendingIds.delete(oldest.eventId)
        savedAtById.delete(oldest.eventId)
      }
      droppedCount++
    }
  }

  /** 发送一个批次：失败（抛错 / 非 2xx / 信标 false）重试至多 MAX_RETRIES 次。 */
  const sendBatch = async (
    batch: DiagnosticsEvent[],
  ): Promise<
    | { accepted: Set<string>; permanent: Set<string> }
    | 'split'
    | 'unauthorized'
    | 'forbidden'
    | null
  > => {
    const body = JSON.stringify({ events: batch })
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        if (beaconImpl) {
          if (beaconImpl(url, body)) return null
        } else {
          const controller = new AbortController()
          let timer: ReturnType<typeof setTimeout> | undefined
          const response = await Promise.race([
            (async () => {
              const result = await fetchImpl(url, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...(verifiedScope ? { 'x-diagnostics-scope': verifiedScope } : {}),
                },
                body,
                keepalive: true,
                signal: controller.signal,
              })
              return {
                status: result.status,
                ok: result.ok,
                envelope: result.ok ? ((await result.json()) as unknown) : null,
              }
            })(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort()
                reject(new Error('诊断上报超时'))
              }, requestTimeoutMs)
            }),
          ]).finally(() => clearTimeout(timer))
          if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
            const delay =
              Math.min(2_000, retryBackoffMs * 2 ** attempt) +
              Math.floor(Math.random() * Math.min(100, retryBackoffMs))
            await new Promise(resolve => setTimeout(resolve, delay))
            continue
          }
          if (response.status === 400 || response.status === 413) return 'split'
          if (response.status === 401) return 'unauthorized'
          if (response.status === 403) return 'forbidden'
          if (response.ok) {
            const envelope: unknown = response.envelope
            if (typeof envelope !== 'object' || envelope === null) continue
            const { code, data } = envelope as { code?: unknown; data?: unknown }
            if (code !== 0 || typeof data !== 'object' || data === null) continue
            const receipt = data as {
              accepted?: unknown
              rejected?: unknown
              acceptance?: unknown
              acceptedEventIds?: unknown
              rejectedEventIds?: unknown
              rejectedEvents?: unknown
            }
            const batchIds = new Set(batch.map(event => event.eventId))
            if (receipt.acceptedEventIds !== undefined || receipt.rejectedEventIds !== undefined) {
              if (
                !Array.isArray(receipt.acceptedEventIds) ||
                !Array.isArray(receipt.rejectedEventIds)
              )
                continue
              const ids = [...receipt.acceptedEventIds, ...receipt.rejectedEventIds]
              if (
                ids.length !== batch.length ||
                new Set(ids).size !== ids.length ||
                ids.some(id => typeof id !== 'string' || !batchIds.has(id)) ||
                receipt.accepted !== receipt.acceptedEventIds.length ||
                receipt.rejected !== receipt.rejectedEventIds.length ||
                (receipt.acceptedEventIds.length > 0 && receipt.acceptance !== 'persisted-local')
              )
                continue
              const permanent = new Set<string>()
              if (receipt.rejectedEvents !== undefined) {
                if (
                  !Array.isArray(receipt.rejectedEvents) ||
                  receipt.rejectedEvents.length !== receipt.rejectedEventIds.length
                )
                  continue
                const seen = new Set<string>()
                let invalid = false
                for (const item of receipt.rejectedEvents) {
                  if (
                    typeof item !== 'object' ||
                    item === null ||
                    typeof item.eventId !== 'string' ||
                    !receipt.rejectedEventIds.includes(item.eventId) ||
                    seen.has(item.eventId) ||
                    typeof item.retryable !== 'boolean' ||
                    (item.retryable === false && item.reason !== 'invalid-event')
                  ) {
                    invalid = true
                    break
                  }
                  seen.add(item.eventId)
                  if (!item.retryable) permanent.add(item.eventId)
                }
                if (invalid) continue
              }
              return { accepted: new Set(receipt.acceptedEventIds as string[]), permanent }
            }
            if (
              receipt.accepted === batch.length &&
              receipt.rejected === 0 &&
              receipt.acceptance === 'persisted-local'
            )
              return { accepted: batchIds, permanent: new Set<string>() }
          }
        }
      } catch {
        // 网络异常按批次失败处理，进入下一轮重试
      }
    }
    return null
  }

  const quarantineEvent = async (
    event: DiagnosticsEvent,
    reason: 'too-large' | 'rejected',
  ): Promise<void> => {
    quarantinedCount++
    if (!safeToPersist(event)) return
    const pending = pendingWrites.get(event.eventId) ?? Promise.resolve()
    const write = pending
      .then(() =>
        persistence?.persist([
          {
            event: redactForQueue(event),
            savedAt: savedAtById.get(event.eventId) ?? Date.now(),
            quarantine: reason,
          },
        ]),
      )
      .catch(() => {})
    await Promise.race([write, new Promise<void>(resolve => setTimeout(resolve, 100))])
  }

  /** 排空队列：按 batchSize 分片；分片重试穷尽后整批回队头并中止本轮（队头阻塞，保序）。 */
  const runFlush = async (): Promise<void> => {
    if (options.scopeProvider) await restored
    if (options.scopeProvider) {
      if (scopeInvalid) return
      if (!verifiedScope) await restore()
      if (!verifiedScope || !scopeReady) return
      try {
        const current = await queryScope()
        if (current !== verifiedScope) {
          if (current !== null) {
            scopeInvalid = true
            persistence = null
          }
          return
        }
        if (authenticationBlocked === 'unauthorized') authenticationBlocked = null
      } catch {
        return
      }
    }
    let batchLimit = batchSize
    const deferred: DiagnosticsEvent[] = []
    while (queue.length > 0) {
      const batch: DiagnosticsEvent[] = []
      while (queue.length > 0 && batch.length < batchLimit) {
        if (scopeInvalid) {
          queue.unshift(...batch, ...deferred)
          return
        }
        const candidate = queue[0]
        if (unboundIds.has(candidate.eventId) || scopePendingIds.has(candidate.eventId)) {
          deferred.push(queue.shift()!)
          continue
        }
        let bytes: number
        try {
          bytes = new TextEncoder().encode(JSON.stringify({ events: [...batch, candidate] })).length
        } catch {
          queue.shift()
          await quarantineEvent(candidate, 'rejected')
          continue
        }
        if (bytes > maxBatchBytes) {
          if (batch.length === 0) {
            queue.shift()
            await quarantineEvent(candidate, 'too-large')
          }
          break
        }
        batch.push(queue.shift()!)
      }
      if (batch.length === 0) continue
      if (scopeInvalid) {
        queue.unshift(...batch, ...deferred)
        return
      }
      const delivered = await sendBatch(batch)
      if (delivered === 'unauthorized' || delivered === 'forbidden') {
        authenticationBlocked = delivered
        queue.unshift(...batch)
        break
      }
      if (delivered === 'split') {
        if (batch.length === 1) await quarantineEvent(batch[0], 'rejected')
        else {
          batchLimit = Math.max(1, Math.floor(batch.length / 2))
          queue.unshift(...batch)
        }
        continue
      }
      if (delivered && delivered.accepted.size > 0) {
        await Promise.all(
          [...delivered.accepted].map(async eventId => {
            const pending = pendingWrites.get(eventId) ?? Promise.resolve()
            const cleanup = pending
              .then(async () => {
                await persistence?.remove([eventId])
              })
              .catch(() => {})
              .finally(() => {
                pendingWrites.delete(eventId)
                activeIds.delete(eventId)
                eventGenerations.delete(eventId)
                savedAtById.delete(eventId)
              })
            await Promise.race([cleanup, new Promise<void>(resolve => setTimeout(resolve, 100))])
          }),
        )
      }
      if (delivered) {
        for (const event of batch) {
          if (delivered.permanent.has(event.eventId)) await quarantineEvent(event, 'rejected')
        }
      }
      const unconfirmed = batch.filter(
        event =>
          !delivered?.accepted.has(event.eventId) && !delivered?.permanent.has(event.eventId),
      )
      if (unconfirmed.length > 0) {
        if (delivered === null) {
          queue.unshift(...unconfirmed)
          break
        }
        deferred.push(...unconfirmed)
      }
    }
    queue.unshift(...deferred)
  }

  const flush = (): Promise<void> => {
    if (authenticationBlocked === 'forbidden' || (authenticationBlocked && !options.scopeProvider))
      return Promise.resolve()
    if (inFlight) return inFlight
    inFlight = runFlush().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  /**
   * 构造时恢复：读持久化记录 → 按 eventId 去重（对会话已入队/在途事件与恢复列表自身）→
   * 整组插到队头（老→新保序）→ 与既有队列合并后按 maxQueue 裁剪。全程静默：
   * load 失败退化为「本次无恢复」，绝不影响后续 accept/flush 主链路。
   */
  const restore = async (): Promise<void> => {
    try {
      if (!persistence && options.scopeProvider) {
        const scope = await queryScope()
        if (typeof scope === 'string' && /^[a-f0-9]{64}$/.test(scope)) {
          verifiedScope = scope
          persistence =
            options.persistenceFactory?.(scope) ??
            createIdbPersistence({ dbName: `twin-diagnostics-v2-${scope}` })
        }
      }
      if (!persistence) {
        // 已验证归属但无法持久化时仍允许新事件走内存队列。
        scopeReady = verifiedScope !== null
        return
      }
      let readTimer: ReturnType<typeof setTimeout> | undefined
      const records = await Promise.race([
        persistence.load(),
        new Promise<never>((_, reject) => {
          readTimer = setTimeout(() => reject(new Error('诊断队列恢复超时')), requestTimeoutMs)
        }),
      ]).finally(() => clearTimeout(readTimer))
      const restoredEvents: DiagnosticsEvent[] = []
      const restoredIds = new Set<string>()
      for (const record of records) {
        const eventId = record.event.eventId
        savedAtById.set(eventId, record.savedAt)
        if (record.quarantine === 'too-large' || record.quarantine === 'rejected') {
          quarantinedCount++
          activeIds.add(eventId)
          continue
        }
        if (restoredIds.has(eventId) || activeIds.has(eventId)) continue
        restoredIds.add(eventId)
        activeIds.add(eventId)
        restoredEvents.push(record.event)
      }
      // unshift 多参保持入参顺序（首参最左）：恢复事件整组位于队头，先于新事件发送。
      // 分批入队（独立复审 2026-10-03：spread 单次展开在超大恢复量时有 V8 参数上限
      // RangeError 风险，且被 restore 的 catch 整体吞掉会静默丢全部恢复——分批消解）
      for (let i = restoredEvents.length - 1; i >= 0; i -= 500) {
        const from = Math.max(0, i - 499)
        queue.unshift(...restoredEvents.slice(from, i + 1))
      }
      trimOverflow()
      scopeReady = true
    } catch {
      // 恢复失败不影响主链路，但向调用方披露。
      readFailures++
      persistence = null
      scopeReady = verifiedScope !== null
    }
  }
  /** 恢复完成信号：构造即异步触发（fire-and-forget，不阻塞 accept/定时器）；永不 reject。 */
  const restored: Promise<void> = restore()

  const accept = (event: DiagnosticsEvent): void => {
    // 同步入队语义：本函数全程无 await；网络在 flush 的 fire-and-forget 链路里。
    if (activeIds.has(event.eventId)) return
    queue.push(event)
    activeIds.add(event.eventId)
    const savedAt = Date.now()
    const generation = {}
    eventGenerations.set(event.eventId, generation)
    savedAtById.set(event.eventId, savedAt)
    if (options.scopeProvider && (!verifiedScope || !scopeReady || scopeInvalid))
      unboundIds.add(event.eventId)
    trimOverflow()
    // 已验证作用域的事件在写前再次核验；无法证明的事件仅留在内存。
    try {
      if (!unboundIds.has(event.eventId)) {
        const selected = persistence
        const priorWrite = pendingWrites.get(event.eventId)
        if (options.scopeProvider) scopePendingIds.set(event.eventId, generation)
        const pending = (async () => {
          if (options.scopeProvider) {
            const current = await queryScope()
            if (eventGenerations.get(event.eventId) !== generation) return
            if (current !== verifiedScope || scopeInvalid) {
              unboundIds.add(event.eventId)
              if (current !== null) {
                scopeInvalid = true
                persistence = null
              }
              return
            }
          }
          if (scopePendingIds.get(event.eventId) === generation)
            scopePendingIds.delete(event.eventId)
          if (safeToPersist(event)) {
            if (priorWrite) await priorWrite
            if (eventGenerations.get(event.eventId) !== generation || scopeInvalid) return
            await selected?.persist([{ event: redactForQueue(event), savedAt }])
          }
        })()
          .catch(() => {
            writeFailures++
          })
          .finally(() => {
            if (scopePendingIds.get(event.eventId) === generation)
              scopePendingIds.delete(event.eventId)
          })
        pendingWrites.set(event.eventId, pending)
        void pending.finally(() => {
          if (pendingWrites.get(event.eventId) === pending) pendingWrites.delete(event.eventId)
        })
      }
    } catch {
      writeFailures++
    }
    if (queue.length >= batchSize) void flush()
  }

  return {
    sink: { accept },
    flush,
    pending: () => queue.length,
    dropped: () => droppedCount,
    quarantined: () => quarantinedCount,
    persistenceHealth: () => ({
      available: persistence !== null,
      unknownLossWindow: true,
      unbound: unboundIds.size,
      scopeInvalid,
      writeFailures: writeFailures + (persistence?.health?.().writeFailures ?? 0),
      readFailures: readFailures + (persistence?.health?.().readFailures ?? 0),
      ...(persistence?.health
        ? { expired: persistence.health().expired, evicted: persistence.health().evicted }
        : {}),
    }),
    resumeAfterAuthentication: () => {
      if (authenticationBlocked === 'unauthorized') authenticationBlocked = null
    },
    restored,
    dispose: () => {
      clearInterval(timer)
      for (const controller of scopeControllers) controller.abort()
    },
  }
}
