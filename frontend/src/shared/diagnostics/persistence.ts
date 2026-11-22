/**
 * 统一诊断采集 SDK——上报队列持久化（IndexedDB 旁路 + 内存实现）。
 *
 * 职责（冻结规格）：
 *  - 队列持久化三件事：accept 入队成功即落盘、批次投递成功后删除对应记录、构造时恢复未发送
 *    事件进队头——页面刷新后未发送事件可续传（「刷新丢窗 unknown-loss-window」升级为可续传）；
 *  - 旁路纪律：所有方法自身 catch 静默——持久化失败绝不打断上报主链路，仅退化为「本次不持久化」；
 *  - 环境无 indexedDB（typeof indexedDB === 'undefined'）时 createIdbPersistence 返回 null：
 *    静默退化，行为=现状不持久化。indexedDB 存在但打开/读写失败（schema 漂移、隐私模式等）
 *    不返回 null——工厂返回适配器、首个操作懒打开失败后由方法级静默兜底整体退化为不持久化
 *    （两种形态行为等价；独立复审 2026-10-03 修正注释与实现不一致的表述）；
 *  - 打开/读写用原生 IDB API（零运行时依赖，同时服务 admin SPA 与壳内 3D 大屏两条构建链）。
 *
 * 上报器（./reporter）按 persistence 旁路调用本模块；入口侧不感知（默认参数即启用）。
 */
import type { DiagnosticsEvent } from './types'

/** 持久化队列记录（savedAt 既是 TTL 时钟，也是「超容量删最老」的淘汰序）。 */
export interface DiagnosticsQueueRecord {
  event: DiagnosticsEvent
  savedAt: number
  quarantine?: 'too-large' | 'rejected'
}

/** 诊断队列持久化（旁路接口：实现必须自吞异常，绝不以 throw/reject 打断调用方）。 */
export interface DiagnosticsPersistence {
  health?(): { writeFailures: number; readFailures: number; expired: number; evicted: number }
  /** 读取全部未过期记录（老→新排序）；无法识别的记录保留并计入读取失败。 */
  load(): Promise<DiagnosticsQueueRecord[]>
  /** 按 eventId（主键）写入；IDB 实现写入后超 maxEntries 删最老。 */
  persist(records: DiagnosticsQueueRecord[]): Promise<void>
  /** 删除指定事件的记录（批次投递成功后由上报器调用）。 */
  remove(eventIds: string[]): Promise<void>
  /** 清空全部记录（刷新续传语义下上报器 dispose 不调用它）。 */
  clear(): Promise<void>
}

/** 记录 TTL 缺省值：24 小时（IDB 实现可用 ttlMs 覆盖；内存实现固定用它）。 */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

/** 库内记录上限缺省值：200 条（超出删最老，按 savedAt）。 */
const DEFAULT_MAX_ENTRIES = 200

/** 容量/时长类入参归一：非法值回退缺省，且至少 1（防御 0/负数/NaN）。 */
function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

/** 库内数据形状防御：可能是旧 schema/损坏行，不能假定它已确认。 */
function isQueueRecord(value: unknown): value is DiagnosticsQueueRecord {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<DiagnosticsQueueRecord>
  const event = candidate.event as Partial<DiagnosticsEvent> | undefined
  return (
    typeof candidate.savedAt === 'number' &&
    Number.isFinite(candidate.savedAt) &&
    typeof event === 'object' &&
    event !== null &&
    event.schemaVersion === 1 &&
    typeof event.eventId === 'string' &&
    event.eventId.length > 0 &&
    typeof event.occurredAt === 'string' &&
    Number.isFinite(Date.parse(event.occurredAt)) &&
    ['ai-hub', 'user-cockpit', 'twin-platform', 'industry-bff', 'ops', 'unknown'].includes(
      event.module ?? '',
    ) &&
    ['admin', 'shell', 'server'].includes(event.clientSurface ?? '') &&
    ['debug', 'info', 'warn', 'error', 'fatal'].includes(event.severity ?? '') &&
    typeof event.eventName === 'string' &&
    typeof event.message === 'string'
  )
}

/** 旁路纪律兜底：operation 抛错/拒绝一律静默成 fallback（绝不向上传播）。 */
async function silently<T>(
  operation: () => Promise<T>,
  fallback: T,
  onError?: () => void,
): Promise<T> {
  try {
    return await operation()
  } catch {
    onError?.()
    return fallback
  }
}

/**
 * 内存实现：Map 承载 eventId 主键语义（set 即覆盖），load 按缺省 TTL（24h）过滤过期记录并
 * 移除（与 IDB 实现同语义）。测试与无 IDB 环境退化用。
 */
export function createMemoryPersistence(): DiagnosticsPersistence {
  const records = new Map<string, DiagnosticsQueueRecord>()
  return {
    async load() {
      const now = Date.now()
      const alive: DiagnosticsQueueRecord[] = []
      for (const [eventId, record] of records) {
        if (!isQueueRecord(record) || now - record.savedAt > DEFAULT_TTL_MS) {
          // 过期/形状不合法：丢弃并从库中删除
          records.delete(eventId)
          continue
        }
        alive.push(record)
      }
      // 老→新：上报器恢复进队头时保持时间序
      return alive.sort((a, b) => a.savedAt - b.savedAt)
    },
    async persist(newRecords) {
      for (const record of newRecords) {
        if (isQueueRecord(record)) records.set(record.event.eventId, record)
      }
    },
    async remove(eventIds) {
      for (const eventId of eventIds) records.delete(eventId)
    },
    async clear() {
      records.clear()
    },
  }
}

