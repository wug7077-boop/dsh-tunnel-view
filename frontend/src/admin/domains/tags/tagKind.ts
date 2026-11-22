import type { TagNodeKind, TagWithCount } from '@shared/types'
import { isMemberDetail, tagClassOf as sharedTagClassOf } from '@shared/utils/tag-class'
import { objectDisplayName } from './tagIdentity'

/**
 * 标签组织类型归一与过滤（D1/F1），并承担 U1 双视图投影的**纯函数口径层**。
 *
 * 铁律（与 `shared/types/tag.ts` 一致）：**未分类一律 `null`/`缺省`**，
 * 消费方**不得**按名称、位置或数字 id 推断空间语义 ⇒ 本模块只做显式字段归一。
 *
 * U1（t3，2026-09-16）新增口径的依据：
 * - 计划 §3.1/§3.2：空间树与组织树从**同一组织权威**投影；末级空间按子空间语义判定；
 * - 计划 §3.5 / UI 说明 §5.1：搜索与类型筛选**补齐允许访问的祖先闭包**，命中与仅作路径的祖先区分，
 *   迟到响应不得覆盖新关键词，无权限祖先不得通过搜索泄露名称或数量；
 * - 计划 §3.1：直属/递归计数与列表使用**同一口径**。
 */

/** 归一后的类型：三业务类型 + **摆放实例** + 未分类 */
export type TagKind = TagNodeKind | 'member' | 'unclassified'

/** 过滤取值：具体类型或 `all` */
export type TagKindFilter = TagKind | 'all'

export const TAG_KIND_LABEL: Record<TagKind, string> = {
  space: '空间',
  group: '分组',
  object: '对象',
  member: '摆放实例',
  unclassified: '未分类',
}

/** 过滤控件选项顺序（全部在前，其余与业务重要度一致）——**并集**，仅供不区分视图的消费方 */
export const TAG_KIND_FILTER_OPTIONS: TagKindFilter[] = [
  'all',
  'space',
  'group',
  'object',
  'member',
  'unclassified',
]

/**
 * **各视图可用的**过滤项（2026-09-22）：必须与 {@link tagsInView} 的投影集合**逐项对应**，
 * 不得出现"选了必然空集"的组合。
 *
 * 由来（`tagsInView` 的实际集合）：
 * - **空间树** = `nodeKind==='space'` **或** 摆放实例 ⇒ 只有 `space` / `member`；
 *   `group` / `object` / `unclassified` 在此视图**不可能出现**（旧写法把六项共用 ⇒ 空间树选「对象」恒空）。
 * - **组织树** = 持久节点 ⇒ `space` / `group` / `object` / `unclassified`；
 *   摆放实例**不是组织树节点**（`resolveViewSwitch` 与 `workbenchLists.listOrgNodes` 同口径）⇒ 无 `member`。
 */
export const TAG_KIND_FILTER_OPTIONS_BY_VIEW: Record<TagTreeView, TagKindFilter[]> = {
  space: ['all', 'space', 'member'],
  organization: ['all', 'space', 'group', 'object', 'unclassified'],
}

/**
 * 视图切换时**收敛类型过滤**：新视图不含当前取值 ⇒ 回落 `all`，并显式告知"是否发生了收敛"，
 * 供调用方给可见提示（**不静默**改用户选择）。
 */
export function convergeKindFilter(
  view: TagTreeView,
  filter: TagKindFilter,
): { filter: TagKindFilter; changed: boolean } {
  return TAG_KIND_FILTER_OPTIONS_BY_VIEW[view].includes(filter)
    ? { filter, changed: false }
    : { filter: 'all', changed: true }
}

/**
 * 归一输入：**完整标签**（不是裸 `nodeKind`）——摆放实例的判据是**实例身份**
 * （`isInstanceTag` / `metaModelInstance`），不是 `nodeKind`：实例记录的 `nodeKind` 恒为 `null`，
 * 且那是它的**正常终态**而非"待确认"。
 */
type KindSource = Pick<TagWithCount, 'nodeKind'> &
  Partial<Pick<TagWithCount, 'isInstanceTag' | 'metaModelInstance'>>

