import type { TagWithCount } from '@shared/types'
import { memberDetailKindOf, type MemberDetailKind } from '@shared/utils/tag-class'

/**
 * F1 剩余子句：**对象名称取 Assembly** + **摆放实例与持久树节点区分**。
 *
 * 语义（任务书 F1 句尾）：
 * - 对象节点（`nodeKind === 'object'`）挂有主对象 Assembly 时，展示名取 **Assembly.name**（不是标签名）；
 * - 未挂 Assembly 时回退标签名，**不编造** code/name；
 * - 非对象类型（space/group/未分类）一律用标签名，不取 Assembly；
 * - 「摆放实例」（实例标签 / 带 `metaModelInstance` 的查询产物）与「持久树节点」须可区分。
 *
 * U1（t3，2026-09-16）新增**带实体类别的稳定身份**（计划 §3.5 / UI 说明 §2）：
 * 树节点、业务对象（Assembly）与成员记录即使数值 id 相同也**不得互相串选**，
 * 因此选择/展开/范围状态一律以 `<实体类别>:<id>` 为键，而不是裸数字 id。
 */

export interface AssemblyRef {
  id: number
  code: string
  name: string
}

/** 摆放实例 与 持久树节点 的二分类型 —— **再导出共享单一实现**（原定义处已收口） */
export type { MemberDetailKind } from '@shared/utils/tag-class'

type NameSource = Pick<TagWithCount, 'name' | 'nodeKind' | 'assembly'>
type CodeSource = Pick<TagWithCount, 'nodeKind' | 'assembly'>
type KindSource = Pick<TagWithCount, 'isInstanceTag' | 'metaModelInstance'>

/** 展示名：对象节点挂 Assembly ⇒ Assembly.name；否则标签名 */
export function objectDisplayName(tag: NameSource): string {
  if (tag.nodeKind === 'object' && tag.assembly?.name) return tag.assembly.name
  return tag.name
}

/** Assembly 业务编码（仅对象节点且已挂载时给出，否则 null） */
export function objectAssemblyCode(tag: CodeSource): string | null {
  return tag.nodeKind === 'object' ? (tag.assembly?.code ?? null) : null
}

/**
 * 摆放实例 与 持久树节点 的区分判定。
 *
 * **判据已收口到 `@shared/utils/tag-class#memberDetailKindOf`**（2026-09-22）：此处只做委托，
 * 不再各自实现 —— 旧实现与本函数同式但与插件侧读面分叉（那边只看 `isInstanceTag`），
 * 两路信号（`isInstanceTag` ∨ `metaModelInstance`）的并集是唯一口径。
 */
export function memberDetailKind(tag: KindSource): MemberDetailKind {
  return memberDetailKindOf(tag)
}

/** 实体类别：树节点（持久标签）/ 业务对象（Assembly）/ 摆放实例 */
export type TreeEntityCategory = 'tag' | 'assembly' | 'member'

/**
 * 稳定身份：`category` 参与相等判定与键值，**数值 id 相同但类别不同 ⇒ 不相等**。
 * Tag #41、Assembly #41、成员 #41 分别是 `tag:41` / `assembly:41` / `member:41`。
 */
export interface TreeEntityIdentity {
  category: TreeEntityCategory
  id: number
  key: string
}

/** 稳定键：`<实体类别>:<id>` */
export function entityKey(category: TreeEntityCategory, id: number): string {
  return `${category}:${id}`
}

/** 标签实体身份：摆放实例 ⇒ `member`，其余持久节点 ⇒ `tag` */
export function tagEntityIdentity(
  tag: Pick<TagWithCount, 'id' | 'isInstanceTag' | 'metaModelInstance'>,
): TreeEntityIdentity {
  const category: TreeEntityCategory = memberDetailKind(tag) === 'member-detail' ? 'member' : 'tag'
  return { category, id: tag.id, key: entityKey(category, tag.id) }
}

/** 业务对象（Assembly）身份 —— 树中不以其数值 id 匹配标签节点 */
export function assemblyEntityIdentity(assemblyId: number): TreeEntityIdentity {
  return { category: 'assembly', id: assemblyId, key: entityKey('assembly', assemblyId) }
}

/** 身份相等：类别 + id 同时相等；`null` 只与 `null` 相等 */
export function sameEntityIdentity(
  a: TreeEntityIdentity | null,
  b: TreeEntityIdentity | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.category === b.category && a.id === b.id
}
