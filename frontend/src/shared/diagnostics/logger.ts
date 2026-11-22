/**
 * 统一诊断采集 SDK——logger 门面（前端对齐契约 frontend/src/shared/diagnostics/types.ts）。
 *
 * 职责（冻结规格）：
 *  - 事件构造：eventId=crypto.randomUUID()、occurredAt=ISO 时间、schemaVersion=契约版本；
 *  - extra 直接展开进事件，eventName/message/severity 三个核心字段不被 extra 覆盖；
 *  - 环形缓冲全量收（任何级别都进缓冲，超 bufferSize 逐出最老）；
 *  - console 镜像门槛：consoleMinSeverity（默认 'warn'）以下的级别不镜像；
 *    warn/error/fatal 分别镜像 console.warn/error/error，前缀 `[诊断:模块]`；
 *  - sink 门槛：sinkMinSeverity（默认 'debug'）以下不进 sink；sink.accept 同步入队、绝不 await
 *    （3D 渲染路径不等网络）。
 *
 * 同时服务 admin SPA 与壳内 3D 大屏两条构建链：本模块零运行时依赖，只 import 契约类型。
 */
import {
  DIAGNOSTICS_SCHEMA_VERSION,
  type DiagnosticsClientSurface,
  type DiagnosticsEvent,
  type DiagnosticsModule,
  type DiagnosticsSeverity,
} from './types'

/** 诊断事件汇（同步入队语义：accept 返回即入队完成，实现内禁止 await 网络）。 */
export interface DiagnosticsSink {
  accept(event: DiagnosticsEvent): void
}

/** createLogger 入参（全部缺省值见各字段注释）。 */
export interface CreateLoggerOptions {
  /** 模块枚举（F8 命名口径）。 */
  module: DiagnosticsModule
  /** 事件产生面：admin SPA / 壳内 3D 大屏。 */
  clientSurface: DiagnosticsClientSurface
  /** 启动批次 ID（页面每次加载自生成，与服务端不共享）。 */
  runId: string
  /** 事件汇（如 createRestReporter 的 sink）；缺省不外发。 */
  sink?: DiagnosticsSink
  /** console 镜像门槛，默认 'warn'（以下的级别不镜像 console）。 */
  consoleMinSeverity?: DiagnosticsSeverity
  /** sink 门槛，默认 'debug'（以下的级别不进 sink）。 */
  sinkMinSeverity?: DiagnosticsSeverity
  /** 环形缓冲容量，默认 500（超容量逐出最老事件）。 */
  bufferSize?: number
  /** 前端构建标识（两条构建链各自的 buildId）。 */
  buildId?: string
  /** 环境标识（正式/旁路隔离）。 */
  environment?: string
  /** 产生事件的插件/域名（如 twin-feature-meshes），child() 可覆盖。 */
  plugin?: string
}

/** 诊断 logger 门面。 */
export interface DiagnosticsLogger {
  debug(eventName: string, message: string, extra?: Partial<DiagnosticsEvent>): void
  info(eventName: string, message: string, extra?: Partial<DiagnosticsEvent>): void
  warn(eventName: string, message: string, extra?: Partial<DiagnosticsEvent>): void
  error(eventName: string, message: string, extra?: Partial<DiagnosticsEvent>): void
  fatal(eventName: string, message: string, extra?: Partial<DiagnosticsEvent>): void
  /** 当前环形缓冲快照（旧→新；全量收，与 console/sink 门槛无关）。 */
  buffer(): readonly DiagnosticsEvent[]
  /** 派生 logger：继承模块/产生面/runId/sink 与各门槛，仅覆盖 plugin（共享同一环形缓冲）。 */
  child(plugin: string): DiagnosticsLogger
}

const DEFAULT_CONSOLE_MIN_SEVERITY: DiagnosticsSeverity = 'warn'
const DEFAULT_SINK_MIN_SEVERITY: DiagnosticsSeverity = 'debug'
const DEFAULT_BUFFER_SIZE = 500

/** 级别序（值越大越严重），用于门槛比较。 */
const SEVERITY_RANK: Record<DiagnosticsSeverity, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  fatal: 4,
}

function severityRank(severity: DiagnosticsSeverity): number {
  return SEVERITY_RANK[severity]
}

/**
 * 事件 ID：crypto.randomUUID()（仓库验证过 jsdom 与现代浏览器均可用）。
 * 回退（独立复审 2026-10-02 H2）：非 secure context（http:// 局域网 IP 访问）下
 * randomUUID 为 undefined——回退组合 ID，采集不因环境缺 API 而静默失效。
 */
