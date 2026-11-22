/**
 * 统一诊断采集 SDK——全局错误捕获（前端对齐契约 frontend/src/shared/diagnostics/types.ts）。
 *
 * 职责（冻结规格）：
 *  - installGlobalErrorCapture：监听 window 'error'（browser.unhandled）与
 *    'unhandledrejection'（browser.rejection），均标 handled:false；返回卸载函数；
 *    其中资源加载错误（无 error 对象、target 为资源元素）走 browser.resource-error（warn 级）；
 *  - installConsoleBridge：包装 console.warn/error 镜像进 logger（先原始后镜像，原控制台
 *    行为逐字不变），覆盖大屏存量 console 调用的采集兜底；与 logger.ts 的原始 console
 *    引用（防线①）+ 本文件再入守卫（防线②）共同防「镜像→桥→再镜像」死循环；
 *  - reportErrorBoundary：React 错误边界采集（react.error.boundary，handled:true，
 *    携带 stack 与 componentStack）；
 *  - createQueryCacheLoggerBridge：React Query 缓存/变更失败桥（@tanstack/react-query
 *    只用 import type，不引入运行时依赖）。
 */
import type { Mutation, MutationFunctionContext, Query } from '@tanstack/react-query'
import type { DiagnosticsLogger } from './logger'
import type { DiagnosticsEvent } from './types'

/** 只保留 HTTP(S) 地址及路径；不可解析或不受支持协议不输出原始值。 */
function safeResourceAddress(value: unknown, base: string): string {
  if (typeof value !== 'string' || value.length === 0) return '未知地址'
  try {
    const parsed = new URL(value, base)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '未知地址'
    const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')
    return isAbsolute ? `${parsed.protocol}//${parsed.host}${parsed.pathname}` : parsed.pathname
  } catch {
    return '未知地址'
  }
}

/**
 * 安装全局错误捕获。win 缺省用全局 window（SSR/非 DOM 环境降级为 no-op 卸载函数）。
 * 采集级别固定 error；事件名 browser.unhandled / browser.rejection；一律 handled:false。
 * 另含资源加载错误分支（browser.resource-error，warn 级）：不带 error 对象、
 * target 为资源元素（非窗口）的 error 事件（GLB/纹理/脚本等加载失败的兜底捕获）。
 */
export function installGlobalErrorCapture(options: {
  logger: DiagnosticsLogger
  win?: Window
}): () => void {
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined)
  if (!win) return () => {}

  const onError = (event: ErrorEvent): void => {
    const error = event.error
    const source = event.target
    // 「target 是窗口」判定：真实浏览器中窗口错误事件的 target === window；jsdom 测试环境
    // 派发到 window 的事件 target 是内部对象、与全局 window 引用不等，用 window 自引用
    // 特征（window.window === window）兜底，防止窗口错误被误判为资源错误。
    const sourceIsWindow =
      source === win || (source as { window?: unknown } | null)?.window === source
    if (error == null && source != null && !sourceIsWindow) {
      // 资源加载错误分支：资源元素（img/script/link 等）触发的 error 事件不带 error 对象
      const element = source as { src?: string; href?: string; localName?: string }
      options.logger.warn(
        'browser.resource-error',
        `${element.localName ?? 'resource'} 加载失败: ${safeResourceAddress(element.src ?? element.href, win.location.href)}`,
        { handled: false },
      )
      return
    }
    if (error instanceof Error) {
      options.logger.error('browser.unhandled', error.message, {
        stack: error.stack,
        exceptionType: error.name,
        handled: false,
      })
      return
    }
    // 无 error 对象（或非 Error 实例）：仅 message，不编造堆栈
    options.logger.error('browser.unhandled', event.message || String(error ?? '未知错误'), {
      handled: false,
    })
  }

  const onRejection = (event: PromiseRejectionEvent): void => {
    const reason: unknown = event.reason
    if (reason instanceof Error) {
      options.logger.error('browser.rejection', reason.message, {
        stack: reason.stack,
        exceptionType: reason.name,
        handled: false,
      })
      return
    }
    options.logger.error('browser.rejection', String(reason), { handled: false })
  }

  win.addEventListener('error', onError, true)
  win.addEventListener('unhandledrejection', onRejection)
  return () => {
    win.removeEventListener('error', onError, true)
    win.removeEventListener('unhandledrejection', onRejection)
  }
}

/**
 * console 桥镜像消息长度上界：单条 console 输出（如超大对象转储）序列化后截到该长度，
 * 防止桥镜像的无界 message 撑爆环形缓冲与上报队列。
 */
