/**
 * 统一诊断事件契约——前端对齐副本（schemaVersion 1）
 *
 * 服务端权威：dsh-plugin/src/shared/diagnostics-contract.ts（双端字段必须一致，改动须同步两份并在交付说明注明）。
 * 权威设计：docs/归档/plans/设计方案/2026-10-02-unified-diagnostics-and-logging-design.md（§6 + §11 DSH 裁决）。
 *
 * 本文件只放类型与常量（前端不参与指纹计算与落盘序列化，那些是服务端行为）。
 */

/** 契约版本（与服务端一致）。 */
export const DIAGNOSTICS_SCHEMA_VERSION = 1

/** 指纹算法版本（与服务端一致，仅用于展示归组口径）。 */
export const FINGERPRINT_VERSION = 1

export type DiagnosticsSeverity = 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** 模块枚举（F8 命名口径，四模块平级；ops 承载本仓自有运维面）。 */
/** unknown 表示来源暂无法归属，不表示新增业务模块或四域均受覆盖。 */
export type DiagnosticsModule =
  'ai-hub' | 'user-cockpit' | 'twin-platform' | 'industry-bff' | 'ops' | 'unknown'

/** 事件产生面：admin SPA / 壳内 3D 大屏 / 服务端。 */
export type DiagnosticsClientSurface = 'admin' | 'shell' | 'server'

/** 确认语义四级：仅入队 / 本地落盘 / 可查询 / 被拒或降级。 */
export type DiagnosticsAcceptance = 'buffered' | 'persisted-local' | 'queryable' | 'rejected'

/** 前端产生的诊断事件（发送给 /ai-hub/api/diagnostics/ingest 的载荷元素）。 */
export interface DiagnosticsEvent {
  schemaVersion: number
  /** 稳定事件 ID；重试/续传复用同一 ID（服务端按它去重）。 */
  eventId: string
  occurredAt: string
  /**
   * 启动批次 ID。服务端与前端各自生成，不共享。
   * 服务端采集点可省略——ingest 的接纳校验会补服务端自身 runId（与服务端契约同步）。
   */
  runId?: string
  module: DiagnosticsModule
  plugin?: string
  environment?: string
  clientSurface: DiagnosticsClientSurface
  buildId?: string
  severity: DiagnosticsSeverity
  eventName: string
  errorCode?: string
  message: string
  exceptionType?: string
  stack?: string
  cause?: string
  componentStack?: string
  handled?: boolean
  outcome?: string
  requestId?: string
  traceId?: string
  spanId?: string
  sessionId?: string
  callId?: string
  eventSeq?: number
  operationId?: string
  commandId?: string
  jobId?: string
  auditId?: string
  containerId?: string
  viewportId?: string
  modelId?: string
  assetRef?: string
  configRevision?: string
  redactedFields?: string[]
  truncatedFields?: string[]
  attributes?: Record<string, unknown>
}

/** 问题聚合项（服务端计算，前端只读展示）。 */
export interface DiagnosticsIssueItem {
  fingerprint: string
  fingerprintVersion: number
  eventName: string
  severity: DiagnosticsSeverity
  message: string
  module: DiagnosticsModule
  firstSeenAt: string
  lastSeenAt: string
  repeatCount: number
  countScope: string
  sampleEventId: string
  sampled: boolean
}

/** 检索条件（REST search / Agent 工具共用）。 */
export interface DiagnosticsQuery {
  from?: string
  to?: string
  module?: DiagnosticsModule
  severity?: DiagnosticsSeverity
  severityMin?: DiagnosticsSeverity
  eventName?: string
  errorCode?: string
  requestId?: string
  operationId?: string
  commandId?: string
  eventId?: string
  runId?: string
  cursor?: string
  limit?: number
}

/** 数据缺口显式声明——「没有收上来」必须可见，不得冒充「没有错误」。 */
export interface DiagnosticsGap {
  kind: 'unknown-loss-window' | 'file-rotated' | 'backend-unavailable' | 'not-collected'
  from?: string
  to?: string
  note?: string
}

