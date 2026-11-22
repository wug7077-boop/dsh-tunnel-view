import type { TagWithCount } from '@shared/types'
import { TAG_TREE_VIEWS, TAG_TREE_VIEW_LABEL, type TagTreeView, type ScopeMode } from './../tagKind'
import {
  entityKey,
  memberDetailKind,
  type TreeEntityCategory,
  type TreeEntityIdentity,
} from './../tagIdentity'
import { workbenchPageOf } from './workbenchProjection'
import type { AssemblyRef } from './../unassigned'

/**
 * U2（t4，2026-09-16）工作台**可分享状态**（UI 说明 §5.10 / 计划 §3.5）。
 *
 * 唯一权威：本文件定义 URL 查询参数名称、解析、校验与序列化。UI 说明只规定
 * 「视图、范围、选中实体类别/ID、内容类别」四类语义，不规定拼写 ⇒ 拼写在此**开工确定**：
 *
 * | 语义 | 参数 | 取值 |
 * |---|---|---|
 * | 视图 | `view` | `space` \| `organization` |
 * | 范围 | `scope` | `all` \| 标签 id |
 * | 范围口径 | `mode` | `direct`（仅直属） \| `recursive`（含下属） |
 * | 选中实体 | `entity` | `<类别>:<id>`（`tag`/\`assembly`/\`member`） |
 * | 内容类别 | `content` | **按视图**取值（见 {@link WORKBENCH_CONTENTS_BY_VIEW}） |
 * | 详情类别 | `tab` | `overview` \| `composition` \| `resource` \| `position` |
 *
 * 铁律：
 * - **非法参数回退并提示**，不按数值/名称推断同值实体（HashRouter 下 `/twin/#/tags/:id` 仍是旧深链）；
 *   `content` 按**当前视图**校验：不属于该视图的取值一律回退到该视图**首类**（不是全局第一项）并提示；
 * - 选择、范围、勾选、展开、草稿各自独立：本文件只承载**可分享**部分，勾选/展开/草稿留在组件本地态；
 * - 失权/不存在的实体只提示「已失效」，**不展示其名称与路径**（不泄露）。
 */

/** 中间内容类别（组织树三类内容 + 空间树两类 + 派生待整理入口） */
export type WorkbenchContent =
  'object' | 'node' | 'space' | 'member' | 'resource' | 'pending' | 'ungrouped'

export const ORGANIZATION_FILTERS = ['all', 'group', 'object', 'ungrouped'] as const
export type OrganizationFilter = (typeof ORGANIZATION_FILTERS)[number]

/** 右侧详情类别 */
export type WorkbenchDetailTab = 'overview' | 'composition' | 'resource' | 'position'

export const WORKBENCH_CONTENT_LABEL: Record<WorkbenchContent, string> = {
  object: '业务对象',
  node: '分组与对象',
  space: '空间节点',
  member: '摆放实例',
  resource: '关联资源',
  pending: '待整理',
  ungrouped: '未分组对象',
}

/**
 * **各视图的中间内容类别**（2026-09-22 用户确认）：与 {@link tagsInView} 的投影对应 ——
 * 空间树 = 空间节点 + 成员明细，组织树 = 分组与对象；「关联资源」「待整理」两树都保留
 * （二者锚在"选中的标签"上，与视图无关）。计数一律**按当前范围**（`scope` + `mode`）。
 *
 * 旧写法是一份**固定四类常量**（`object/node/resource/pending`，已于 2026-09-22 O3 删除）⇒ 空间树下
 * 给不出「空间节点 / 成员明细」，与类型过滤同一类问题（过滤项已按视图分，见
 * `tagKind.TAG_KIND_FILTER_OPTIONS_BY_VIEW`）；留着会诱导复用，故不留任何"并集"副本。
 */
export const WORKBENCH_CONTENTS_BY_VIEW: Record<TagTreeView, WorkbenchContent[]> = {
  organization: ['node', 'resource', 'pending'],
  space: ['space', 'member', 'object', 'resource', 'pending'],
}

/**
 * 切视图时**收敛内容类别**：新视图不含当前类别 ⇒ 回落到该视图**首类**（组织树=分组与对象；
 * 空间树=空间节点），并显式报告 `changed` 供调用方给可见提示（**不静默**改用户选择）。
 */
