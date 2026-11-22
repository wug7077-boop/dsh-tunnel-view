/**
 * 对象组**远程控制**跨端业务契约单源（SLAC-20261015 方案一 §4.1/§4.2）。
 *
 * 位置与归属：Admin「场景编排 → 对象组」按格远程控制大屏，传输**复用既有**命令通道
 * （`admin:command` → `dashboard:command` → `admin:command:ack`），不新增 WebSocket 服务、
 * 不新增事件名、不新增 REST 路由、不建数据库。本文件只放**两端共用的形状与严格解析**：
 *  - 执行端（大屏本格）：`parseObjectGroupControlRequest` 校验上行请求，非法一律**不补默认值**；
 *  - 控制端（Admin）：`parseObjectGroupControlReceipt` 只认**带协议附件**的回执，
 *    无附件的旧端 `unknown-action` 回执不得计入选定目标的失败。
 *
 * 为什么写进 `shared/types` 而不是两侧各写一份：载荷形状漂移是这一类跨窗口控制最常见的
 * 故障形态（本仓 P3 跨窗口联动同样把「构造/解析」收进单一模块，见
 * `scene-runtime/linkage/crossWindow.ts` 头注）。两侧只消费本文件的类型与解析器。
 *
 * ⚠️ 这不是官方 DSH 协议：`admin:command` / `dashboard:command` / `admin:command:ack` 三个
 * 事件与业务载荷均来自本仓实现（`dsh-plugin/src/infra/ws/index.ts` +
 * `frontend/src/shared/ws/events.ts`），官方文档未定义本业务 action。
 */

/** 协议版本（首版固定 1；本次不做版本协商——不认识即显式拒绝，不猜兼容） */
export const OBJECT_GROUP_CONTROL_PROTOCOL_VERSION = 1

/**
 * 本业务命令的 action 名（`AdminCommandPayload.action` 联合里的一个值）。
 * ⚠️ **不是**新事件名/新通道：与其余动作同事件、同 `commandId`、同回执台账。
 */
export const OBJECT_GROUP_CONTROL_ACTION = 'object-group-control'

/**
 * 可寻址目标 = **路由身份**。显示名可重复，路由身份不可省略：
 * 「第一个窗口」「同名 slot」「容器名」都不能定位一格。
 */
export interface ObjectGroupControlTarget {
  /** 窗口运行标识（每窗口一个，不落库；页面刷新即新标识） */
  windowSessionId: string
  /** 目标格（正式 slot id） */
  slotId: string
  /** 该格代次（换代即旧目标作废） */
  generation: number
  /** 布局 id（本格所在布局；诊断与显示用） */
  layoutId: string
  /** 容器 id（本格模板/容器；诊断与显示用） */
  containerId: string
}

/** 操作闭集：`discover`/`inspect` 只读；`hide`/`show`/`clear` 写（本格显隐） */
export type ObjectGroupControlOperation =
  'discover' | 'inspect' | 'hide' | 'show' | 'highlight' | 'clear' | 'locate'

export type ObjectGroupControlRequest =
  | {
      protocolVersion: number
      operation: 'discover'
    }
  | {
      protocolVersion: number
      operation: 'inspect'
      target: ObjectGroupControlTarget
      groupId: number
    }
  | {
      protocolVersion: number
      operation: 'hide' | 'show' | 'highlight' | 'clear' | 'locate'
      target: ObjectGroupControlTarget
      groupId: number
      /** 控制端上次读到的该组控制修订；陈旧值必须被拒绝（两管理员并发不静默互相覆盖） */
      expectedControlRevision: number
      membershipMode?: 'legacy' | 'snapshot'
    }

/**
 * 附件 `outcome` 闭集（首版）。外层 `accepted/executed/failed` **不扩展**：
 * 只读请求完成用 `executed`；写动作只有**实际效果确认后**才 `executed`，
 * `partial/pending/rejected/failed` 走外层 `failed` 并保留结构化 outcome。
 */
export const OBJECT_GROUP_CONTROL_OUTCOMES = [
  'discovered',
  'inspected',
  'applied',
  'cleared',
  'located',
  'partial',
  'pending',
  'rejected',
  'failed',
] as const
export type ObjectGroupControlOutcome = (typeof OBJECT_GROUP_CONTROL_OUTCOMES)[number]

