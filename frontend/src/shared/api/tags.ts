/**
 * tags 域公开 API 客户端（组织权威：Tag `nodeKind` + `parentId`）。
 *
 * 路由契约（**旧路由必须保持**）：`GET /tags`、`POST /tags`、`PUT /tags/:id`、`DELETE /tags/:id`；
 * `apiClient` 已解包为 `{ code, data, message }` 信封，取 `.data` 即业务载荷。
 *
 * 信封契约（t2 定案）：`GET /tags` 的**唯一权威 = 插件 REST 实测字段**
 * `modelCount / metaModel / assemblyId / assembly / nodeKind / isInstanceTag / createdAt`；
 * `_count.models` 与 `metaModelInstance.metaModel` 为**兼容读取**（服务端恒等给出，不作为权威）。
 * 分两类入口（**勿混淆**）：
 *  · `tagModelCount(tag)` —— 模型计数的**唯一读取口径**（权威 `modelCount` 优先、`_count.models` 兜底）；
 *    新代码与改动点一律经此，**不要**再写 `tag._count?.models ?? 0`（历史遗留的直接读取点另行收敛）。
 *  · `normalizeTag()` / `normalizeTagList()` —— **按需**归一化（权威取值 + 兼容信封恒等补出 + 保留未知字段），
 *    供「旧缓存 / 夹具 / 工具面 `tw_tag_list` / 非 `GET /tags` 来源」等**宽进**输入；**默认路径不调用**。
 * `tagsApi.list()` 是**薄传输**：原样返回 `GET /tags` 响应，**不自动归一化** —— 服务端已按上述权威字段
 * 给出，消费方直接消费即可；仅当输入形态不可信时才调用归一化。
 * 查询能力缺口（无范围参数 / 无分页 / 无修订 / 无 ACL）显式登记在 `TAG_QUERY_CAPABILITIES`。
 */
import { apiClient } from './client'
import { HEAVY_READ_TIMEOUT_MS } from './timeouts'
import type {
  ApiResponse,
  Tag,
  TagAssemblyRef,
  TagMetaModelRef,
  TagNodeKind,
  TagSpaceRole,
  TagWithCount,
} from '@shared/types'

export interface TagObjectAnchorResult {
  ok: true
  created: boolean
  anchor: { tagId: number; name: string; parentId: number }
}

export const tagsApi = {
  /** 标签权威全量列表（含模型计数；范围/搜索/分页由消费方在客户端投影——服务端无这些参数）。
   *  全量响应当前 1.17MB ⇒ 走重型读超时（全局 10s 在并发下会被误判成失败）。 */
  list: () =>
    apiClient.get<ApiResponse<TagWithCount[]>>('/tags', { timeout: HEAVY_READ_TIMEOUT_MS }),

  create: (data: { name: string; parentId?: number }) =>
    apiClient.post<ApiResponse<Tag>>('/tags', data),

  /** 同事务创建对象节点及主对象引用；相同请求重试返回同一节点。 */
  attachObject: (data: { assemblyId: number; parentId: number; name: string }) =>
    apiClient.post<ApiResponse<TagObjectAnchorResult>>('/tags/object-anchors', data),

  /**
   * G2-ORG 组织写入（同 `updateOrganization` 语义）：未给字段 = 不改，显式 `null` = 清空。
   * `nodeKind`/`assemblyId` 为 F2 单标签类型入口所需（对象节点必须同时给 `assemblyId`）。
   * `spaceRole`（P0）：写侧白名单 = `'single' | null`；**仅 `nodeKind=space` 的标签可标**
   * （服务端在同一事务内硬校验，非 space ⇒ 400 字段级错误，**不自动升格 `nodeKind`**）。
   */
  update: (
    id: number,
    data: {
      name?: string
      parentId?: number | null
      nodeKind?: TagNodeKind | null
      assemblyId?: number | null
      spaceRole?: TagSpaceRole | null
    },
  ) => apiClient.put<ApiResponse<Tag>>(`/tags/${id}`, data),

  delete: (id: number) => apiClient.delete<ApiResponse<{ deleted: boolean }>>(`/tags/${id}`),
}

/**
 * `tagModelCount()` 入参：**只要求两个可读计数键**（宽进）。
 * 便于旧缓存 / 夹具 / 工具面 `tw_tag_list` 数据复用同一读取口径，不必先补全整条记录。
 */
export interface TagCountReadable {
  /** **权威**模型计数（插件 REST 字段） */
  modelCount?: number | null
  /** 兼容读取：Nest 时代 `_count.models` 信封（服务端恒等给出） */
  _count?: { models?: number | null } | null
}

/**
 * `GET /tags` 单条记录的**宽进形态**（归一化入参）：核心键必给，其余可选——
 * 兼容「旧缓存 / 夹具 / 工具面 `tw_tag_list`」等历史形态，不改调用方代码即可归一。
 */
