import type { TagWithCount } from '@shared/types'
import { ancestorChain } from './tagKind'
import { memberDetailKind, tagEntityIdentity } from './tagIdentity'

/**
 * F2：**未归属列表（只读派生）** —— 设计 L30 语义，**不得新增表**。
 *
 * 设计原文（`2026-09-12-tag-spatial-organization-domain-design.md:30`）：
 * > 未挂树的 Assembly 显示于派生的"未归属对象"列表，该列表不是新空间。
 * > 对象已挂树但没有空间祖先时，也明确标记未归属空间。
 *
 * ⇒ 两个语义**不同**、不可互相抵消：
 * - ① `deriveUnassignedAssemblies`：**没有被任何 `object` 标签引用**的 Assembly（未挂树）；
 * - ② `deriveUnassignedTags`：`nodeKind === 'object'` 且**沿父链无 `space` 祖先**的标签（已挂树但未归属空间）。
 *
 * 两处的「对象」一律是**持久对象节点**（`memberDetailKind(t) === 'persistent-node'`）：实例身份
 * （`isInstanceTag` ∨ `metaModelInstance`）**优先于** `nodeKind`，与 `workbenchLists` 的同口径修复
 * （F1）一致 —— 否则「`nodeKind='object'` ∧ 实例身份」的记录会被当成对象节点，既进「无空间归属」，
 * 又让其装配被算作"已被引用"而不进「未挂树对象」。行键一律走 `tagEntityIdentity(t).key`
 * （持久节点 `tag:<id>` / 摆放实例 `member:<id>`），本文件不再另拼键格式。
 *
 * U2（t4，2026-09-16）在本文件追加**四类待整理队列**（UI-09）：
 * 类别**可重叠**（同一对象可能同时命中多项），`counts` 之和**不是**全局对象总数，
 * 因此另行给出 `distinctEntityKeys.length`（去重口径）；类别判定一律读**显式字段**，不猜类型。
 */

export interface AssemblyRef {
  id: number
  code: string
  name: string
}

/**
 * 最近的空间祖先（沿 `parentId` 上溯首个 `nodeKind === 'space'`）。
 * 断链/未知父/成环 ⇒ 停止并返回 `null`（**不猜测**）。
 */
export function nearestSpaceAncestorId(tagId: number, tags: TagWithCount[]): number | null {
  const chain = ancestorChain(tags, tagId)
  if (chain.unresolvedParentId !== null || chain.cycleAtId !== undefined) return null
  const byId = new Map(tags.map(t => [t.id, t]))
  for (const ancestorId of chain.ancestorIds) {
    const node = byId.get(ancestorId)
    if (node?.nodeKind === 'space' && memberDetailKind(node) === 'persistent-node') return node.id
  }
  return null
}

/**
 * ② 已挂树但无空间祖先的**持久对象节点**（未归属空间清单）。
 * 判据与 `workbenchLists.listBusinessObjects`（F1 修复）同源：实例身份不是对象节点。
 */
export function deriveUnassignedTags(tags: TagWithCount[]): TagWithCount[] {
  return tags.filter(
    t =>
      t.nodeKind === 'object' &&
      memberDetailKind(t) === 'persistent-node' &&
      nearestSpaceAncestorId(t.id, tags) === null,
  )
}

/** ① 未被任何**持久对象节点**引用的 Assembly（未挂树清单） */
export function deriveUnassignedAssemblies(
  assemblies: AssemblyRef[],
  tags: TagWithCount[],
): AssemblyRef[] {
  const referenced = new Set<number>()
  for (const t of tags) {
    if (t.nodeKind !== 'object') continue
    // 实例身份对装配的引用不算「已挂树」（判据收口在 `tagIdentity.memberDetailKind`，不另立判据）
    if (memberDetailKind(t) !== 'persistent-node') continue
    const id = t.assembly?.id
    if (typeof id === 'number') referenced.add(id)
  }
  return assemblies.filter(a => !referenced.has(a.id))
}

// ─────────────────────────── U2：四类待整理（UI-09） ───────────────────────────