/**
 * 归一：**摆放实例优先**（身份判据与 `tagIdentity.memberDetailKind` 同源），其余按 `nodeKind`；
 * `null`/`undefined` ⇒ `unclassified`（不猜测）。
 *
 * 为什么成员优先：摆放实例是**场景记录**，不参与组织类型分类 —— 与中央列表
 * `workbenchLists.listOrgNodes`（先排成员、再判类型）保持同一口径。
 * 修正的问题（实测：全库 3494 标签中 3213 条为摆放实例，真正未分类只有 3 条）：
 * 旧口径把摆放实例全算进「未分类」，导致该类别 99.9% 是噪声、提示条数字失真。
 */
export function toTagKind(tag?: KindSource | null): TagKind {
  // 判据收口在 `@shared/utils/tag-class#tagClassOf`（单一实现）；此处只做**词汇映射**
  // ——工作台 UI 用 `member` 表示「摆放实例」，与读面 `tagClass: 'member-detail'` 同判据不同词。
  const cls = sharedTagClassOf(tag)
  return cls === 'member-detail' ? 'member' : cls
}

/** 单条是否命中过滤；`all` 恒真 */
export function matchesKindFilter(tag: KindSource, filter: TagKindFilter): boolean {
  if (filter === 'all') return true
  return toTagKind(tag) === filter
}

/** 过滤标签（纯函数：不修改入参） */
export function filterTagsByKind(tags: TagWithCount[], filter: TagKindFilter): TagWithCount[] {
  return tags.filter(t => matchesKindFilter(t, filter))
}

/** 逐类计数：`all` = 全量，其余键与 `TAG_KIND_LABEL` 对应 */
export function countTagsByKind(tags: TagWithCount[]): Record<TagKindFilter, number> {
  const counts: Record<TagKindFilter, number> = {
    all: tags.length,
    space: 0,
    group: 0,
    object: 0,
    member: 0,
    unclassified: 0,
  }
  for (const t of tags) counts[toTagKind(t)] += 1
  return counts
}

/** 未分类提示：无未分类返回 `null`（调用方据此不渲染提示，避免噪声） */
export function unclassifiedHint(tags: TagWithCount[]): string | null {
  const n = countTagsByKind(tags).unclassified
  if (n === 0) return null
  return `有 ${n} 个标签未分类（未设置空间/分组/对象类型；摆放实例不计入）；未分类不参与空间归属判定，请人工确认后再归入组织树。`
}

/** 显示名：`[系统]` 后缀沿用现有树/表的既有约定 */
export function tagDisplayName(tag: Pick<TagWithCount, 'name' | 'isBuiltin'>): string {
  return tag.isBuiltin ? `${tag.name} [系统]` : tag.name
}

// ─────────────────────────────── U1：双视图 ───────────────────────────────

/**
 * 树视图（UI-02/UI-03；2026-09-20 重绘分派）：
 * - `space`：**空间树** = 「场景里有什么、在哪」⇒ **空间节点 + 摆放实例**
 *   （只有摆放实例带参考点/弯曲层/实例模型，是可定位的"那个具体东西"）；
 * - `organization`：**组织树** = 「业务上归谁管」⇒ **持久节点**（空间/分组/对象；
 *   对象节点是业务身份把手，无几何、无自己的定位）。
 *
 * 铁律不变：两视图取自**同一入参数组**，组成关系（对象↔成员）**不**被合成为组织子节点，
 * 父子关系一律取自 `parentId`。
 */
export type TagTreeView = 'space' | 'organization'

export const TAG_TREE_VIEWS: TagTreeView[] = ['space', 'organization']

export const TAG_TREE_VIEW_LABEL: Record<TagTreeView, string> = {
  space: '空间树',
  organization: '组织树',
}

/**
 * 视图投影（同一入参数组，不生成第二份父子数据、不写回 `parentId`）。
 *
 * 为什么摆放实例归空间树、对象节点归组织树：摆放实例**不是组织树节点** —— 这与本域两条既有
 * 口径同源，而非新规则：`resolveViewSwitch` 的成员分支原文「选中的是成员记录，**不作为组织树
 * 节点**」，以及 `workbenchLists.listOrgNodes` 的 `.filter(memberDetailKind === 'persistent-node')`
 * （「摆放实例不进组织节点列表」）。旧实现把摆放实例塞进组织树，与上述两处直接冲突。
 */