/** 执行端结构化诊断码闭集（不解析自然语言文案；未知码保留原文但不入闭集判定） */
export const OBJECT_GROUP_CONTROL_CODES = [
  'protocol-version-unsupported',
  'payload-invalid',
  'target-generation-mismatch',
  'target-not-ready',
  'command-id-reused',
  'control-revision-conflict',
  'inspect-failed',
  'apply-failed',
  'clear-unconfirmed',
  'no-locatable-target',
  'locate-failed',
  'action-unsupported',
  'landing-ack-unconfirmed',
] as const
export type ObjectGroupControlCode = (typeof OBJECT_GROUP_CONTROL_CODES)[number]

/** 支持的动作声明（首版闭集；旧端无此字段 ⇒ 不当作支持） */
export const OBJECT_GROUP_CONTROL_SUPPORTED_ACTIONS: readonly ObjectGroupControlOperation[] = [
  'inspect',
  'hide',
  'show',
  'highlight',
  'clear',
  'locate',
]

/** 在线目标描述（`discover` 回执逐项给出；显示标签可重复，身份四元组不可省略） */
export interface ObjectGroupControlTargetDescriptor {
  target: ObjectGroupControlTarget
  /** 显示标签（布局/容器/格名组合；**只作显示**，不参与路由） */
  label: string
  /** 容器显示名（缺省 ⇒ 不显示，不猜） */
  containerName?: string
  /**
   * 是否可选：本格执行端挂载且具备**唯一 G5 会话**（真正能应用显隐）。
   * `false` 的目标仍**列出**（用户需要看到「窗口在线但本格不可执行」），但控制端不得选中执行。
   */
  ready: boolean
  supportedActions: ObjectGroupControlOperation[]
  /** 该目标当前组控制修订的上界（定向写以 inspect 回执的**逐组**修订为准） */
  controlRevision: number
}

/** 业务匹配数与本格挂载/可执行数**分开**返回（不混为一谈） */
export interface ObjectGroupControlCounts {
  /** 业务匹配数（服务端求值） */
  business: number
  /** 本格挂载数 */
  mounted: number
  /** 本格可执行数 */
  applicable: number
  unmounted?: number
  noCapability?: number
  noPermission?: number
}

/** 回执附件（`admin:command:ack` 的增量可选字段 `objectGroupControl`） */
export interface ObjectGroupControlReceipt {
  protocolVersion: number
  operation: ObjectGroupControlOperation
  outcome: ObjectGroupControlOutcome
  /** 定向回执：被寻址目标的**完整回显**（含代次；`discover` 回执不带） */
  target?: ObjectGroupControlTarget
  /** `discover` 回执：本窗口在线目标描述（一个窗口一条回执） */
  targets?: ObjectGroupControlTargetDescriptor[]
  groupId?: number
  /** 执行完的该组控制修订（不可用时为 0，字段不省略） */
  controlRevision: number
  counts?: ObjectGroupControlCounts
  appliedTargetKeys?: string[]
  suppressed?: Array<{ targetKey: string; hiddenBy: string[] }>
  code?: string
  message?: string
}

/* ─────────────────────────── 严格解析（不补默认值） ─────────────────────────── */

export type ObjectGroupControlParseResult =
  | { ok: true; request: ObjectGroupControlRequest }
  | { ok: false; code: 'protocol-version-unsupported' | 'payload-invalid'; message: string }

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 目标四元组严格校验：窗口/格/布局/容器为非空字符串，代次为正整数 */
export function parseObjectGroupControlTarget(raw: unknown): ObjectGroupControlTarget | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  if (!nonEmptyString(row.windowSessionId)) return null
  if (!nonEmptyString(row.slotId)) return null
  if (!nonEmptyString(row.layoutId)) return null
  if (!nonEmptyString(row.containerId)) return null
  if (typeof row.generation !== 'number' || !Number.isSafeInteger(row.generation)) return null
  if (row.generation <= 0) return null
  return {
    windowSessionId: row.windowSessionId,
    slotId: row.slotId,
    generation: row.generation,
    layoutId: row.layoutId,
    containerId: row.containerId,
  }
}

