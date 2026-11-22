/**
 * G7（t88）空间树**新权威**：组织域标签树（Tag `nodeKind` / `parentId`）。
 *
 * 口径（t10 §1/§2 冻结）：
 *  - 新权威 = 组织域标签（`nodeKind` = space / group / object；`parentId` 层级）——
 *    不再读旧 `SpaceNode` 表；
 *  - **身份 = tagId**：旧数字 id 与 tagId 必须显式映射，**不得因整数同值推断同一对象**；
 *  - 未分类标签（`nodeKind` 为 null）**不得**被投影成空间节点（不猜测、不虚构）；
 *  - 本模块的 `projectSpaceNodesFromAuthority` 是**过渡兼容投影**（旧 DTO 形状，线性/相机字段一律 null，
 *    等 G3 定位/标尺/相机域接管后再补），仅供既有旧形状消费者平滑切换。
 */
import { tagsApi } from '@shared/api/tags'
import type { SpaceNode, SpaceNodeType, TagNodeKind } from '@shared/types'

/** 空间树新权威查询键（管理端/运行时统一；旧键 ['spacenodes'] 为迁移期兼容键） */
export const SPACE_AUTHORITY_QUERY_KEY = ['space-authority'] as const

/** 身份口径（显式在案，禁止同值推断） */
export const SPACE_AUTHORITY_IDENTITY_NOTE =
  '空间树身份 = tagId（组织域标签）；旧 SpaceNode 数字 id 与 tagId 必须显式映射，禁止因整数同值推断同一对象。'

/** 标签权威输入（`TagWithCount` 的结构子集；不依赖任何旧表字段） */
export interface SpaceAuthorityTag {
  id: number
  name: string
  parentId: number | null
  nodeKind?: TagNodeKind | null
}

/** 权威树节点（身份 = tagId） */
export interface SpaceAuthorityNode {
  tagId: number
  /** 显式身份串（`tag:<tagId>`），供 key/诊断使用 */
  identity: string
  name: string
  parentId: number | null
  nodeKind: TagNodeKind | null
  children: SpaceAuthorityNode[]
}

/**
 * nodeKind → 旧 `SpaceNodeType` 的**过渡映射**（显式表，不猜测）：
 * 组织分组 ≈ 旧 route / 空间节点 ≈ 旧 section / 对象节点 ≈ 旧 position。
 */
export const SPACE_AUTHORITY_LEGACY_TYPE: Record<TagNodeKind, SpaceNodeType> = {
  group: 'route',
  space: 'section',
  object: 'position',
}