export function convergeWorkbenchContent(
  view: TagTreeView,
  content: WorkbenchContent,
): { content: WorkbenchContent; changed: boolean } {
  const allowed = WORKBENCH_CONTENTS_BY_VIEW[view]
  return allowed.includes(content)
    ? { content, changed: false }
    : { content: allowed[0], changed: true }
}

export const WORKBENCH_DETAIL_TABS: WorkbenchDetailTab[] = [
  'overview',
  'composition',
  'resource',
  'position',
]

export const WORKBENCH_DETAIL_TAB_LABEL: Record<WorkbenchDetailTab, string> = {
  overview: '概览',
  composition: '组成',
  resource: '资源',
  position: '定位',
}

export const WORKBENCH_PARAMS = {
  view: 'view',
  scope: 'scope',
  mode: 'mode',
  entity: 'entity',
  content: 'content',
  organizationFilter: 'organizationFilter',
  tab: 'tab',
} as const

export interface WorkbenchState {
  view: TagTreeView
  scopeId: number | null
  mode: ScopeMode
  /** 稳定实体键 `<类别>:<id>`；null = 未选中 */
  entityKey: string | null
  content: WorkbenchContent
  organizationFilter: OrganizationFilter
  tab: WorkbenchDetailTab
}

export const defaultWorkbenchState: WorkbenchState = {
  view: 'organization',
  scopeId: null,
  mode: 'recursive',
  entityKey: null,
  content: 'node',
  organizationFilter: 'all',
  tab: 'overview',
}

export type WorkbenchNoticeCode =
  | 'invalid-view'
  | 'invalid-scope'
  | 'invalid-mode'
  | 'invalid-entity'
  | 'invalid-content'
  | 'invalid-tab'

export interface WorkbenchNotice {
  code: WorkbenchNoticeCode
  message: string
}

// ───────────────────────────── 实体引用解析 ─────────────────────────────

const CATEGORIES: TreeEntityCategory[] = ['tag', 'assembly', 'member']

/** 解析 `<类别>:<id>`；格式非法 ⇒ null（调用方按「未选中」处理并提示） */
export function parseEntityKey(raw: string | null | undefined): TreeEntityIdentity | null {
  if (!raw) return null
  const [category, rawId, extra] = raw.split(':')
  if (extra !== undefined) return null
  if (!CATEGORIES.includes(category as TreeEntityCategory)) return null
  if (rawId === undefined || !/^\d+$/.test(rawId)) return null
  const id = Number(rawId)
  if (!Number.isSafeInteger(id)) return null
  return {
    category: category as TreeEntityCategory,
    id,
    key: entityKey(category as TreeEntityCategory, id),
  }
}

export type EntityResolution =
  | { status: 'ok'; ref: TreeEntityIdentity; tag: TagWithCount | null }
  | { status: 'invalid'; ref: TreeEntityIdentity; reason: string }

/**
 * 按稳定键解析实体。`assembly` 身份**只**在 Assembly 集合内匹配、`tag`/`member` 身份
 * 只在标签集合内匹配 ⇒ 同值数字 id 不串选（组织域身份规则）。
 */
export function resolveEntityRef(
  ref: TreeEntityIdentity,
  tags: TagWithCount[],
  assemblies: AssemblyRef[],
): EntityResolution {
  if (ref.category === 'assembly') {
    const hit = assemblies.find(a => a.id === ref.id)
    return hit
      ? { status: 'ok', ref, tag: null }
      : { status: 'invalid', ref, reason: '业务对象不存在或不可读' }
  }

  const tag = tags.find(t => t.id === ref.id)
  if (!tag) return { status: 'invalid', ref, reason: '标签节点不存在或不可读' }
  if (ref.category === 'member' && memberDetailKind(tag) !== 'member-detail') {
    return { status: 'invalid', ref, reason: '该记录不是成员明细' }
  }
  if (ref.category === 'tag' && memberDetailKind(tag) === 'member-detail') {
    return { status: 'invalid', ref, reason: '该记录是成员明细，不是持久树节点' }
  }
  return { status: 'ok', ref, tag }
}

// ───────────────────────────── 解析 / 序列化 ─────────────────────────────

export interface ParseWorkbenchResult {
  state: WorkbenchState
  notices: WorkbenchNotice[]
}