export interface TagListRecordLike extends TagCountReadable {
  id: number
  name: string
  parentId: number | null
  isBuiltin?: boolean
  nodeKind?: TagNodeKind | null
  assemblyId?: number | null
  assembly?: TagAssemblyRef | null
  /** 空间业务角色（P0；读面原样透传，未知存量值不归类） */
  spaceRole?: string | null
  createdAt?: string
  isInstanceTag?: boolean
  /** **权威**实例元模型（插件 REST 字段；非实例标签 ⇒ null） */
  metaModel?: TagMetaModelRef | null
  /** 兼容读取：Nest 时代 `metaModelInstance.metaModel` 信封 */
  metaModelInstance?: { metaModel: TagMetaModelRef } | null
}

/**
 * **模型计数唯一读取口径**：`modelCount`（插件 REST 权威字段）优先，`_count.models` 兼容兜底。
 *
 * 为什么要单独一个函数：D1 静默失效的根因就是「同一事实有两处读取口径」——服务端给
 * `modelCount`、前端读 `_count.models`，谁都读不到对方的字段且**都不报错**。现在服务端两键
 * 恒等给出（单点派生），本函数把**读取**也收敛到一处：消费方（工作台模型数列、详情、待整理、
 * 定位）一律经它取值，不再各自写 `tag._count?.models ?? 0`。
 *
 * 冲突时以 `modelCount` 为准（权威，按 t2 定案）。
 */
export function tagModelCount(tag: TagCountReadable | null | undefined): number {
  const authoritative = tag?.modelCount
  if (typeof authoritative === 'number' && Number.isFinite(authoritative)) return authoritative
  const compat = tag?._count?.models
  return typeof compat === 'number' && Number.isFinite(compat) ? compat : 0
}

/**
 * **共享归一化（唯一入口）**：REST 真实响应 → 契约形态 `TagWithCount`。
 *
 * 规则：
 *  - 权威取值 = `modelCount` / `metaModel`（兼容键缺失也能得到正确结果）；
 *  - 兼容信封 `_count` / `metaModelInstance` **恒等补出**（服务端本来就给，此处保证消费方
 *    无论如何都能读到 Nest 时代字段，共享 `TagTreeNode` 透传不被打断）；
 *  - `isInstanceTag` 缺省按 `metaModel != null` 推导（与 Nest `metaModelInstance != null` 同义）；
 *  - 用 `...record` 保留服务端后续新增字段，**不静默丢字段**；
 *  - **不臆造**：`assembly`/`assemblyId`/`nodeKind` 缺失即 `null`，不按名称、不按同值 id 猜测。
 */
export function normalizeTag(record: TagListRecordLike): TagWithCount {
  const modelCount = tagModelCount(record)
  const metaModel = record.metaModel ?? record.metaModelInstance?.metaModel ?? null
  return {
    ...record,
    id: record.id,
    name: record.name,
    parentId: record.parentId,
    isBuiltin: record.isBuiltin ?? false,
    nodeKind: record.nodeKind ?? null,
    assemblyId: record.assemblyId ?? null,
    assembly: record.assembly ?? null,
    // 读面原样透传：`null`/缺失 ⇒ `null`（未标记）；**未知存量值原样保留**（不归类、不猜测）
    spaceRole: record.spaceRole ?? null,
    createdAt: record.createdAt,
    isInstanceTag: record.isInstanceTag ?? metaModel != null,
    modelCount,
    metaModel,
    _count: { models: modelCount },
    metaModelInstance: metaModel == null ? null : { metaModel },
  }
}

/** 列表归一化（同 `normalizeTag`，逐条） */
export function normalizeTagList(records: readonly TagListRecordLike[]): TagWithCount[] {
  return records.map(normalizeTag)
}

/**
 * `GET /tags` 拉取失败分类 —— 用于把「局部失败 / 权限不足」与**合法空集**分开（UI-16）。
 *
 * 口径（U0 基线 §3.1/§3.3）：
 *  - **合法空集不是失败**：请求成功且 `data` 为空数组 ⇒ 本函数不参与判断（不要拿它判空）；
 *  - 平台当前**没有**细粒度域权限（只有登录态门禁）⇒ `401` 是真实可达的「未授权」；
 *    `403` 仅在网关/中间层给出时出现，保留语义但**不得**据此虚构 ACL 判定；
 *  - `offline` = axios 无 `response`（断连/超时/CORS），与「服务端明确报错」区分；
 *  - 只看 HTTP 状态，**不解析中文文案**（避免第二套错误语义）。
 */
export type TagListFailureKind = 'unauthorized' | 'forbidden' | 'offline' | 'error'

export function classifyTagListFailure(err: unknown): TagListFailureKind {
  const shape = err as { response?: { status?: number }; status?: number } | null | undefined
  const status = shape?.response?.status ?? shape?.status
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === undefined) return 'offline'
  return 'error'
}
