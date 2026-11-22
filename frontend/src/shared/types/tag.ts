/** 组织节点类型（G2-ORG）：空间 / 分组 / 对象；`null` 或缺省 = 未分类（读取方不得按名称猜测） */
export type TagNodeKind = 'space' | 'group' | 'object'

/**
 * 空间业务角色（P0 `Tag.spaceRole`）：`single` = 单体（该空间是「一座独立构造物」，可作场景
 * `single` 主体）。**写侧白名单 = `'single' | null`**（`null` = 未标记/清空）；
 * **读侧原样透传**（未知存量值不归类、不猜测）⇒ 读面字段类型见 {@link Tag.spaceRole} 的宽口径说明。
 */
export type TagSpaceRole = 'single'

/**
 * 实例元模型引用：`id` 是**元模型 id**（既不是 Tag id，也不是模型 id / 模型版本 id）。
 * 形态对齐插件 REST `GET /tags` 的 `metaModel`。
 */
export interface TagMetaModelRef {
  id: number
  name: string
}

/**
 * 对象节点主对象（Assembly）只读引用：`id` 是 **Assembly id**。
 * 与 Tag id 数值相同也不可互换（组织域：Tag / Assembly / member 各有独立身份）。
 */
export interface TagAssemblyRef {
  id: number
  code: string
  name: string
}

export interface Tag {
  /** **Tag id**（组织节点身份；不是 Assembly id、不是模型/实例 id） */
  id: number
  name: string
  parentId: number | null
  isBuiltin: boolean
  /**
   * 实例元模型（**兼容读取**：Nest 时代 `metaModelInstance.metaModel` 信封；服务端恒等给出）。
   * 权威字段是 `TagWithCount.metaModel`；已声明语义的消费方优先读 `isInstanceTag`。
   */
  metaModelInstance?: { metaModel: TagMetaModelRef } | null
  /**
   * G7（t88）空间树**新权威**字段：组织节点类型（后端 `Tag.nodeKind`，t22 G2-ORG 交付）。
   * 未分类一律 `null`——消费方不得据名称/位置/同值数字 id 推断空间语义。
   */
  nodeKind?: TagNodeKind | null
  /**
   * **空间业务角色**（后端 `Tag.spaceRole`，P0 交付的显式单体标记）：`single` = 单体；
   * `null` = 未标记。
   *
   * ⚠️ 类型故意写成 **宽口径 `string | null`**（不是 `TagSpaceRole | null`）：读面**原样透传**
   * 未知存量值（不归类、不猜测，与 `nodeKind` 同款纪律）⇒ 消费方遇「非空且非 `single`」的值
   * **必须按「未知」处理**（不得当成 `null`/未标记，也不得据名称猜角色）。
   * 写侧白名单仍严格 = `TagSpaceRole | null`（见 `@shared/api/tags` 的 `tagsApi.update`）。
   * 判据/展示口径见 `admin/domains/tags/spaceRoleEdit.ts`（单一实现）。
   */
  spaceRole?: string | null
  /** 创建时间（ISO 字符串；`GET /tags` 返回）。⚠️ Tag **没有** updatedAt/revision（见 `TAG_QUERY_CAPABILITIES.revision`） */
  createdAt?: string
}

