import type { TagWithCount } from '@shared/types'
import { tagClassOf } from '@shared/utils/tag-class'
import type { AdminCommandPayload } from '@shared/ws/events'
import type { DisplayFocusReceipt, DisplayFocusRequest } from '@shared/api/user-cockpit-display'
import { entityKey } from './tagIdentity'

/**
 * §P1（方案 `2026-09-22-focus-from-tree-plan.md`）：**树上聚焦入口的目标引用口径**（纯函数层）。
 *
 * 为什么单独成模块：树行的「在大屏聚焦」只应产出**目标引用**（`kind` + 稳定 id + 身份加注），
 * 命令载荷与文案都由此派生 ⇒ 纯函数可逐值钉住，组件只做接线。
 *
 * 口径（三条铁律）：
 * 1. **`TargetKind` 闭集不变（五值）**：本层只产出 `space` / `segment` / `member` —— 对象节点/空间/
 *    分组一律走 `kind='space'`，其角色由 `nodeKind` **加注**表达（不是新 kind）；
 * 2. **段身份判据复用布局权威**：线 = **有布局行的线标签**（`segment-layout` 读面，与后端
 *    `linearLayouts`「有布局行」同源），段 = 该线的**直接子标签**且**不是组织节点**
 *    （`object`/`group` 不冒充段）—— 与后端「段候选 = 线性布局线标签的直接子标签」同构，
 *    本模块**不自建第二套段判据**（也不按名称/形状猜段）；布局权威缺席 ⇒ **不冒充段**（按 space 档）；
 * 3. **成员明细判据复用共享权威**（`@shared/utils/tag-class#tagClassOf`）：`isInstanceTag` /
 *    `metaModelInstance` 任一为真 ⇒ `kind='member'`。⚠️ 成员明细 ≠ **业务成员**
 *    （`AssemblyMember`，无坐标、不直接渲染）。
 *
 * ⚠️ `PL-08`：本层**只产目标引用**，绝不产相机帧（`position`/`target`/`up`/`distance` 由服务端
 * 生成）。两条下发路径都不含帧字段：
 * - {@link segmentCommandOf}：段身份走**既有 `focus-segment`**（四键身份载荷，本就不是帧）；
 * - {@link serverFocusBodyOf}：其余档走**服务端出帧** REST 面（admin → 服务端 → `dashboard:command`）。
 */

/** 树上入口可产出的目标 kind（`TargetKind` 的子集：帧类 `mesh`/`mileage` 不在树行入口） */
export type TreeFocusKind = 'space' | 'segment' | 'member'

/**
 * 身份加注闭集（取自读面 `tagClass` 口径；读面 `member-detail` 在本载荷里写作 `member`，
 * 与工作台词汇一致）。
 */
export const FOCUS_NODE_KINDS = ['space', 'group', 'object', 'member', 'unclassified'] as const
export type FocusNodeKind = (typeof FOCUS_NODE_KINDS)[number]

/**
 * 树上聚焦的稳定引用（`PL-01`：稳定 id；不含任何坐标/取景值）。
 *
 * 判别联合（t15）：**段档必带 `lineTagId`**（段身份的线标签 = 该段的组织父级，标签树权威），
 * 其余档给不给都行 ⇒ 类型层面就禁止「段档缺线 id」与「非段档被当段下发」。
 */
export type TreeFocusRef =
  | {
      kind: 'segment'
      /** 稳定身份 = 段标签 id（标签地址） */
      id: number
      /** 身份加注（读面 `tagClass` 口径；**不改变解析路径**，只用于回执与诊断分流） */
      nodeKind: FocusNodeKind
      /** 段身份的线标签 id（段档**必给**） */
      lineTagId: number
    }
  | {
      kind: 'space' | 'member'
      /** 稳定身份 = 标签 id（对象/空间/成员明细同口径：标签地址） */
      id: number
      nodeKind: FocusNodeKind
      lineTagId?: number
    }

/**
 * 「进入大屏」链路（**沿用既有入口**，与 `admin/components/Layout.tsx` 的顶栏「进入大屏」同一 URL）：
 * 未进入大屏时由调用方给出该链接，**不新开事件名**、不新开通道。
 */
export const SCREEN_ENTRY_HREF = '/?twin-open=1'

/** 布局行（`segment-layout` 读面的最小面）：有行即该线**有布局权威** */
export interface LayoutLineRow {
  lineTagId: number
}

/**
 * 线标签集合 = **有布局行**的线（与后端 `linearLayouts` 端口「语义 = 有布局行」同源；
 * 布局权威在独立域 `segment-layout`，本模块只消费其公开读面结果，不猜、不按 `nodeKind` 推断）。
 *
 * 2026-09-23：实现**上移**到 `@shared/utils/spaceAuthority`（大屏/控制面板的**线候选**判据与
 * 本模块的「段身份」判据同源 ⇒ 只留一处实现）；此处原样转出，既有导入面不变。
 */
export { layoutLineTagIdsOf } from '@shared/utils/spaceAuthority'