/**
 * 待整理类别（与 UI 说明 §5.3 的四行一一对应）：
 * - `unclassified`：未分类标签（`nodeKind == null` **且非摆放实例**，**只按显式字段判**）；
 * - `unassigned-assembly`：未挂树对象（记录身份 = **Assembly**）；
 * - `no-space`：有主对象节点但沿父链无有效空间祖先（记录身份 = Tag→Assembly）；
 * - `broken-reference`：对象不存在 / 引用失效 / 关系异常（**不自动删除**）。
 */
export type PendingKind = 'unclassified' | 'unassigned-assembly' | 'no-space' | 'broken-reference'

export const PENDING_KINDS: PendingKind[] = [
  'unclassified',
  'unassigned-assembly',
  'no-space',
  'broken-reference',
]

export const PENDING_KIND_LABEL: Record<PendingKind, string> = {
  unclassified: '未分类标签',
  'unassigned-assembly': '未挂树对象',
  'no-space': '无空间归属',
  'broken-reference': '失效关联',
}

export const PENDING_KIND_HINT: Record<PendingKind, string> = {
  unclassified:
    '尚未确认类型（nodeKind 为空）；摆放实例不计入本队列（其 nodeKind 为空是正常终态）。处理：单条/选中批量确认类型。',
  'unassigned-assembly': '业务对象不存在主对象节点。处理：查看对象；创建节点后再关联。',
  'no-space': '有主对象节点但沿父链没有有效空间祖先。处理：查看完整路径与既有父级编辑入口。',
  'broken-reference':
    '对象不存在、引用失效或关系异常。处理：查看原记录、修复类型/对象关联；不自动删除。',
}

/**
 * 单条待整理记录。
 * `key` = 稳定实体键（`tag:<id>` / `assembly:<id>`），**不是**裸数字 id：
 * 同值 Tag id 与 Assembly id 不得互相顶替（组织域身份规则）。
 */
export interface PendingRecord {
  kind: PendingKind
  key: string
  name: string
  /** 关联标签（Tag 身份，可空：未挂树对象只有 Assembly 身份） */
  tagId: number | null
  /** 关联业务对象（Assembly 身份，**不是** Tag id） */
  assemblyId: number | null
  /** 业务编号（Assembly code），无则 null */
  code: string | null
  /** 人可读诊断原因（来自显式字段/真实父链，不用名称猜） */
  reason: string
}

export interface PendingQueues {
  byKind: Record<PendingKind, PendingRecord[]>
  counts: Record<PendingKind, number>
  /** 去重后的实体键：类别数**不能相加**当全局对象总数（UI 说明 §5.3 / 计划 §3.4） */
  distinctEntityKeys: string[]
}