/**
 * `GET /tags` 返回的标签记录（**契约唯一权威 = 插件 REST 实测键**）。
 *
 * 权威契约字段（t2 定案；插件 `dsh-plugin/src/features/tags/provider.ts` 单点产出）：
 *   `id, name, parentId, isBuiltin, nodeKind, assemblyId, assembly, createdAt,
 *     modelCount, metaModel, isInstanceTag`
 *
 * 兼容读取字段（恒等给出，**不得作为唯一依据**）：
 *   `_count.models`（= `modelCount`）、`metaModelInstance.metaModel`（= `metaModel`）
 *   ——保留只为 Nest 时代消费点与共享 `TagTreeNode` 透传不被打断。
 *
 * 入口分工（**勿混淆**）：
 *  - 计数读取：`@shared/api/tags` 的 `tagModelCount()`（唯一口径，**禁止就地各读各的**）；
 *  - 归一化：同文件的 `normalizeTag()` / `normalizeTagList()`（**按需**，供不可信输入，默认路径不调用）。
 *
 * 类型层宽容说明（有意）：`_count` 在本类型上仍为**必填**、`modelCount` 为**可选**——这与
 * 「`modelCount` 是权威」并不矛盾：`_count` 必填仅为兼容跨端共享的
 * `@shared/utils/tag-tree.ts` 的 `TagTreeNode._count` 透传（该文件属共享契约面，本批不动，
 * 避免与 tree-state 邻接改动冲突）；读取语义的权威仍由 `tagModelCount()` 收敛为 `modelCount`。
 */
export interface TagWithCount extends Tag {
  /**
   * **权威模型计数**（插件 REST `GET /tags` 实测字段；= 服务端 `_count.models` 的关系计数）。
   * 消费一律经 `tagModelCount()`（单一口径）；不要直接写 `tag._count?.models ?? 0`。
   */
  modelCount?: number
  /**
   * **兼容读取**（Nest 时代 `_count.models` 信封）。服务端与 `modelCount` 恒等给出；
   * 保留原因：共享 `TagTreeNode` 透传与既有消费点不被打断。**不作为权威取值**。
   */
  _count: { models: number }
  /** 是否为元模型实例标签（不可作为父标签） */
  isInstanceTag?: boolean
  /** **权威**实例元模型（插件 REST `GET /tags` 字段；非实例标签 ⇒ `null`） */
  metaModel?: TagMetaModelRef | null
  /**
   * 对象节点主对象 **Assembly id**（与 `assembly.id` 同值；插件 REST `GET /tags` 字段）。
   * ⚠️ 不是 Tag id、不是模型 id、不是模型版本 id（M2：模型身份 = model id，版本 id 只做资源定位）。
   */
  assemblyId?: number | null
  /**
   * 对象节点主对象 **Assembly 引用**（只读最小形态 `id/code/name`；F1 / WP-2）。
   * 非对象节点或未挂载 ⇒ `null`。展示名取 `name`（见 `admin/domains/tags/tagIdentity.ts`）。
   */
  assembly?: TagAssemblyRef | null
}

/**
 * `GET /tags` 查询能力现状（**实测登记：缺口显式写出，不伪造端点**）。
 *
 * 依据：U0 基线 §3.2/§3.3（规模与数据面读数唯一权威）与实施计划 §5（查询能力与性能）。
 * 用途：工作台/详情/待整理据此表达「哪些能力由客户端投影、哪些确实没有」，避免各自发明兼容分支；
 * 缺口补齐时只改本常量与实现，不改消费方判断。
 */
export interface TagQueryCapabilities {
  /** 全量列表可用：`GET /tags`（`tagsApi.list()`），**无 query 参数** */
  fullList: true
  /** 服务端范围过滤（按父/子树/对象类型）：**无** ⇒ 范围与祖先路径一律由 `parentId` 客户端投影 */
  scopeFilter: 'client-projection'
  /** 分页：**无** ⇒ 单次返回全量（规模/耗时读数见 U0 基线 §3.2；本轮不新增分页端点） */
  pagination: 'none'
  /** 稳定修订（乐观并发 / 失效刷新所需）：**无** ⇒ Tag 表只有 `createdAt`，无 `updatedAt`/revision */
  revision: 'none'
  /** 细粒度域权限（ACL）：**无** ⇒ 平台当前仅登录态门禁，不得据此虚构「无权」判定 */
  acl: 'login-gate-only'
}

export const TAG_QUERY_CAPABILITIES: TagQueryCapabilities = {
  fullList: true,
  scopeFilter: 'client-projection',
  pagination: 'none',
  revision: 'none',
  acl: 'login-gate-only',
}