function parseScope(
  raw: string | null,
  tags: TagWithCount[],
): { scopeId: number | null; notice: WorkbenchNotice | null } {
  if (raw === null || raw === '' || raw === 'all') return { scopeId: null, notice: null }
  if (!/^\d+$/.test(raw)) {
    return {
      scopeId: null,
      notice: { code: 'invalid-scope', message: '范围参数非法，已回退到全库范围。' },
    }
  }
  const id = Number(raw)
  if (!tags.some(t => t.id === id)) {
    return {
      scopeId: null,
      notice: { code: 'invalid-scope', message: '范围节点不存在或不可读，已回退到全库范围。' },
    }
  }
  return { scopeId: id, notice: null }
}

/** 解析 URL 查询串（`?a=1&b=2` 或 `a=1`）；非法值回退默认并产生可测试的提示码 */
export function parseWorkbenchSearch(
  search: string,
  ctx: { tags: TagWithCount[]; assemblies: AssemblyRef[] },
): ParseWorkbenchResult {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const notices: WorkbenchNotice[] = []
  const state: WorkbenchState = { ...defaultWorkbenchState }

  const rawView = params.get(WORKBENCH_PARAMS.view)
  if (rawView !== null) {
    if (TAG_TREE_VIEWS.includes(rawView as TagTreeView)) state.view = rawView as TagTreeView
    else notices.push({ code: 'invalid-view', message: '视图参数非法，已回退到组织树。' })
  }

  const scope = parseScope(params.get(WORKBENCH_PARAMS.scope), ctx.tags)
  state.scopeId = scope.scopeId
  if (scope.notice) notices.push(scope.notice)

  const rawMode = params.get(WORKBENCH_PARAMS.mode)
  if (rawMode !== null) {
    if (rawMode === 'direct' || rawMode === 'recursive') state.mode = rawMode
    else notices.push({ code: 'invalid-mode', message: '范围口径参数非法，已回退到含下属范围。' })
  }

  const rawEntity = params.get(WORKBENCH_PARAMS.entity)
  if (rawEntity !== null) {
    const ref = parseEntityKey(rawEntity)
    if (!ref) {
      notices.push({ code: 'invalid-entity', message: '选中实体参数非法，已清除选中项。' })
    } else {
      const resolution = resolveEntityRef(ref, ctx.tags, ctx.assemblies)
      if (resolution.status === 'ok') {
        state.entityKey = ref.key
        if (resolution.tag) state.view = workbenchPageOf(resolution.tag)
      } else
        notices.push({ code: 'invalid-entity', message: `选中项已失效：${resolution.reason}。` })
    }
  }

  const rawContent = params.get(WORKBENCH_PARAMS.content)
  const rawFilter = params.get(WORKBENCH_PARAMS.organizationFilter)
  const legacyFilter = rawContent === 'object' || rawContent === 'ungrouped' ? rawContent : null
  if (state.view === 'organization') {
    const explicitFilter = ORGANIZATION_FILTERS.find(filter => filter === rawFilter)
    state.organizationFilter = explicitFilter ?? legacyFilter ?? 'all'
  }
  /**
   * 内容类别**按当前视图**校验（2026-09-22）：视图已在上方解析 ⇒ 此处有唯一判据。
   * - 带了 `content`：未知值与「只属于另一视图」的值都落到该视图**首类**并**可见提示**（不静默、不猜）；
   * - 未带 `content`：按视图收敛默认类别（默认值不是用户选择，如 `view=space` 落「空间节点」，不提示）。
   */
  if (state.view === 'organization' && legacyFilter !== null) {
    state.content = 'node'
  } else if (rawContent !== null) {
    const converged = convergeWorkbenchContent(state.view, rawContent as WorkbenchContent)
    state.content = converged.content
    if (converged.changed) {
      const known = Object.values(WORKBENCH_CONTENTS_BY_VIEW).some(list =>
        list.includes(rawContent as WorkbenchContent),
      )
      notices.push({
        code: 'invalid-content',
        message: known
          ? `内容类别「${WORKBENCH_CONTENT_LABEL[rawContent as WorkbenchContent]}」只用于其他视图，「${TAG_TREE_VIEW_LABEL[state.view]}」已回退到「${WORKBENCH_CONTENT_LABEL[state.content]}」。`
          : `内容类别参数非法，已回退到「${WORKBENCH_CONTENT_LABEL[state.content]}」。`,
      })
    }
  } else {
    const ref = parseEntityKey(state.entityKey)
    state.content =
      ref?.category === 'member'
        ? 'member'
        : convergeWorkbenchContent(state.view, state.content).content
  }

  const rawTab = params.get(WORKBENCH_PARAMS.tab)
  if (rawTab !== null) {
    if (WORKBENCH_DETAIL_TABS.includes(rawTab as WorkbenchDetailTab)) {
      state.tab = rawTab as WorkbenchDetailTab
    } else {
      notices.push({ code: 'invalid-tab', message: '详情类别参数非法，已回退到概览。' })
    }
  }

  return { state, notices }
}