/** 统一查询响应（页面与 Agent 工具共用同一形状）。 */
export interface DiagnosticsQueryResult {
  items: DiagnosticsEvent[]
  issues?: DiagnosticsIssueItem[]
  nextCursor?: string
  sources: string[]
  coverage: {
    from?: string
    to?: string
    sources: string[]
  }
  complete: boolean
  gaps: DiagnosticsGap[]
  readAt: string
  truncated: boolean
}

/**
 * context 联查结果（锚点 + 前后窗口；锚点未命中时显式空，不假造上下文）。
 * 服务端权威定义：dsh-plugin/src/ai-hub/diagnostics/index.ts `DiagnosticsContextResult`——
 * /ai-hub/api/diagnostics/context 实际返回此形状（非 DiagnosticsQueryResult）。
 */
export interface DiagnosticsContextResult {
  requestId: string
  /** 锚点 = 该 requestId 最新一条事件；无任何事件时为 null。 */
  anchor: DiagnosticsEvent | null
  /** 锚点之前（时间升序，至多 window 条；窗口内不限同 requestId）。 */
  before: DiagnosticsEvent[]
  /** 锚点之后（时间升序，至多 window 条；超窗时服务端退化为最新 window 条并在 note 披露）。 */
  after: DiagnosticsEvent[]
  /** 窗口口径声明（有界性的诚实披露）。 */
  note: string
}

/** 采集健康快照（「采集健康」视图数据源）。 */
export interface DiagnosticsHealth {
  runId: string
  /** 旧服务可能不返回该事实；缺失时同样不能推断退出码。 */
  processExit?: { status: 'unknown'; reasonCode: 'exit-status-not-observed' }
  pipeline?: {
    schemaVersion: 1
    instanceId: string | null
    environment: string | null
    runId: string
    observedAt: string
    expiresAt: string
    enabled: boolean | null
    stages: Record<
      'producer' | 'ingest' | 'query',
      {
        status: 'healthy' | 'unhealthy' | 'unknown' | 'disabled'
        reasonCode: string
        observedAt: string
        expiresAt: string
      }
    >
    sourceCoverage: {
      scope: 'sample-only'
      expectedSources: Array<
        | 'admin'
        | 'shell'
        | 'server-logger'
        | 'ops'
        | 'admin-resource'
        | 'shell-resource'
        | 'worker'
        | 'server-canary'
      >
      requiredSources: Array<
        | 'admin'
        | 'shell'
        | 'server-logger'
        | 'ops'
        | 'admin-resource'
        | 'shell-resource'
        | 'worker'
        | 'server-canary'
      > | null
    }
    sources: Array<{
      source:
        | 'admin'
        | 'shell'
        | 'server-logger'
        | 'ops'
        | 'admin-resource'
        | 'shell-resource'
        | 'worker'
        | 'server-canary'
      enabled: boolean | null
      status: 'verified-sample' | 'unknown' | 'disabled'
      reasonCode: string
      observedAt: string
      expiresAt: string
      matrix: Record<
        'installed' | 'received' | 'queryable',
        {
          status: 'confirmed' | 'unknown' | 'disabled'
          reasonCode: string
          observedAt: string | null
          expiresAt: string | null
        }
      >
    }>
    canary: {
      eventId: string
      route: 'server-ingest-query'
      startedAt: string
      completedAt: string | null
    } | null
    counters: {
      attempted: number
      persisted: number
      queryable: number
      failed: number
      inconclusive: number
      timedOut: number
    }
    counterWindow: { kind: 'run'; startedAt: string; observedAt: string }
    outstanding: { count: number; limit: 2 }
  }
  lastAcceptedAt?: string
  lastPersistedAt?: string
  lastQueryVisibleAt?: string
  queueDepth: number
  failedWrites: number
  droppedCount: number
  /** logger 导出器本次运行计数；缺失表示未获该来源状态，不能视为零。 */
  loggerExporter?: {
    state: 'active' | 'stopped'
    received: number
    persisted: number
    failed: number
    dropped: number
    queueDepth: number
    lastReceivedAt?: string
    lastPersistedAt?: string
  }
  dropReasons?: Record<string, number>
  retention: { debugHours: number; generalDays: number; errorDays: number }
  coverage: Array<{
    module: DiagnosticsModule
    surface: DiagnosticsClientSurface
    status: 'active' | 'not-configured' | 'unknown'
  }>
}
