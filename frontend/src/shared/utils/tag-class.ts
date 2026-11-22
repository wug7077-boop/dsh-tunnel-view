/**
 * 标签的**归一类型判据**（单一实现，2026-09-22 收口）。
 *
 * 为什么必须只有一处：同一条判据此前散在三处（插件 `features/tags/provider.ts#tagClassOf`、
 * 工作台 `domains/tags/tagIdentity.ts#memberDetailKind`、`domains/tags/tagKind.ts#toTagKind`），
 * 且已经分叉 —— admin 侧用「`isInstanceTag` **∨** `metaModelInstance`」两路信号，插件侧只看
 * `isInstanceTag`；在"上游只给 `metaModelInstance`"的载荷上，同一标签会被判成
 * `member-detail`（UI）与 `unclassified`（读面 tagClass）。
 *
 * 判据（依术语表「标签类型视图」`:132`）：**成员明细的判据是实例身份，不是 `nodeKind`** ——
 * 成员明细的 `nodeKind` 恒为空且属**正常终态**；旧口径据此把全库 3213 条成员明细算进「未分类」
 * （真正未分类仅 3 条）已于 2026-09-20 修正，不得回退。
 *
 * 两路信号取**并集**（任一为真即成员明细）：`isInstanceTag === true` **或** `metaModelInstance != null`
 * —— 读面数据两种字段都可能出现（插件域字段 / Nest 时代兼容信封），只看一路会在跨面载荷上分叉。
 */

/** 成员明细 与 持久树节点 的二分（与工作台既有词汇一致） */
export type MemberDetailKind = 'persistent-node' | 'member-detail'

/**
 * 归一类型（六项类型过滤的口径；`all` 是过滤取值，不是类型）：
 * 三业务类型 + **成员明细** + 未分类。
 *
 * 命名：`member-detail` 取术语表条目名与登记别名 `member-detail` 的字面值
 * （工作台内部的 UI 词汇是 `member`，由 `toTagKind` 映射，不另立判据）。
 */
export type TagClass = 'space' | 'group' | 'object' | 'member-detail' | 'unclassified'

/** 判据输入的最小面：实例身份两路信号 + `nodeKind` */
export interface TagClassSource {
  nodeKind?: string | null
  isInstanceTag?: boolean | null
  metaModelInstance?: unknown
}

/**
 * **成员明细判据（唯一实现）**：`isInstanceTag === true` **或** `metaModelInstance != null`。
 *
 * 注意 `=== true` 的严格比较：`undefined`/`null`/缺键一律不算（缺键不等于真）。
 */
export function isMemberDetail(tag: TagClassSource | null | undefined): boolean {
  if (!tag) return false
  return tag.isInstanceTag === true || tag.metaModelInstance != null
}

/** 二分：成员明细 / 持久树节点（组织树只投影后者） */
export function memberDetailKindOf(tag: TagClassSource | null | undefined): MemberDetailKind {
  return isMemberDetail(tag) ? 'member-detail' : 'persistent-node'
}

/**
 * 归一类型：**成员明细优先**（身份判据），其余按 `nodeKind`（`space`/`group`/`object`），
 * 其余一律 `unclassified`（未知存量值原样归类为未分类，**不猜测**）。
 */
export function tagClassOf(tag: TagClassSource | null | undefined): TagClass {
  if (!tag) return 'unclassified'
  if (isMemberDetail(tag)) return 'member-detail'
  const kind = tag.nodeKind
  return kind === 'space' || kind === 'group' || kind === 'object' ? kind : 'unclassified'
}