export function tagsInView(tags: TagWithCount[], view: TagTreeView): TagWithCount[] {
  // 成员判定直接用共享单一实现（`isMemberDetail`）——与 `memberDetailKind` 同源，少一次委托
  return view === 'space'
    ? tags.filter(t => t.nodeKind === 'space' || isMemberDetail(t))
    : tags.filter(t => !isMemberDetail(t))
}

// ─────────────────────────── U1：祖先链与搜索闭包 ───────────────────────────

export interface AncestorChain {
  /** 入参集合内的祖先 id（由近及远） */
  ancestorIds: number[]
  /**
   * 沿父链首个**不在入参集合内**的父级 id（断链 / 无权限）。
   * 只给 id：调用方不得据此展示该祖先的名称或数量（不泄露）。
   */
  unresolvedParentId: number | null
  /** 存量父链成环时的重复节点；与缺父级分别诊断。 */
  cycleAtId?: number
}

/** 沿 `parentId` 上溯；成环或缺链即停止（**不猜测**，不补 parentId） */
export function ancestorChain(
  tags: TagWithCount[],
  id: number,
  /** 预建 id→tag 索引（循环调用方共享一份，避免逐次重建全量 Map）；缺省自建 */
  byId?: Map<number, TagWithCount>,
): AncestorChain {
  const map = byId ?? new Map(tags.map(t => [t.id, t]))
  const ancestorIds: number[] = []
  const seen = new Set<number>([id])
  let cur: number | null = map.get(id)?.parentId ?? null

  while (cur !== null) {
    if (seen.has(cur)) return { ancestorIds, unresolvedParentId: null, cycleAtId: cur }
    seen.add(cur)
    const node = map.get(cur)
    if (!node) return { ancestorIds, unresolvedParentId: cur }
    ancestorIds.push(cur)
    cur = node.parentId ?? null
  }
  return { ancestorIds, unresolvedParentId: null }
}

export interface TagSearchOptions {
  view: TagTreeView
  /** 名称或业务编号（Assembly code）；空白 = 不过滤 */
  keyword?: string
  kindFilter?: TagKindFilter
}

export interface TagSearchResult {
  view: TagTreeView
  keyword: string
  kindFilter: TagKindFilter
  /** 命中项（仅命中，不含仅作路径的祖先） */
  matchedIds: number[]
  /** 仅作路径上下文的祖先（与 `matchedIds` 不重叠） */
  ancestorIds: number[]
  /** 命中 + 允许访问的祖先闭包（建树输入） */
  visibleIds: number[]
  /** 父链上不可访问/缺失的祖先 id（不携带名称与计数） */
  unresolvedParentIds: number[]
  /** 合法空集（区别于查询失败；失败由调用方状态表达） */
  isEmpty: boolean
}

function normalizeKeyword(keyword: string): string {
  return keyword.trim().toLowerCase()
}

/** 搜索匹配面：标签名 + 对象展示名（Assembly 名）+ 业务编号（Assembly code） */
function tagSearchHaystack(tag: TagWithCount): string[] {
  const out = [tag.name]
  if (tag.nodeKind === 'object') {
    out.push(objectDisplayName(tag))
    if (tag.assembly?.code) out.push(tag.assembly.code)
  }
  return out
}

/**
 * 搜索/类型筛选 + **祖先闭包**（UI-04）。
 *
 * 与旧 `filterTagsByKind` 再建树的差别：命中集合只决定「谁是命中」，
 * 建树输入是 `visibleIds` = 命中 ∪ 允许访问的祖先，**合法路径不会被打散成根节点**。
 */