const CONSOLE_BRIDGE_MESSAGE_MAX_LENGTH = 2000

/**
 * 防环防线②：桥执行期间的同步再入守卫。桥包装函数触发 logger 镜像（logger 内部又调
 * console.warn/error）时，若该调用同步再进桥，只透传原始输出、不再镜像——与 logger.ts
 * 的原始 console 引用（防线①）构成双防线，缺一即环：logger.error → 镜像 console.error →
 * 桥捕获 → logger.error → 死循环撑爆队列。
 */
let inConsoleBridge = false

/** 模块级已装标志：console 全局对象只包一层，重复安装返回 no-op 卸载、原样保留第一层。 */
let consoleBridgeInstalled = false

/** 单参类型名（attributes.argTypes 用）：对象/函数取构造器名（如 Error/Object），原始值取 typeof。 */
function consoleArgTypeName(value: unknown): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'object' || kind === 'function') {
    return (value as { constructor?: { name?: string } }).constructor?.name ?? kind
  }
  return kind
}

/** 桥镜像单参序列化：字符串原样（对齐 console 显示语义），其余走 safeSerialize（循环引用兜底）。 */
function serializeConsoleArg(arg: unknown): string {
  return typeof arg === 'string' ? arg : safeSerialize(arg)
}

/** 桥镜像消息：参数序列化后以空格拼接（对齐 console 多参语义），截到上界。 */
function serializeConsoleArgs(args: readonly unknown[]): string {
  const message = args.map(serializeConsoleArg).join(' ')
  return message.length > CONSOLE_BRIDGE_MESSAGE_MAX_LENGTH
    ? message.slice(0, CONSOLE_BRIDGE_MESSAGE_MAX_LENGTH)
    : message
}

/**
 * 安装 console 桥：包装 console.warn 与 console.error——先调用原始函数（原控制台行为
 * 逐字不变），再镜像进 logger（eventName 'console.warn'/'console.error'、severity 对应，
 * attributes 记 argsCount 与每参类型名数组）；返回卸载函数（还原两个原始函数）。
 *
 * 安装方式为整体替换全局 console 对象（桥对象以原 console 为原型、warn/error 为包装，
 * 其余方法沿原型链透传）：logger.ts 在模块加载时保存的旧 console 引用不受影响，其镜像
 * 输出绕开本桥（防线①）；包装内另有再入守卫（防线②）兜底防环。
 * 重复安装防御：模块级已装标志，重复调用返回 no-op 卸载，console 原样保留第一层包装。
 */
export function installConsoleBridge(options: { logger: DiagnosticsLogger }): () => void {
  if (consoleBridgeInstalled || typeof console === 'undefined') return () => {}
  consoleBridgeInstalled = true
  const logger = options.logger
  const originalConsole = console
  const originalWarn = originalConsole.warn
  const originalError = originalConsole.error

  const mirrorToLogger = (
    eventName: 'console.warn' | 'console.error',
    severity: 'warn' | 'error',
    args: readonly unknown[],
  ): void => {
    logger[severity](eventName, serializeConsoleArgs(args), {
      attributes: {
        argsCount: args.length,
        argTypes: args.map(consoleArgTypeName),
      },
    })
  }

  const wrap =
    (
      original: (...args: unknown[]) => void,
      eventName: 'console.warn' | 'console.error',
      severity: 'warn' | 'error',
    ): ((...args: unknown[]) => void) =>
    (...args: unknown[]): void => {
      if (inConsoleBridge) {
        // 防线②：桥触发的 logger 镜像同步再进桥——只透传原始输出，不再镜像
        original.apply(originalConsole, args)
        return
      }
      inConsoleBridge = true
      try {
        // 先原始后镜像：原控制台行为逐字不变；镜像经 logger（其 mirrorToConsole 走
        // 模块加载时的旧 console 引用，防线①）→ 正常时序下不再落回本桥
        original.apply(originalConsole, args)
        mirrorToLogger(eventName, severity, args)
      } finally {
        inConsoleBridge = false
      }
    }

  const bridgedConsole = Object.create(originalConsole) as Console
  bridgedConsole.warn = wrap(originalWarn, 'console.warn', 'warn')
  bridgedConsole.error = wrap(originalError, 'console.error', 'error')
  globalThis.console = bridgedConsole
  return () => {
    globalThis.console = originalConsole
    consoleBridgeInstalled = false
  }
}

/**
 * React 错误边界采集：eventName react.error.boundary、handled:true，携带 stack 与
 * componentStack；extra 供调用方补充场景上下文（如 containerId/viewportId）。
 */