function newEventId(): string {
  const uuid = typeof crypto !== 'undefined' ? crypto.randomUUID?.() : undefined
  if (typeof uuid === 'string' && uuid.length > 0) return uuid
  return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * 防环防线①：模块加载时保存的原始 console 引用。
 * mirrorToConsole 一律经本引用调用，不直接摸全局 console 标识符——console 桥
 * （capture.ts installConsoleBridge）后装时整体替换全局 console 对象，本模块的镜像
 * 输出仍走加载时的旧引用，桥包不到 logger 的镜像输出，镜像→桥→再镜像的死循环
 * 在此被切断；若仅替换 console 对象属性（如测试 spy），该场景由 capture.ts 的
 * 再入守卫（防线②）兜底。
 */
const rawConsole = console

/** console 镜像分发（warn/error/fatal 镜像口径为冻结规格；debug/info 按同名方法自然映射）。 */
function mirrorToConsole(severity: DiagnosticsSeverity, line: string): void {
  if (severity === 'warn') {
    rawConsole.warn(line)
  } else if (severity === 'error' || severity === 'fatal') {
    rawConsole.error(line)
  } else if (severity === 'info') {
    rawConsole.info(line)
  } else {
    rawConsole.debug(line)
  }
}

/** 容量类入参归一：非法值回退缺省，且至少 1（防御 0/负数/NaN 导致缓冲失效）。 */
function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

/** 已解析的 logger 配置（createLogger 与 child 共用）。 */
interface ResolvedLoggerConfig {
  module: DiagnosticsModule
  clientSurface: DiagnosticsClientSurface
  runId: string
  sink?: DiagnosticsSink
  consoleMinSeverity: DiagnosticsSeverity
  sinkMinSeverity: DiagnosticsSeverity
  bufferSize: number
  buildId?: string
  environment?: string
  plugin?: string
}

function resolveConfig(options: CreateLoggerOptions): ResolvedLoggerConfig {
  return {
    module: options.module,
    clientSurface: options.clientSurface,
    runId: options.runId,
    sink: options.sink,
    consoleMinSeverity: options.consoleMinSeverity ?? DEFAULT_CONSOLE_MIN_SEVERITY,
    sinkMinSeverity: options.sinkMinSeverity ?? DEFAULT_SINK_MIN_SEVERITY,
    bufferSize: normalizePositiveInt(options.bufferSize, DEFAULT_BUFFER_SIZE),
    buildId: options.buildId,
    environment: options.environment,
    plugin: options.plugin,
  }
}

function createLoggerWithConfig(
  config: ResolvedLoggerConfig,
  ring: DiagnosticsEvent[],
): DiagnosticsLogger {
  const emit = (
    severity: DiagnosticsSeverity,
    eventName: string,
    message: string,
    extra?: Partial<DiagnosticsEvent>,
  ): void => {
    // extra 直接展开进事件；其后重申三个核心字段，保证 eventName/message/severity 不被覆盖。
    const event: DiagnosticsEvent = {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      eventId: newEventId(),
      occurredAt: new Date().toISOString(),
      runId: config.runId,
      module: config.module,
      clientSurface: config.clientSurface,
      ...(config.plugin !== undefined ? { plugin: config.plugin } : {}),
      ...(config.buildId !== undefined ? { buildId: config.buildId } : {}),
      ...(config.environment !== undefined ? { environment: config.environment } : {}),
      ...extra,
      eventName,
      message,
      severity,
    }
    // 环形缓冲全量收：任何级别都进缓冲，超容量逐出最老。
    ring.push(event)
    while (ring.length > config.bufferSize) {
      ring.shift()
    }
    if (severityRank(severity) >= severityRank(config.consoleMinSeverity)) {
      mirrorToConsole(severity, `[诊断:${config.module}] ${message}`)
    }
    if (config.sink && severityRank(severity) >= severityRank(config.sinkMinSeverity)) {
      config.sink.accept(event)
    }
  }

  return {
    debug: (eventName, message, extra) => emit('debug', eventName, message, extra),
    info: (eventName, message, extra) => emit('info', eventName, message, extra),
    warn: (eventName, message, extra) => emit('warn', eventName, message, extra),
    error: (eventName, message, extra) => emit('error', eventName, message, extra),
    fatal: (eventName, message, extra) => emit('fatal', eventName, message, extra),
    buffer: () => ring.slice(),
    child: (plugin: string) => createLoggerWithConfig({ ...config, plugin }, ring),
  }
}

/** 创建诊断 logger（本实例树独享一个环形缓冲，child 与父共享）。 */
export function createLogger(options: CreateLoggerOptions): DiagnosticsLogger {
  return createLoggerWithConfig(resolveConfig(options), [])
}

/**
 * 壳级 logger 注册器（模块级单例）。
 *
 * 单例粒度理由：每个客户端表面（admin SPA / 壳内 3D 大屏）只在启动时装配一个壳 logger，
 * 与 installGlobalErrorCapture / installConsoleBridge 同族——全局安装一次、卸载成对；
 * scene-runtime 深层组件经 getShellLogger() 取用，避免 logger 实例逐层透传。
 * 请求级上下文（requestId 等关联字段）不得依赖它：那是事件级 extra 的职责，
 * 注册器只解决「拿到正确表面的 logger」，不承载任何请求语义。
 */
let shellLogger: DiagnosticsLogger | null = null

/** 注册（或以 null 注销）壳级 logger；重复注册以最后一次为准。 */
export function registerShellLogger(logger: DiagnosticsLogger | null): void {
  shellLogger = logger
}

/** 取当前壳级 logger；未注册时返回 null，调用方须自行降级，不得假设非空。 */
export function getShellLogger(): DiagnosticsLogger | null {
  return shellLogger
}
