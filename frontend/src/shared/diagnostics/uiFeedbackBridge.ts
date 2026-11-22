/**
 * 统一诊断采集 SDK——UI 反馈面全局桥（antd message / role="alert"）。
 *
 * 解决的缺口类别（2026-10-04 采集面收口·第三类补全的推广）：**用户可见但诊断不可查**——
 * admin 216 处 `message.error/warning` 全局提示与 35 处 `role="alert"` 兜底条，此前只到
 * 用户眼前，不经 console/错误边界/React Query 钩子 ⇒ 三类捕获面全盲（与 mesh 目录降级
 * 消息同类，用户实证后立的口径：用户看得见的失败，诊断必须可查）。
 *
 * 机制（零侵入）：MutationObserver 监听 DOM——antd message 全局提示渲染到 `.ant-message-notice`
 * 节点（class 携带 -error/-warning 类型），`[role="alert"]` 是无障碍兜底条语义。两者出现即
 * 提取（类型, 文本）上报；info/success/loading 级不报（操作成功提示无诊断价值，防噪声）。
 *
 * 边界（诚实登记）：
 *  - 依赖 antd 的 DOM 类名约定（antd 大版本升级改类名 ⇒ 桥静默失效，退化 = 现状不采集，不倒退）；
 *  - 大屏自绘浮层（非 antd、非 role=alert）不在此桥覆盖面（大屏业务失败大多已走 console，桥另兜）。
 *
 * 旁路纪律：observer 回调与上报全程 try 静默；卸载函数还原（断开观察）。
 */
import type { DiagnosticsLogger } from './logger'

/** 同键（类型|文本）重报抑制窗口：30s 内同提示只报一次（防动画重渲染/列表批量刷屏）。 */
const DEDUP_WINDOW_MS = 30_000
/** 去重表有界上限（超出整体清空——长会话不无界增长；代价是清空后可能重报一次）。 */
const DEDUP_MAX_KEYS = 256
/** 单条上报文本上界（提示文案截断；完整语义保留在前 500 字符）。 */
const TEXT_MAX = 500

const dedup = new Map<string, number>()

function shouldReport(key: string, now: number): boolean {
  try {
    if (dedup.size > DEDUP_MAX_KEYS) dedup.clear()
    const last = dedup.get(key)
    if (last !== undefined && now - last < DEDUP_WINDOW_MS) return false
    dedup.set(key, now)
    return true
  } catch {
    return false
  }
}

/** antd message 类型 class → 是否值得上报（仅 error/warning；info/success/loading 无诊断价值）。 */
function severityOfNotice(className: string): 'error' | 'warning' | null {
  if (/(^|\s)ant-message-error(\s|$)/.test(className)) return 'error'
  if (/(^|\s)ant-message-warning(\s|$)/.test(className)) return 'warning'
  return null
}

export interface UiFeedbackBridgeOptions {
  logger: DiagnosticsLogger
  /** 观察根（缺省 document.body；测试可注入隔离容器）。 */
  root?: ParentNode
}

/**
 * 安装 UI 反馈面桥。返回卸载函数（断开观察、还原状态；重复安装安全——每次调用独立实例）。
 */
export function installUiFeedbackBridge(options: UiFeedbackBridgeOptions): () => void {
  const { logger } = options
  const root = options.root ?? (typeof document !== 'undefined' ? document.body : undefined)
  if (!root || typeof MutationObserver === 'undefined') return () => {}

  const report = (
    eventName: 'ui.feedback.message' | 'ui.feedback.alert',
    severity: 'error' | 'warning',
    text: string,
    channel: string,
  ): void => {
    try {
      const trimmed = text.trim().slice(0, TEXT_MAX)
      if (trimmed.length === 0) return
      const now = Date.now()
      if (!shouldReport(`${eventName}|${severity}|${trimmed}`, now)) return
      // logger 方法名是 warn（非 warning）
      const emit = severity === 'error' ? logger.error.bind(logger) : logger.warn.bind(logger)
      emit(eventName, trimmed, {
        handled: true,
        outcome: '已作为界面提示展示给用户（诊断侧补全排查上下文）',
        attributes: { uiChannel: channel },
      })
    } catch {
      // 诊断旁路自身失败必须静默
    }
  }

  const scan = (nodes: NodeList): void => {
    try {
      for (const node of Array.from(nodes)) {
        if (!(node instanceof Element)) continue
        // ① antd message 全局提示：notice 节点 class 携带类型
        const notices =
          node.matches?.('.ant-message-notice') === true
            ? [node]
            : (node.querySelectorAll?.('.ant-message-notice') ?? [])
        for (const notice of Array.from(notices)) {
          const severity = severityOfNotice(notice.className)
          if (severity === null) continue
          report('ui.feedback.message', severity, notice.textContent ?? '', 'antd-message')
        }
        // ② role="alert" 兜底条（无障碍语义 = 需要用户注意的失败/降级）
        const alerts =
          node.getAttribute?.('role') === 'alert'
            ? [node]
            : (node.querySelectorAll?.('[role="alert"]') ?? [])
        for (const alert of Array.from(alerts)) {
          report('ui.feedback.alert', 'warning', alert.textContent ?? '', 'role-alert')
        }
      }
    } catch {
      // 扫描失败静默（旁路纪律）
    }
  }

  const observer = new MutationObserver(mutations => {
    try {
      for (const mutation of mutations) {
        if (mutation.addedNodes.length > 0) scan(mutation.addedNodes)
      }
    } catch {
      // 回调自身失败静默
    }
  })
  try {
    observer.observe(root, { childList: true, subtree: true })
  } catch {
    return () => {}
  }
  return () => {
    try {
      observer.disconnect()
    } catch {
      // 静默
    }
  }
}