/** 由标签构建权威树（含未分类标签；调用方可按 nodeKind 自行过滤） */
export function buildSpaceAuthorityTree(tags: readonly SpaceAuthorityTag[]): SpaceAuthorityNode[] {
  const nodes = new Map<number, SpaceAuthorityNode>()
  for (const tag of tags) {
    nodes.set(tag.id, {
      tagId: tag.id,
      identity: `tag:${tag.id}`,
      name: tag.name,
      parentId: tag.parentId ?? null,
      nodeKind: tag.nodeKind ?? null,
      children: [],
    })
  }
  const roots: SpaceAuthorityNode[] = []
  for (const tag of tags) {
    const node = nodes.get(tag.id)!
    const parent = tag.parentId == null ? undefined : nodes.get(tag.parentId)
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

// ===== P2 G7（I-01，2026-09-17）：PL-07 末级空间判据 + 线候选判定（单一实现）=====

/**
 * 末级空间**三态**归类（PL-07；逐节点唯一归类）：
 *  - `space-leaf`：`nodeKind === 'space'` 且**后代中不存在** `nodeKind === 'space'` 的节点
 *    （`group` / `object` / 未分类一律**穿通**，不构成空间边界）⇒ **应当生成区段标记**；
 *  - `space-branch`：`nodeKind === 'space'` 且存在 `space` 后代 ⇒ 不是叶（标记由叶出）；
 *  - `non-space`：`object` / `group` / `null` ⇒ 永远不是空间叶、不产生空间标尺，也**不阻断**祖先判定。
 *
 * 反例（必须拦住）：A 段（`space`）下挂车道指示器（`object`）或普通分组（`group`）⇒ A 段**仍**是叶。
 * **禁止**用 `!node.children`（或 `children.length === 0`）作叶判据 —— 那正是迁移前的缺陷形态。
 */
export type SpaceNodeClass = 'space-leaf' | 'space-branch' | 'non-space'

/** 后代中是否存在 space 节点（中间层 kind 一律穿通，不构成边界） */
function hasSpaceDescendant(node: SpaceAuthorityNode): boolean {
  for (const child of node.children) {
    if ((child.nodeKind ?? null) === 'space' || hasSpaceDescendant(child)) return true
  }
  return false
}

/** PL-07 判据（唯一实现；组件必须调用本函数，不得自行判叶） */
export function classifySpaceNode(node: SpaceAuthorityNode): SpaceNodeClass {
  if ((node.nodeKind ?? null) !== 'space') return 'non-space'
  return hasSpaceDescendant(node) ? 'space-branch' : 'space-leaf'
}

/** 是否空间叶（= classifySpaceNode 的便捷判定） */
export function isLeafSpaceNode(node: SpaceAuthorityNode): boolean {
  return classifySpaceNode(node) === 'space-leaf'
}

/** 布局行（`segment-layout` 读面的最小面）：有行即该线**有布局权威** */
export interface LayoutLineRow {
  lineTagId: number
}

/**
 * 线标签集合 = **有布局行**的线（`segment-layout` 读面的 `list()` 投影）。
 *
 * 单一实现：管理端工作台（`admin/domains/tags/focusRef.ts` 转出）与本模块的线候选共用。
 * 布局权威在独立域 `segment-layout`，本模块只消费其公开读面结果，不猜、不按 `nodeKind` 推断。
 */
export function layoutLineTagIdsOf(rows: readonly LayoutLineRow[]): Set<number> {
  return new Set(rows.map(row => row.lineTagId))
}

/**
 * **线候选**（2026-09-23 用户裁定，**收窄为布局权威**）：**被 `SegmentLayout` 布局行收纳的
 * 空间标签**才算线候选 —— `nodeKind === 'space'` 且该 tagId 出现在布局行里。
 *
 * 为什么改（旧判据的实测缺陷）：旧口径 =「`space` 且**直接子标签**含 `space`」，它把
 * **隧道根**也算成线。真实库形状「田东隧道 `#2` → 左线 `#4983` / 右线 `#6035` → 272 段」下，
 * `#2` 满足旧判据 ⇒ 大屏多一条 `/linear-spans?lineTagId=2` 请求，并产出 4 条噪音诊断
 * （`layout-absent` + `centerline-absent` + 把左线/右线当它的「段」报 2 条 `span-none`）。
 * 新判据与**布局权威同源**：有布局行 = 这条线的段序/段长有权威记录 = 它才是一条线。
 *
 * 布局权威缺席（读面未就绪 / 请求失败 ⇒ 空集）⇒ **无候选**（显式缺省；**不**回退旧树形状启发式，
 * 否则正是上述噪音的成因）。调用方须自行把「不可得」与「确无布局行」两态对用户说清（不静默）。
 *
 * 判定必须在本模块（单一实现），组件不得重复实现。
 */
export function isLineCandidate(
  node: SpaceAuthorityNode,
  layoutLineTagIds: ReadonlySet<number>,
): boolean {
  return (node.nodeKind ?? null) === 'space' && layoutLineTagIds.has(node.tagId)
}

/** 前序展平（含未分类标签；组件与判据共用同一实现） */
export function flattenSpaceAuthority(nodes: readonly SpaceAuthorityNode[]): SpaceAuthorityNode[] {
  const out: SpaceAuthorityNode[] = []
  const walk = (items: readonly SpaceAuthorityNode[]) => {
    for (const n of items) {
      out.push(n)
      walk(n.children)
    }
  }
  walk(nodes)
  return out
}

/**
 * 线候选 tagId 列表（前序；逐线查询读面的输入）。
 * `layoutLineTagIds` = 布局权威（`layoutLineTagIdsOf(segmentLayoutApi.list())`）；空集 ⇒ 无候选。
 */
export function lineCandidateTagIds(
  nodes: readonly SpaceAuthorityNode[],
  layoutLineTagIds: ReadonlySet<number>,
): number[] {
  return flattenSpaceAuthority(nodes)
    .filter(node => isLineCandidate(node, layoutLineTagIds))
    .map(n => n.tagId)
}

/** 空间叶 tagId 列表（前序；标尺标记的合法目标 = 身份 tagId） */
export function leafSpaceTagIds(nodes: readonly SpaceAuthorityNode[]): number[] {
  return flattenSpaceAuthority(nodes)
    .filter(isLeafSpaceNode)
    .map(n => n.tagId)
}

/**
 * 过渡兼容投影：把标签权威投影为旧 `SpaceNode[]` 形状。
 * 规则（可机检）：
 *  - 只投影 `nodeKind === 'space'` 的节点；其后代中已分类者作为子节点保留；未分类者丢弃；
 *  - 线性/相机字段一律 `null` / 缺省（新权威未接管前不猜值）；
 *  - 身份 = tagId（`id = tagId`），不做同值推断。
 */
export function projectSpaceNodesFromAuthority(tags: readonly SpaceAuthorityTag[]): SpaceNode[] {
  const byParent = new Map<number | null, SpaceAuthorityTag[]>()
  const byId = new Map<number, SpaceAuthorityTag>()
  for (const tag of tags) {
    byId.set(tag.id, tag)
    const key = tag.parentId ?? null
    const list = byParent.get(key) ?? []
    list.push(tag)
    byParent.set(key, list)
  }

  const project = (tag: SpaceAuthorityTag): SpaceNode | null => {
    const kind = tag.nodeKind ?? null
    if (kind === null) return null
    const children = (byParent.get(tag.id) ?? [])
      .map(project)
      .filter((child): child is SpaceNode => child !== null)
    return {
      id: tag.id,
      parentId: tag.parentId ?? null,
      type: SPACE_AUTHORITY_LEGACY_TYPE[kind],
      name: tag.name,
      chainageStart: null,
      chainageEnd: null,
      offsetX: null,
      offsetY: null,
      offsetZ: null,
      centerlineAxis: null,
      sortOrder: 0,
      ...(children.length > 0 ? { children } : {}),
    }
  }

  /**
   * 该 space 标签是否**已由嵌套投影承载** ⇒ 不得再作顶层根（否则同一 tagId 出现两次）。
   *
   * 判据与 `project` 的递归挂载条件**同源**：自 `parentId` 向上，**每一环都必须是已分类节点**
   * （`nodeKind != null`，未分类节点会被 `project` 丢弃 ⇒ 链断），且最终命中一个 space 祖先。
   *
   * 链断（含未分类中间节点、悬空 `parentId`、`parentId` 成环）⇒ 返回 false ⇒ 该节点保留为
   * **顶层根**（不丢节点）；成环按链断处理，顺带避免无限循环。
   *
   * 反例实证（2026-09-19 L4，旁路 :3236 + 真实库 275 space）：缺本判据时顶层 275 + 嵌套 274
   * = 展平 549 条 ⇒ 线候选重复（`[2, 4983, 6035, 4983, 6035]`）⇒ 管理端桩号搜索重复出卡、
   * 状态栏段数翻倍（546 而非 274）。
   */
  const carriedByNestedProjection = (tag: SpaceAuthorityTag): boolean => {
    const seen = new Set<number>([tag.id])
    let cursor = tag.parentId ?? null
    while (cursor !== null) {
      if (seen.has(cursor)) return false
      seen.add(cursor)
      const parent = byId.get(cursor)
      if (!parent || (parent.nodeKind ?? null) === null) return false
      if (parent.nodeKind === 'space') return true
      cursor = parent.parentId ?? null
    }
    return false
  }

  return tags
    .filter(tag => (tag.nodeKind ?? null) === 'space')
    .filter(tag => !carriedByNestedProjection(tag))
    .map(project)
    .filter((node): node is SpaceNode => node !== null)
}

/** 经标签权威取数并投影（不读旧表；异常向上抛，由调用方决定静默/提示） */
export async function fetchSpaceAuthorityProjection(): Promise<SpaceNode[]> {
  const res = await tagsApi.list()
  const tags = (res as { data?: SpaceAuthorityTag[] | null } | undefined)?.data ?? []
  return projectSpaceNodesFromAuthority(tags)
}