/** 身份加注：读面 `tagClass`（`member-detail`）⇒ 载荷词汇 `member`；其余原样 */
export function focusNodeKindOf(tag: TagWithCount): FocusNodeKind {
  const cls = tagClassOf(tag)
  return cls === 'member-detail' ? 'member' : cls
}

/**
 * 树行 → 目标引用：
 * - 成员明细（实例身份）⇒ `kind='member'`；
 * - **段标签**（父级是「有布局行」的线标签，且自身不是组织节点 `object`/`group`）
 *   ⇒ `kind='segment'` + `lineTagId`；
 * - 其余（对象/空间/分组/未分类）⇒ `kind='space'` + `nodeKind` 加注。
 */
export function focusRefOf(tag: TagWithCount, layoutLineTagIds: ReadonlySet<number>): TreeFocusRef {
  const nodeKind = focusNodeKindOf(tag)
  if (nodeKind === 'member') return { kind: 'member', id: tag.id, nodeKind }
  const isSegment =
    tag.parentId !== null &&
    layoutLineTagIds.has(tag.parentId) &&
    // 组织节点（对象/分组）**不冒充段**：它们挂在线上也只是组织归属，不是段身份
    nodeKind !== 'object' &&
    nodeKind !== 'group'
  if (isSegment) return { kind: 'segment', id: tag.id, nodeKind, lineTagId: tag.parentId! }
  return { kind: 'space', id: tag.id, nodeKind }
}

/**
 * **段档**树行 → 既有命令面载荷（`focus-segment`，四键、无附加帧字段）。
 *
 * 为什么段档不经服务端出帧（t15 分工，非回退）：段聚焦的载荷是**身份 + 取景规则值**（无相机帧），
 * 树侧已持有全部权威值（段标签 id / 段名 / 线标签 id / 身份键 `tag:<id>`），既有 `focus-segment`
 * 路径端到端可用 ⇒ **逐值不变**（零回归）。对象 / 成员明细 / 空间档则走
 * {@link serverFocusBodyOf} 的**服务端出帧**面（客户端要求完整帧，PL-08 禁调用方自算）。
 *
 * 与既有生产者（`uc_display_chainage_focus` / 驾驶舱 `focusSegmentPayloadOf`）逐值同形。
 */
export function segmentCommandOf(
  ref: Extract<TreeFocusRef, { kind: 'segment' }>,
  tag: TagWithCount,
): AdminCommandPayload {
  return {
    action: 'focus-segment',
    data: {
      segmentTagId: ref.id,
      segmentName: tag.name,
      lineTagId: ref.lineTagId ?? null,
      // 身份键 `tag:<段标签 id>`：与读面候选 id 同形（`@shared/utils/spaceAuthority` 同口径），
      // 由本域既有 `entityKey` 生成，不另写字符串模板
      identity: entityKey('tag', ref.id),
    },
  }
}

/**
 * **非段档**树行 → 服务端出帧面的请求体（`POST /user-cockpit/api/display/target-focus`）。
 *
 * 只递**稳定引用 + 身份加注 + 请求 id**：帧、取景值、容器归属一律不在前端产生（`PL-08`）。
 * `requestId` 由调用方生成 = 服务端广播的 `commandId` ⇒ 客户端 `admin:command:ack` 可按同 id 对账
 * （本页据此把「已广播」升级为「已落位 / 拒绝 / 未回执」）。
 */
export function serverFocusBodyOf(ref: TreeFocusRef, requestId: string): DisplayFocusRequest {
  // 段档不走本面：调用方必须先按 kind 分派（`segmentCommandOf`）—— 这里不静默降级成 space 档
  if (ref.kind === 'segment') {
    throw new Error('段档不走服务端出帧面（应经 segmentCommandOf 下发既有 focus-segment）')
  }
  return {
    targetRef: {
      kind: ref.kind,
      id: ref.id,
      ...(ref.lineTagId !== undefined ? { lineTagId: ref.lineTagId } : {}),
      nodeKind: ref.nodeKind,
    },
    requestId,
  }
}

/** 落点性质两态（+ 未声明）：`anchorKind` 是**服务端**给出的几何/回退判据 */
export type FocusLandingKind = 'geometry-center' | 'positioning-fallback' | 'unknown'

/** 服务端回执 → 落点性质两态（**不给键 ⇒ `unknown`**，不猜成几何中心） */
export function landingKindOf(receipt: DisplayFocusReceipt): FocusLandingKind {
  if (receipt.anchorKind === 'geometry') return 'geometry-center'
  if (receipt.anchorKind === 'positioning') return 'positioning-fallback'
  return 'unknown'
}

/** 两态的可读文案（与 `anchorKind` 一一对应；`unknown` 明说不可判定） */
export const FOCUS_LANDING_TEXT: Record<FocusLandingKind, string> = {
  'geometry-center': '落点 = 网格几何中心',
  'positioning-fallback': '几何不可得 ⇒ 已回退参考点（大致位置）',
  unknown: '落点性质不可判定（服务端未给 anchorKind）',
}

/**
 * 目标引用的**可读文本**（诊断/提示用；与读面候选 id 同形，便于人工对账与复制到驾驶舱）。
 * 例：`{kind:'member', id:8034, nodeKind:'member'}`。
 */