/** 序列化：只写非默认值，保持 `/tags` 与 `/tags/:id` 旧链接干净 */
export function serializeWorkbenchSearch(state: WorkbenchState): string {
  const params = new URLSearchParams()
  if (state.view !== defaultWorkbenchState.view) params.set(WORKBENCH_PARAMS.view, state.view)
  if (state.scopeId !== null) params.set(WORKBENCH_PARAMS.scope, String(state.scopeId))
  if (state.mode !== defaultWorkbenchState.mode) params.set(WORKBENCH_PARAMS.mode, state.mode)
  if (state.entityKey !== null) params.set(WORKBENCH_PARAMS.entity, state.entityKey)
  if (state.content !== defaultWorkbenchState.content) {
    params.set(WORKBENCH_PARAMS.content, state.content)
  }
  if (state.view === 'organization' && state.organizationFilter !== 'all') {
    params.set(WORKBENCH_PARAMS.organizationFilter, state.organizationFilter)
  }
  if (state.tab !== defaultWorkbenchState.tab) params.set(WORKBENCH_PARAMS.tab, state.tab)
  return params.toString()
}

// ───────────────────────────── 响应式布局 ─────────────────────────────

/** 布局档位（公共规范 §3：≥1120 三栏；760–1119 详情抽屉；<760 分步） */
export type WorkbenchLayout = 'desktop' | 'two-col' | 'stacked'

/**
 * 由**业务容器宽度**决定布局（不是浏览器宽度：全局侧栏也占宽度）。
 * 宽度未知（首帧 / 无 ResizeObserver）⇒ 按设计基准三栏渲染，避免闪成窄屏。
 */
export function resolveWorkbenchLayout(width: number | null): WorkbenchLayout {
  if (width === null || width >= 1120) return 'desktop'
  return width >= 760 ? 'two-col' : 'stacked'
}

/**
 * 工作台网格模板（R1 / F1，UI-17）。
 *
 * 铁律：**窄屏（stacked）必须是单列可收缩轨道** —— 360 视口下 `260px minmax(0, 1fr)` 会让内容列
 * 只剩约 80px，把 `.ant-segmented` 等 min-content 宽的内容撑出**页级横向溢出**（t5 实测 351px）。
 * 两档以上各列一律用 `minmax(0, …)` 保证可收缩。
 *
 * 左栏宽度（2026-10-15）：桌面档默认 320px（原 280px 下一行塞不下「图标 + 名称 + 徽标 + 聚焦」），
 * 两栏档默认 260px（既有值）；两档都接受用户拖拽后的 `leftWidth`（见 {@link clampLeftColumnWidth}），
 * **stacked 永远不吃宽度**（单列分步，宽度由视口决定）。
 */
export const TWO_COL_LEFT_WIDTH_DEFAULT = 260

export function workbenchGridTemplate(layout: WorkbenchLayout, leftWidth?: number | null): string {
  switch (layout) {
    case 'desktop':
      return `${clampLeftColumnWidth(leftWidth ?? LEFT_COLUMN_WIDTH_DEFAULT)}px minmax(0, 1fr) minmax(280px, 360px)`
    case 'two-col':
      return `${clampLeftColumnWidth(leftWidth ?? TWO_COL_LEFT_WIDTH_DEFAULT)}px minmax(0, 1fr)`
    case 'stacked':
      return 'minmax(0, 1fr)'
  }
}

// ───────────────────────────── 左栏视野：列高与列宽 ─────────────────────────────

/**
 * 列高下限 / 上限（px，2026-10-15 用户实测「视野太小」）。
 *
 * 旧实现把树视口写死 `maxHeight: 360`（`WorkbenchTree.tsx`），一屏只看得到十几行。
 * 现在列高由**视口与栅格顶部偏移**派生（{@link resolveColumnHeight}），并有明确下限：
 *
 * - 下限取 760 是**实机读数驱动的**（2026-10-15 主实例取证，1600×900 真实窗口）：
 *   栅格顶部偏移 419 + 面板 chrome（工具区/未分类提示/待整理 + 内边距）约 250 ⇒ 树视口落到
 *   240px（只剩八九行）——比旧的 360 上限还小。要让树视口稳定在 480px 以上，列高必须 ≥ 740；
 * - 上限 900 避免超宽屏把面板拉成一整屏高（那时树视口会被 chrome 之外的空白撑得毫无意义）。
 *
 * 列高高的直接后果是**面板高于首屏剩余空间**，靠 `position: sticky` 保持可见（页面滚动时不动）。
 */