export function reportErrorBoundary(
  error: Error,
  errorInfo: { componentStack?: string | null },
  logger: DiagnosticsLogger,
  extra?: Partial<DiagnosticsEvent>,
): void {
  logger.error('react.error.boundary', error.message, {
    stack: error.stack,
    componentStack: errorInfo.componentStack ?? undefined,
    exceptionType: error.name,
    handled: true,
    ...extra,
  })
}

/** JSON 安全序列化：循环引用等 stringify 抛错时退回 String()，不让采集本身成为新故障源。 */
function safeSerialize(value: unknown): string {
  try {
    // JSON.stringify 对 Symbol/function/顶层 undefined 返回 undefined（不抛错不进 catch）——
    // 兜类型名描述，不静默退化成空串（独立复审 2026-10-03：console.warn(fn) 的镜像 message 曾为 ''）
    const serialized = JSON.stringify(value ?? null)
    return serialized ?? describeValueKind(value)
  } catch {
    return String(value)
  }
}

/** 类型名描述（Symbol('x') → 'Symbol'，具体函数名可用时带上）。 */
function describeValueKind(value: unknown): string {
  if (typeof value === 'symbol') return 'Symbol'
  if (typeof value === 'function') {
    const name = (value as { name?: string }).name
    return typeof name === 'string' && name.length > 0 ? `Function(${name})` : 'Function(anonymous)'
  }
  return String(value)
}

/** 从未知错误取人类可读摘要（Error 取 message，其余 String 化）。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** requestId 合法长度上界（与消费侧 requestJson 读 x-request-id 头同一口径：非空且 ≤128）。 */
const REQUEST_ID_MAX_LENGTH = 128

/**
 * 从未知错误提取 requestId（消费失败响应挂到 err 上的 x-request-id 值）：
 * string 且长度 1..128 才算合法；缺失/类型不符/空串/超界一律返回 undefined，不编造关联。
 */
function requestIdOf(error: unknown): string | undefined {
  const candidate = (error as { requestId?: unknown } | null | undefined)?.requestId
  if (typeof candidate !== 'string') return undefined
  return candidate.length >= 1 && candidate.length <= REQUEST_ID_MAX_LENGTH ? candidate : undefined
}

export interface QueryCacheLoggerBridge {
  /**
   * 展开进 new QueryCache(...) 的配置：查询失败 → react-query.query-failed。
   * 签名对齐官方 QueryCache onError（error: Error、query 泛型 error 位为 unknown——
   * 变型兼容：官方回调传入的 query 可直接赋给本签名；曾用 error 位 Error 的泛型
   * 导致 main.tsx 接线 tsc -b 两处 TS2322，2026-10-03 修正）。
   */
  queryCacheConfig: {
    onError: (error: Error, query: Query<unknown, unknown, unknown, readonly unknown[]>) => void
  }
  /**
   * 展开进 new MutationCache(...) 的配置：变更失败 → react-query.mutation-failed。
   * 五参形态对齐官方 MutationCache onError（context 位仅占位，实现不使用）。
   */
  mutationCacheConfig: {
    onError: (
      error: Error,
      variables: unknown,
      onMutateResult: unknown,
      mutation: Mutation<unknown, unknown, unknown, unknown>,
      context: MutationFunctionContext,
    ) => void
  }
}

/**
 * React Query 失败桥：onError 里把 queryHash / mutationKey（序列化）放进 attributes；
 * 错误对象携带合法 requestId（失败响应的 x-request-id 经请求层挂上）时作为事件 requestId
 * 传入 logger——同一次失败前后端两条事件可按该 ID 关联。类型只 import type，运行时零依赖。
 */
export function createQueryCacheLoggerBridge(logger: DiagnosticsLogger): QueryCacheLoggerBridge {
  return {
    queryCacheConfig: {
      onError: (error, query) => {
        const requestId = requestIdOf(error)
        logger.error('react-query.query-failed', errorMessage(error), {
          ...(requestId !== undefined ? { requestId } : {}),
          attributes: {
            queryHash: query.queryHash,
            ...(error instanceof Error ? { stack: error.stack } : {}),
          },
        })
      },
    },
    mutationCacheConfig: {
      onError: (error, _variables, _onMutateResult, mutation) => {
        const requestId = requestIdOf(error)
        logger.error('react-query.mutation-failed', errorMessage(error), {
          ...(requestId !== undefined ? { requestId } : {}),
          attributes: {
            mutationKey: safeSerialize(mutation.options?.mutationKey),
            ...(error instanceof Error ? { stack: error.stack } : {}),
          },
        })
      },
    },
  }
}