export function searchTags(tags: TagWithCount[], opts: TagSearchOptions): TagSearchResult {
  const view = opts.view
  const kindFilter = opts.kindFilter ?? 'all'
  const keyword = opts.keyword ?? ''
  const needle = normalizeKeyword(keyword)

  const viewTags = tagsInView(tags, view)
  const viewTagIds = new Set(viewTags.map(t => t.id))

  const matchedIds: number[] = []
  for (const t of viewTags) {
    if (!matchesKindFilter(t, kindFilter)) continue
    if (needle && !tagSearchHaystack(t).some(s => normalizeKeyword(s).includes(needle))) continue
    matchedIds.push(t.id)
  }

  const visible = new Set(matchedIds)
  const unresolved = new Set<number>()
  // 祖先闭包逐命中上溯：共享一份 id→tag 索引（命中数千时逐次重建是秒级长任务）
  const byId = new Map(tags.map(t => [t.id, t]))
  for (const id of matchedIds) {
    const { ancestorIds, unresolvedParentId } = ancestorChain(tags, id, byId)
    if (unresolvedParentId !== null) unresolved.add(unresolvedParentId)
    for (const ancestorId of ancestorIds) {
      // 只纳入本视图可见的祖先：非空间祖先不因出现在空间树而"升级"为空间
      if (viewTagIds.has(ancestorId)) visible.add(ancestorId)
    }
  }

  const visibleIds = tags.filter(t => visible.has(t.id)).map(t => t.id)
  const matchedSet = new Set(matchedIds)
  return {
    view,
    keyword,
    kindFilter,
    matchedIds,
    ancestorIds: visibleIds.filter(id => !matchedSet.has(id)),
    visibleIds,
    unresolvedParentIds: [...unresolved],
    isEmpty: matchedIds.length === 0,
  }
}

/**
 * 迟到响应守卫（UI-04）：响应关键词与当前关键词不一致 ⇒ 丢弃（返回 `null`）。
 * 关键词按首尾空白/大小写归一比较；调用方据此避免旧响应覆盖新关键词。
 */
export function acceptSearchResponse(
  currentKeyword: string,
  responseKeyword: string,
  result: TagSearchResult,
): TagSearchResult | null {
  return normalizeKeyword(currentKeyword) === normalizeKeyword(responseKeyword) ? result : null
}

// ─────────────────────────── U1：范围与计数口径 ───────────────────────────

/** 查询范围口径：**仅直属** / **含下属**（UI-07：列表与计数共用） */
export type ScopeMode = 'direct' | 'recursive'

/**
 * 范围内的节点 id（源数组顺序，便于列表与计数共用同一口径）。
 * `scopeId === null` = 全库范围；成环/断链不会无限展开。
 */
export function tagIdsInScope(
  tags: TagWithCount[],
  scopeId: number | null,
  mode: ScopeMode,
): number[] {
  if (scopeId === null) return tags.map(t => t.id)

  const childrenOf = new Map<number, number[]>()
  for (const t of tags) {
    if (t.parentId === null) continue
    const list = childrenOf.get(t.parentId)
    if (list) list.push(t.id)
    else childrenOf.set(t.parentId, [t.id])
  }

  const direct = childrenOf.get(scopeId) ?? []
  if (mode === 'direct') return [...direct]

  const included = new Set<number>(direct)
  const queue = [...direct]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const childId of childrenOf.get(cur) ?? []) {
      if (included.has(childId)) continue
      included.add(childId)
      queue.push(childId)
    }
  }
  return tags.filter(t => included.has(t.id)).map(t => t.id)
}

/** 范围内逐类计数（与 `tagIdsInScope` 同口径 ⇒ 计数与列表必然一致） */
export function countTagsInScope(
  tags: TagWithCount[],
  scopeId: number | null,
  mode: ScopeMode,
): Record<TagKindFilter, number> {
  const scoped = new Set(tagIdsInScope(tags, scopeId, mode))
  return countTagsByKind(tags.filter(t => scoped.has(t.id)))
}

/**
 * 末级空间判定（UI-02）：**按子空间语义**，不因挂有对象/成员而失去末级空间标识。
 * 非空间节点一律 `false`（不参与空间叶判断）。
 */
export function isLeafSpace(tags: TagWithCount[], id: number): boolean {
  const self = tags.find(t => t.id === id)
  if (!self || self.nodeKind !== 'space') return false
  return !tags.some(t => t.parentId === id && t.nodeKind === 'space')
}