/** 目标身份全等（不含显示名；缺任一字段即不等） */
export function sameObjectGroupControlTarget(
  a: ObjectGroupControlTarget | null | undefined,
  b: ObjectGroupControlTarget | null | undefined,
): boolean {
  if (!a || !b) return false
  return (
    a.windowSessionId === b.windowSessionId &&
    a.slotId === b.slotId &&
    a.generation === b.generation &&
    a.layoutId === b.layoutId &&
    a.containerId === b.containerId
  )
}

function positiveGroupId(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return null
  return raw
}

function nonNegativeInteger(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return null
  return raw
}

/**
 * 上行请求严格解析（执行端入口）。
 *
 * - 非对象 / 缺 `protocolVersion` / `operation` 不在闭集 / 字段类型非法 / 缺必填目标或组 id
 *   ⇒ `payload-invalid`（**不补默认值**：没有「默认目标」这种概念，猜目标就是错格执行）；
 * - `protocolVersion` 是数字但 ≠ 本位版本 ⇒ `protocol-version-unsupported`（新版控制端 → 旧执行端时
 *   必须显式拒绝，绝不按旧语义静默执行）。
 */
export function parseObjectGroupControlRequest(raw: unknown): ObjectGroupControlParseResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'payload-invalid', message: '对象组控制载荷缺失或不是对象' }
  }
  const row = raw as Record<string, unknown>
  if (typeof row.protocolVersion !== 'number' || !Number.isSafeInteger(row.protocolVersion)) {
    return { ok: false, code: 'payload-invalid', message: '协议版本缺失或非法' }
  }
  if (row.protocolVersion !== OBJECT_GROUP_CONTROL_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'protocol-version-unsupported',
      message: `不支持的协议版本 ${row.protocolVersion}（本位支持 ${OBJECT_GROUP_CONTROL_PROTOCOL_VERSION}）`,
    }
  }
  const operation = row.operation
  if (operation === 'discover') {
    return { ok: true, request: { protocolVersion: row.protocolVersion, operation: 'discover' } }
  }
  if (
    operation !== 'inspect' &&
    operation !== 'hide' &&
    operation !== 'show' &&
    operation !== 'highlight' &&
    operation !== 'clear' &&
    operation !== 'locate'
  ) {
    return { ok: false, code: 'payload-invalid', message: '未知的对象组控制操作' }
  }
  const target = parseObjectGroupControlTarget(row.target)
  if (target === null) {
    return { ok: false, code: 'payload-invalid', message: '目标身份不完整或非法（四元组必填）' }
  }
  const groupId = positiveGroupId(row.groupId)
  if (groupId === null) {
    return { ok: false, code: 'payload-invalid', message: '对象组 id 非法' }
  }
  if (operation === 'inspect') {
    return {
      ok: true,
      request: { protocolVersion: row.protocolVersion, operation, target, groupId },
    }
  }
  let membershipMode: 'legacy' | 'snapshot' | undefined
  if (row.membershipMode !== undefined) {
    if (row.membershipMode !== 'legacy' && row.membershipMode !== 'snapshot') {
      return { ok: false, code: 'payload-invalid', message: 'membershipMode 非法' }
    }
    membershipMode = row.membershipMode
  }
  const expected = nonNegativeInteger(row.expectedControlRevision)
  if (expected === null) {
    return { ok: false, code: 'payload-invalid', message: '期望控制修订非法' }
  }
  return {
    ok: true,
    request: {
      protocolVersion: row.protocolVersion,
      operation,
      target,
      groupId,
      expectedControlRevision: expected,
      ...(membershipMode !== undefined ? { membershipMode } : {}),
    },
  }
}

/**
 * 回执附件解析（控制端入口）：**只认带协议附件**的回执。
 * 返回 `null` ⇒ 该回执与本协议无关（旧端 `unknown-action`、相机回执、服务端 `accepted` 等），
 * 调用方**必须忽略**，不得计入「选定目标失败」。
 */
