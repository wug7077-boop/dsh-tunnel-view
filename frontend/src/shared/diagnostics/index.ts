/**
 * 统一诊断采集 SDK——公共 API 出口。
 *
 * 用法（admin SPA 与壳内 3D 大屏同构）：
 *   const reporter = createRestReporter({ url: '/ai-hub/api/diagnostics/ingest' })
 *   const logger = createLogger({ module: 'twin-platform', clientSurface: 'shell', runId, sink: reporter.sink })
 *   const uninstall = installGlobalErrorCapture({ logger })
 *   const uninstallBridge = installConsoleBridge({ logger })  // console.warn/error 镜像进 logger
 *   const uninstallUi = installUiFeedbackBridge({ logger })   // antd message/role=alert 界面提示进诊断
 *   registerShellLogger(logger) // 壳级注册：scene-runtime 深层组件经 getShellLogger() 取用
 *
 * 契约类型（DiagnosticsEvent 等）经本出口一并透出；服务端权威在
 * dsh-plugin/src/shared/diagnostics-contract.ts，双端字段改动须同步两份。
 */
export * from './types'
export * from './logger'
export * from './capture'
export * from './reporter'
export * from './uiFeedbackBridge'