export const WORKBENCH_COLUMN_MIN_HEIGHT = 760
export const WORKBENCH_COLUMN_MAX_HEIGHT = 900

/** 列底与视口底之间留出的呼吸位（px） */
const WORKBENCH_COLUMN_BOTTOM_GUTTER = 16

/** 左栏宽度：默认 320（原 280），可拖拽范围 260–460 */
export const LEFT_COLUMN_WIDTH_DEFAULT = 320
export const LEFT_COLUMN_WIDTH_MIN = 260
export const LEFT_COLUMN_WIDTH_MAX = 460

export interface ColumnHeightInput {
  /** 视口高度（`window.innerHeight`） */
  viewportHeight: number
  /**
   * 栅格顶部的**文档偏移**（`rect.top + scrollY`，与滚动无关：滚动不该改变列高）。
   * 用视口相对值会让向下滚动后列高被算大。
   */
  gridTop: number
  layout: WorkbenchLayout
}

/**
 * 由视口派生列高；**不写死像素**。
 *
 * - `stacked`（<760）⇒ `null`：单列分步布局里树不是并列的一栏，高度由 `max-height` 上限兜底；
 * - 尺寸未知（首帧 / 无布局引擎 / 视口为 0）⇒ `null`：**不猜**，交给 CSS 的兜底规则；
 * - 其余 ⇒ `clamp(760, 视口高 − 栅格顶偏移 − 16, 900)`（实机读数驱动，见常量注释）。
 */
export function resolveColumnHeight({
  viewportHeight,
  gridTop,
  layout,
}: ColumnHeightInput): number | null {
  if (layout === 'stacked') return null
  if (!Number.isFinite(viewportHeight) || !Number.isFinite(gridTop)) return null
  if (viewportHeight <= 0 || gridTop < 0) return null
  const raw = Math.floor(viewportHeight - gridTop - WORKBENCH_COLUMN_BOTTOM_GUTTER)
  return Math.min(WORKBENCH_COLUMN_MAX_HEIGHT, Math.max(WORKBENCH_COLUMN_MIN_HEIGHT, raw))
}

/** 左栏宽度归一：越界夹紧、非法值回落默认（持久化读数一律经此，避免坏值写进模板） */
export function clampLeftColumnWidth(value: number): number {
  if (!Number.isFinite(value)) return LEFT_COLUMN_WIDTH_DEFAULT
  return Math.min(LEFT_COLUMN_WIDTH_MAX, Math.max(LEFT_COLUMN_WIDTH_MIN, Math.round(value)))
}

// ───────────────────────────── 路径与范围说明 ─────────────────────────────

export interface ScopePath {
  /** 由根到目标的可见节点名（含目标自身） */
  names: string[]
  /** 父链上缺失的祖先 id（只给 id，不给名称） */
  unresolvedId: number | null
}

/** 完整路径：沿 `parentId` 上溯；成环/断链即停，缺失祖先只回 id（不泄露名称） */
export function buildScopePath(tags: TagWithCount[], id: number): ScopePath {
  const byId = new Map(tags.map(t => [t.id, t]))
  const names: string[] = []
  const seen = new Set<number>()
  let cur: number | null = id
  while (cur !== null) {
    if (seen.has(cur)) return { names, unresolvedId: null }
    seen.add(cur)
    const node = byId.get(cur)
    if (!node) return { names, unresolvedId: cur }
    names.unshift(node.name)
    cur = node.parentId
  }
  return { names, unresolvedId: null }
}

/** 范围说明文本：全库 / 完整路径（缺失祖先时显式标注，不猜名称） */
export function describeScope(tags: TagWithCount[], scopeId: number | null): string {
  if (scopeId === null) return '全库范围（未限定空间）'
  const { names, unresolvedId } = buildScopePath(tags, scopeId)
  const path = names.join(' / ')
  return unresolvedId !== null ? `${path}（父链缺少 #${unresolvedId}，路径待确认）` : path
}