/** IDBRequest 转 Promise（success → result；error → reject）。 */
function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'))
  })
}

/** 事务完成转 Promise（complete → resolve；abort/error → reject）。 */
function transactionAsPromise(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务中止'))
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 事务失败'))
  })
}

/**
 * 创建 IndexedDB 持久化；环境无 indexedDB 或 open 同步抛错时返回 null（静默退化，行为=现状
 * 不持久化）。打开为懒加载：创建本对象不触库，首次方法调用才开库。
 */
export function createIdbPersistence(options?: {
  /** 库名，默认 'twin-diagnostics'。 */
  dbName?: string
  /** 对象仓库名，默认 'queue'。 */
  storeName?: string
  /** 记录 TTL（毫秒），默认 24 小时；load 时过期记录丢弃并从库中删除。 */
  ttlMs?: number
  /** 库内记录上限，默认 200；persist 写入后超限按 savedAt 删最老。 */
  maxEntries?: number
}): DiagnosticsPersistence | null {
  if (typeof indexedDB === 'undefined') return null
  const dbName = options?.dbName ?? 'twin-diagnostics'
  const storeName = options?.storeName ?? 'queue'
  const ttlMs = normalizePositiveInt(options?.ttlMs, DEFAULT_TTL_MS)
  const maxEntries = normalizePositiveInt(options?.maxEntries, DEFAULT_MAX_ENTRIES)
  const stats = { writeFailures: 0, readFailures: 0, expired: 0, evicted: 0 }

  /** 打开连接（懒打开；失败不缓存失败态，下次方法调用重试——瞬时故障可恢复）。 */
  let openPromise: Promise<IDBDatabase> | null = null
  const openDatabase = (): Promise<IDBDatabase> => {
    if (openPromise) return openPromise
    openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest
      try {
        request = indexedDB.open(dbName)
      } catch (error) {
        // open 同步抛错（如安全策略）视同环境不可用
        reject(error instanceof Error ? error : new Error('IndexedDB 打开失败'))
        return
      }
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(storeName)) {
          // 主键 = event.eventId：put 天然按事件去重
          db.createObjectStore(storeName, { keyPath: 'event.eventId' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'))
    })
    openPromise.catch(() => {
      openPromise = null
    })
    return openPromise
  }

  const load = (): Promise<DiagnosticsQueueRecord[]> =>
    silently(
      async () => {
        const db = await openDatabase()
        // 仅已识别的过期记录按 TTL 删除；未知记录保留并报告。
        const transaction = db.transaction(storeName, 'readwrite')
        const store = transaction.objectStore(storeName)
        const now = Date.now()
        const alive: DiagnosticsQueueRecord[] = []
        let expired = 0
        let unknown = 0
        await new Promise<void>((resolve, reject) => {
          const cursorRequest = store.openCursor()
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result
            if (!cursor) {
              resolve()
              return
            }
            const row: unknown = cursor.value
            if (isQueueRecord(row) && now - row.savedAt <= ttlMs) {
              alive.push(row)
            } else if (isQueueRecord(row)) {
              expired++
              cursor.delete()
            } else {
              unknown++
            }
            cursor.continue()
          }
          cursorRequest.onerror = () =>
            reject(cursorRequest.error ?? new Error('IndexedDB 游标读取失败'))
        })
        await transactionAsPromise(transaction)
        stats.expired += expired
        stats.readFailures += unknown
        // 老→新：上报器恢复进队头时保持时间序
        return alive.sort((a, b) => a.savedAt - b.savedAt)
      },
      [],
      () => {
        stats.readFailures++
      },
    )

  const persist = (records: DiagnosticsQueueRecord[]): Promise<void> =>
    silently(
      async () => {
        const valid = records.filter(isQueueRecord)
        if (valid.length === 0) return
        const db = await openDatabase()
        const transaction = db.transaction(storeName, 'readwrite')
        const store = transaction.objectStore(storeName)
        let unknownConflicts = 0
        for (const record of valid) {
          const old: unknown = await requestAsPromise(store.get(record.event.eventId))
          if (old !== undefined && !isQueueRecord(old)) {
            unknownConflicts++
            continue
          }
          store.put(record)
        }
        // 容量淘汰：同事务读全量（能看到本次 put），按 savedAt 老→新删超出 maxEntries 的最老记录
        const all = await requestAsPromise(store.getAll())
        const ordered = all.filter(isQueueRecord).sort((a, b) => a.savedAt - b.savedAt)
        const surplus = ordered.length - maxEntries
        for (const record of surplus > 0 ? ordered.slice(0, surplus) : []) {
          store.delete(record.event.eventId)
        }
        await transactionAsPromise(transaction)
        stats.evicted += Math.max(0, surplus)
        stats.writeFailures += unknownConflicts
      },
      undefined,
      () => {
        stats.writeFailures++
      },
    )

  const remove = (eventIds: string[]): Promise<void> =>
    silently(async () => {
      if (eventIds.length === 0) return
      const db = await openDatabase()
      const transaction = db.transaction(storeName, 'readwrite')
      const store = transaction.objectStore(storeName)
      for (const eventId of eventIds) store.delete(eventId)
      await transactionAsPromise(transaction)
    }, undefined)

  const clear = (): Promise<void> =>
    silently(async () => {
      const db = await openDatabase()
      const transaction = db.transaction(storeName, 'readwrite')
      transaction.objectStore(storeName).clear()
      await transactionAsPromise(transaction)
    }, undefined)

  return { load, persist, remove, clear, health: () => ({ ...stats }) }
}