/** 逐类派生四类待整理；纯函数，不修改入参、不写任何持久字段 */
export function buildPendingQueues(tags: TagWithCount[], assemblies: AssemblyRef[]): PendingQueues {
  const byKind: Record<PendingKind, PendingRecord[]> = {
    unclassified: [],
    'unassigned-assembly': [],
    'no-space': [],
    'broken-reference': [],
  }

  for (const t of tags) {
    if (t.nodeKind != null) continue
    /**
     * 摆放实例（实例标签）**不进**未分类队列：它的 `nodeKind == null` 是**正常终态**
     * （场景记录不参与组织类型分类），不是"待确认类型"。
     * 旧实现把它列进来并加一句提示 —— 实测全库 3213/3216 条都是它，队列失去可操作性。
     */
    if (memberDetailKind(t) === 'member-detail') continue
    byKind.unclassified.push({
      kind: 'unclassified',
      key: tagEntityIdentity(t).key,
      name: t.name,
      tagId: t.id,
      assemblyId: t.assembly?.id ?? null,
      code: t.assembly?.code ?? null,
      reason: '未分类',
    })
  }

  for (const a of deriveUnassignedAssemblies(assemblies, tags)) {
    byKind['unassigned-assembly'].push({
      kind: 'unassigned-assembly',
      key: `assembly:${a.id}`,
      name: a.name,
      tagId: null,
      assemblyId: a.id,
      code: a.code,
      reason: '业务对象不存在主对象节点',
    })
  }

  /**
   * 失效关联的去重入口（R1b）：同一节点可能同时命中「父链断链」与「缺主对象引用/引用失效」
   * 两条规则，它们是**同一队列里的同一条记录** —— 合并理由而不是列两行（验收要求两队列互斥、
   * 不重复计数）。
   */
  const brokenByKey = new Map<string, PendingRecord>()
  const pushBroken = (record: PendingRecord) => {
    const existing = brokenByKey.get(record.key)
    if (!existing) {
      brokenByKey.set(record.key, record)
      return
    }
    if (!existing.reason.includes(record.reason)) {
      existing.reason = `${existing.reason}；${record.reason}`
    }
  }

  // 逐节点上溯共享一份 id→tag 索引（循环内逐次重建在全量标签下是秒级成本）
  const byId = new Map(tags.map(t => [t.id, t]))
  for (const t of deriveUnassignedTags(tags)) {
    const { unresolvedParentId, cycleAtId } = ancestorChain(tags, t.id, byId)
    if (cycleAtId !== undefined) {
      pushBroken({
        kind: 'broken-reference',
        key: tagEntityIdentity(t).key,
        name: t.assembly?.name ?? t.name,
        tagId: t.id,
        assemblyId: t.assembly?.id ?? null,
        code: t.assembly?.code ?? null,
        reason: `父链成环（重复节点 #${cycleAtId}），无法解析空间归属`,
      })
      continue
    }
    // 分类口径与 U1 `resolveViewSwitch` 对齐（ui-spec §5.3）：
    // 父链**断链** ⇒ 关系异常 ⇒ 失效关联；链路完整但确实无空间祖先 ⇒ 无空间归属。
    // （旧实现把两者都塞进 no-space，只在文案里区分 ⇒ 同一节点在树提示与待整理里结论相反。）
    if (unresolvedParentId !== null) {
      pushBroken({
        kind: 'broken-reference',
        key: tagEntityIdentity(t).key,
        name: t.assembly?.name ?? t.name,
        tagId: t.id,
        assemblyId: t.assembly?.id ?? null,
        code: t.assembly?.code ?? null,
        reason: `父链断链（缺少 #${unresolvedParentId}），无法解析空间归属`,
      })
      continue
    }
    byKind['no-space'].push({
      kind: 'no-space',
      key: tagEntityIdentity(t).key,
      name: t.assembly?.name ?? t.name,
      tagId: t.id,
      assemblyId: t.assembly?.id ?? null,
      code: t.assembly?.code ?? null,
      reason: '沿父链没有有效的空间祖先',
    })
  }

  for (const t of tags) {
    if (t.nodeKind !== 'object') continue
    // 实例身份不是对象节点 ⇒ 用「对象关系异常」判它是**类别错误**（同上，判据收口于 `memberDetailKind`）
    if (memberDetailKind(t) !== 'persistent-node') continue
    const assemblyId = t.assemblyId ?? t.assembly?.id ?? null
    if (assemblyId === null) {
      pushBroken({
        kind: 'broken-reference',
        key: tagEntityIdentity(t).key,
        name: t.name,
        tagId: t.id,
        assemblyId: null,
        code: null,
        reason: '对象节点缺少主对象引用（关系异常）',
      })
      continue
    }
    if (!t.assembly) {
      pushBroken({
        kind: 'broken-reference',
        key: tagEntityIdentity(t).key,
        name: t.name,
        tagId: t.id,
        assemblyId,
        code: null,
        reason: `引用的业务对象 #${assemblyId} 不存在或不可读（引用失效）`,
      })
    }
  }

  byKind['broken-reference'] = [...brokenByKey.values()]

  const counts = {
    unclassified: byKind.unclassified.length,
    'unassigned-assembly': byKind['unassigned-assembly'].length,
    'no-space': byKind['no-space'].length,
    'broken-reference': byKind['broken-reference'].length,
  } satisfies Record<PendingKind, number>

  const distinct = new Set<string>()
  for (const kind of PENDING_KINDS) for (const r of byKind[kind]) distinct.add(r.key)

  return { byKind, counts, distinctEntityKeys: [...distinct] }
}