export function parseObjectGroupControlReceipt(raw: unknown): ObjectGroupControlReceipt | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  if (
    typeof row.protocolVersion !== 'number' ||
    row.protocolVersion !== OBJECT_GROUP_CONTROL_PROTOCOL_VERSION
  ) {
    return null
  }
  if (typeof row.operation !== 'string' || !isControlOperation(row.operation)) return null
  if (typeof row.outcome !== 'string' || !isControlOutcome(row.outcome)) return null
  const revision = nonNegativeInteger(row.controlRevision)
  if (revision === null) return null
  const receipt: ObjectGroupControlReceipt = {
    protocolVersion: row.protocolVersion,
    operation: row.operation,
    outcome: row.outcome,
    controlRevision: revision,
  }
  const target = parseObjectGroupControlTarget(row.target)
  if (target !== null) receipt.target = target
  if (Array.isArray(row.targets)) {
    const targets = row.targets
      .map(item => parseTargetDescriptor(item))
      .filter((item): item is ObjectGroupControlTargetDescriptor => item !== null)
    receipt.targets = targets
  }
  const groupId = positiveGroupId(row.groupId)
  if (groupId !== null) receipt.groupId = groupId
  if (row.counts !== null && typeof row.counts === 'object' && !Array.isArray(row.counts)) {
    const counts = row.counts as Record<string, unknown>
    const business = nonNegativeInteger(counts.business)
    const mounted = nonNegativeInteger(counts.mounted)
    const applicable = nonNegativeInteger(counts.applicable)
    if (business !== null && mounted !== null && applicable !== null) {
      receipt.counts = {
        business,
        mounted,
        applicable,
        ...(nonNegativeInteger(counts.unmounted) !== null
          ? { unmounted: counts.unmounted as number }
          : {}),
        ...(nonNegativeInteger(counts.noCapability) !== null
          ? { noCapability: counts.noCapability as number }
          : {}),
        ...(nonNegativeInteger(counts.noPermission) !== null
          ? { noPermission: counts.noPermission as number }
          : {}),
      }
    }
  }
  if (Array.isArray(row.appliedTargetKeys)) {
    receipt.appliedTargetKeys = row.appliedTargetKeys.filter(nonEmptyString)
  }
  if (Array.isArray(row.suppressed)) {
    receipt.suppressed = row.suppressed
      .map(item => {
        if (item === null || typeof item !== 'object') return null
        const entry = item as { targetKey?: unknown; hiddenBy?: unknown }
        if (!nonEmptyString(entry.targetKey) || !Array.isArray(entry.hiddenBy)) return null
        return { targetKey: entry.targetKey, hiddenBy: entry.hiddenBy.filter(nonEmptyString) }
      })
      .filter((item): item is { targetKey: string; hiddenBy: string[] } => item !== null)
  }
  if (nonEmptyString(row.code)) receipt.code = row.code
  if (nonEmptyString(row.message)) receipt.message = row.message
  return receipt
}

function isControlOperation(value: string): value is ObjectGroupControlOperation {
  return (
    value === 'discover' ||
    value === 'inspect' ||
    value === 'hide' ||
    value === 'show' ||
    value === 'highlight' ||
    value === 'clear' ||
    value === 'locate'
  )
}

function isControlOutcome(value: string): value is ObjectGroupControlOutcome {
  return (OBJECT_GROUP_CONTROL_OUTCOMES as readonly string[]).includes(value)
}

function parseTargetDescriptor(raw: unknown): ObjectGroupControlTargetDescriptor | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const target = parseObjectGroupControlTarget(row.target)
  if (target === null) return null
  if (!nonEmptyString(row.label)) return null
  if (typeof row.ready !== 'boolean') return null
  if (!Array.isArray(row.supportedActions)) return null
  const supported = row.supportedActions.filter(
    (item): item is ObjectGroupControlOperation =>
      typeof item === 'string' && isControlOperation(item),
  )
  const revision = nonNegativeInteger(row.controlRevision)
  if (revision === null) return null
  return {
    target,
    label: row.label,
    ...(nonEmptyString(row.containerName) ? { containerName: row.containerName } : {}),
    ready: row.ready,
    supportedActions: supported,
    controlRevision: revision,
  }
}

/** 出参：把附件挂到 `admin:command:ack` 载荷上（两侧共用，避免各写一份字段名） */
export function objectGroupControlAckAttachment(receipt: ObjectGroupControlReceipt): {
  objectGroupControl: ObjectGroupControlReceipt
} {
  return { objectGroupControl: receipt }
}