export function focusRefText(ref: TreeFocusRef): string {
  const parts = [`kind:'${ref.kind}'`, `id:${ref.id}`, `nodeKind:'${ref.nodeKind}'`]
  if (ref.lineTagId !== undefined) parts.push(`lineTagId:${ref.lineTagId}`)
  return `{${parts.join(', ')}}`
}

/** 聚焦请求的下发结果（`null` = 大屏未连接，未下发任何命令） */
export interface ScreenFocusResult {
  status: 'executed' | 'failed' | 'timeout'
  code?: string
  error?: string
}

/**
 * **段档**下发结果的诚实反馈（两态 + 未连接/未回执各自可辨；**不宣称"已聚焦"**）：
 * - 未连接（`null`）⇒ 显式给出既有「进入大屏」链路，不静默失败；
 * - `accepted`/`executed`/`failed`/`timeout` 各按其真实语义措辞（`executed` 才表示客户端落位结算）。
 */
export function focusFeedbackOf(
  result: ScreenFocusResult | null,
  ref: TreeFocusRef,
): { code: string; message: string } {
  const refText = focusRefText(ref)
  if (result === null) {
    return {
      code: 'screen-offline',
      message:
        `未下发聚焦命令：大屏未连接（WS 未就绪）。请先用既有「进入大屏」链路打开大屏（${SCREEN_ENTRY_HREF}），` +
        `再点本行聚焦（目标 ${refText}）`,
    }
  }
  if (result.status === 'failed') {
    return {
      code: result.code ?? 'focus-failed',
      message: `大屏拒绝落位：${result.code ?? '未知诊断'}（${result.error ?? '未给原因'}）`,
    }
  }
  if (result.status === 'executed') {
    return { code: 'focus-executed', message: `大屏已落位（executed）：${refText}` }
  }
  if (result.status === 'timeout') {
    return {
      code: 'focus-timeout',
      message: `大屏未回执（timeout，执行状态未知，不宣称已聚焦）：目标 ${refText}；请确认大屏已打开后重试`,
    }
  }
  return {
    code: 'focus-accepted',
    message: `已下发聚焦请求（accepted；是否落位由大屏回执，服务端不代其宣称）：目标 ${refText}`,
  }
}

/**
 * **非段档**服务端回执的诚实反馈（t15）：服务端已解析并**出帧广播**，落点两态可辨。
 * - 拒绝（`status='rejected'`）⇒ 原样透出**结构化诊断码**并明说**未广播**（不广播就是没动）；
 * - 接受 ⇒ 给出**落点性质**（几何中心 / 已回退参考点）+「是否落位由大屏回执」。
 */
export function serverFocusFeedbackOf(
  receipt: DisplayFocusReceipt,
  ref: TreeFocusRef,
): { code: string; message: string } {
  const refText = focusRefText(ref)
  if (receipt.status === 'rejected') {
    const code = receipt.diagnostic?.code ?? 'focus-rejected'
    return {
      code,
      message: `未广播任何命令：${code}（${receipt.diagnostic?.message ?? '服务端未给原因'}）；目标 ${refText}`,
    }
  }
  return {
    code: 'focus-broadcast',
    message:
      `已由服务端解析并出帧广播（${FOCUS_LANDING_TEXT[landingKindOf(receipt)]}）；目标 ${refText}；` +
      '是否落位由大屏回执（本页等待 admin:command:ack）',
  }
}

/**
 * 服务端展示控制面**不可用**时的诚实反馈（路由未挂 ⇒ 404 / 网络错误）：
 * 不静默成功，也不谎称「已下发」；给出驾驶舱同一 `targetRef` 的可用路径作为兜底。
 */
export function serverUnavailableFeedbackOf(
  ref: TreeFocusRef,
  detail: string,
): { code: string; message: string } {
  return {
    code: 'focus-service-unavailable',
    message:
      `未下发聚焦命令：服务端展示控制面不可用（${detail}）——需 ` +
      '`user-cockpit.restEnabled` 与 `enableWriteTools` 同时开启；' +
      `也可在驾驶舱对话中用 uc_display_target_focus 聚焦同一 targetRef（${focusRefText(ref)}）`,
  }
}

/** 客户端回执（`admin:command:ack`，按 `commandId = requestId` 对账）的诚实反馈 */
export function ackFeedbackOf(
  status: ScreenFocusResult['status'],
  ref: TreeFocusRef,
  detail?: { code?: string; error?: string },
): { code: string; message: string } {
  if (status === 'executed') {
    return { code: 'focus-executed', message: `大屏已落位（executed）：${focusRefText(ref)}` }
  }
  if (status === 'failed') {
    return {
      code: detail?.code ?? 'focus-failed',
      message: `大屏拒绝落位：${detail?.code ?? '未知诊断'}（${detail?.error ?? '未给原因'}）`,
    }
  }
  return {
    code: 'focus-timeout',
    message:
      `大屏未回执（timeout，执行状态未知，不宣称已聚焦）：目标 ${focusRefText(ref)}；` +
      '请确认大屏已打开后重试',
  }
}
