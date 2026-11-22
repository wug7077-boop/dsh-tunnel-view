/**
 * Meshes 域 API（`/models/:id/...` 面）。
 *
 * ⚠️ **id 语义（M2 + F-qa-3，t2）**：本文件里 `/models/:id/...` 的路径参数一律是**模型 id**
 * （`Model.id`），**不是** `ModelVersion.id`——服务端 `findByModel` 直查 `Model` 表，mesh 四表
 * （MeshNode/MeshGroup/MeshGroupItem/MeshMaterialBinding）以模型 id 为唯一真相源与外键。
 * 传版本 id 的后果：该 id 无模型行 ⇒ **404 `模型不存在`**；该 id 恰好也是**别的模型**的 id（同号碰撞
 * 常态：实测 3242 个版本里 18 个无模型行、**3224 个撞到别的模型**）⇒ **200 但返回另一个模型的 mesh**，
 * 静默错数据。⇒ 参数名统一为 `modelId`（历史命名 `modelVersionId` 已退役，仅剩版本级资源定位用）。
 * 需要按**版本**取数时走版本端点（`/model-versions/:id/...`），不要把版本 id 塞进本文件。
 */
import { apiClient } from './client'
import type {
  ApiResponse,
  MeshNode,
  MeshGroup,
  MeshMaterialBinding,
  MeshMaterialResult,
} from '@shared/types'
import type { MeshConfigurationWire } from '@twin/dsh-plugin/mesh-configuration-contract'

export interface MeshBatchResourceContext {
  resourceStamp: string | null
  meshSyncRevision: number
  catalogResourceStamp: string | null
}

/** 批量 mesh 目录响应里的单模型条目（`modelId` = **模型 id**，语义同本文件头） */
export interface MeshBatchItem {
  modelId: number
  meshes: MeshNode[]
  /** 缺失（旧 host）或 null 表示无法认证此次读取代际。 */
  contextBefore?: MeshBatchResourceContext | null
  contextAfter?: MeshBatchResourceContext | null
}

/** 全局搜索单行：Mesh 字段 + 所属模型（跨模型行的模型归属；`modelId` = 模型 id，M2 真相源） */
export interface MeshSearchItem extends MeshNode {
  modelId: number
  modelName: string
}

/** 全局搜索响应 data（`GET /models/meshes/search`）：totalCount 独立 count、不受 limit 截断影响 */
export interface MeshSearchResult {
  meshes: MeshSearchItem[]
  totalCount: number
  truncated: boolean
  limit: number
}

export const meshesApi = {
  // Mesh
  list: (modelId: number) => apiClient.get<ApiResponse<MeshNode[]>>(`/models/${modelId}/meshes`),

  /**
   * Read one transaction-consistent snapshot of current mesh configuration for a model union.
   * The caller owns query lifetime and must pass its AbortSignal; ids are model ids, never version ids.
   */
  configurationSnapshot: (modelIds: number[], options?: { signal?: AbortSignal }) =>
    apiClient.post<ApiResponse<MeshConfigurationWire>>(
      '/models/meshes/configuration-snapshot',
      { modelIds },
      options?.signal ? { signal: options.signal } : undefined,
    ),

  /**
   * 批量取多个模型的 mesh 目录（3213 级候选集配套：替代逐模型 `list` 的 N 次扇出）。
   *
   * 契约：`POST /models/meshes/batch`，请求体 `{ modelIds: number[] }`（**单批 ≤256 个**，
   * 超出由调用方分批）；响应 `data.items: MeshBatchItem[]` **只含存在的模型**——
   * **响应里缺席的 modelId = 该模型不存在**（等价旧逐模型 `GET /models/:id/meshes` 的
   * 404 `模型不存在` 语义）；条目在而 `meshes` 为空数组 = 模型存在但无 mesh 数据。
   */
  listBatch: (modelIds: number[]) =>
    // 超时放宽（2026-10-09 风机旋转收口实证）：单批 128 模型在**页面冷加载窗口**
    // （3214 实例清单 + 全量 GLB 流送并发打满服务端）下实测可超缺省 10s ⇒ 整批 failed ⇒
    // 目录 partial ⇒ 槽位不渲染 + 动画宿主不挂（G4 权威缺失显式化）。批量读幂等、
    // 载荷有界 ⇒ 给 60s；空转窗口仍由并发上限（4 批）约束，无无界等待。
    apiClient.post<ApiResponse<{ items: MeshBatchItem[] }>>(
      '/models/meshes/batch',
      { modelIds },
      { timeout: 60_000 },
    ),

  /**
   * 跨模型全局搜索（P2）：keyword 命中 name / nodePath（大小写不敏感），结果按
   * modelName、nodePath 升序稳定排序；`limit` 缺省 200（服务端封顶 500）。
   * keyword trim 后为空服务端回 400「keyword 不能为空」——调用方须保证非空再发起。
   */
  search: (keyword: string, limit?: number) =>
    apiClient.get<ApiResponse<MeshSearchResult>>('/models/meshes/search', {
      params: { keyword, limit },
    }),

  update: (
    modelId: number,
    meshId: number,
    data: {
      isVisible?: boolean
      isPickable?: boolean
      hoverEnabled?: boolean
      hoverPresetId?: string | null
      sortOrder?: number
    },
  ) => apiClient.patch<ApiResponse<MeshNode>>(`/models/${modelId}/meshes/${meshId}`, data),

  /**
   * 运行时网格观测推送（TD-065/D-02：runtime-observation 来源，不清除/不删除 canonical 目录）。
   * guard 逻辑收敛于此：先取 sync-context → 带 guard 推送 → 世代过期（409）自动重取一次重试；
   * 调用点零改动。缺 guard 的裸推送服务端显式拒绝（409 mesh-sync-guard-required）。
   */
  sync: async (
    modelId: number,
    meshes: Array<{
      name: string
      nodePath: string
      meshIndex: number
      boundsMin?: number[]
      boundsMax?: number[]
      worldMatrix?: number[]
      /** glTF 身份（加载点盖章；与服务端 glb-mesh-extract 同口径；取不到即缺省） */
      gltfNodeIndex?: number
      glbNodePath?: string
      /** 几何计数（由 three.js geometry 得出） */
      vertexCount?: number
      triangleCount?: number
    }>,
  ) => {
    type SyncContext = { resourceStamp: string | null; meshSyncRevision: number }
    const fetchContext = async (): Promise<SyncContext> => {
      const env = await apiClient.get<ApiResponse<SyncContext>>(
        `/models/${modelId}/meshes/sync-context`,
      )
      return env.data
    }
    const send = (guard: SyncContext) =>
      apiClient.put<ApiResponse<Record<string, unknown>>>(`/models/${modelId}/meshes/sync`, {
        meshes,
        guard,
      })
    const guard = await fetchContext()
    try {
      return await send(guard)
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status
      if (status !== 409) throw e
      // 只允许同一资源的目录修订重试；换版/换路径必须重新加载资源，不能给旧观测换新guard。
      const fresh = await fetchContext()
      if (fresh.resourceStamp !== guard.resourceStamp) throw e
      return await send(fresh)
    }
  },

  /**
   * storage-canonical 同步入口（D-02/D-05：服务端持真实字节的权威提取；canonical 建立/修复用）。
   * 不需要客户端 guard；回执含 mesh 计划回执与新世代上下文。
   */
  syncFromStorage: async (modelId: number) => {
    const env = await apiClient.post<ApiResponse<Record<string, unknown>>>(
      `/models/${modelId}/meshes/sync-from-storage`,
      {},
    )
    return env.data
  },

  // Groups
  getGroups: (modelId: number) =>
    apiClient.get<ApiResponse<MeshGroup[]>>(`/models/${modelId}/groups`),

  createGroup: (modelId: number, data: { name: string; color?: string }) =>
    apiClient.post<ApiResponse<MeshGroup>>(`/models/${modelId}/groups`, data),

  updateGroup: (
    modelId: number,
    groupId: number,
    data: { name?: string; color?: string; sortOrder?: number },
  ) => apiClient.patch<ApiResponse<MeshGroup>>(`/models/${modelId}/groups/${groupId}`, data),

  deleteGroup: (modelId: number, groupId: number) =>
    apiClient.delete<ApiResponse<{ deleted: boolean }>>(`/models/${modelId}/groups/${groupId}`),

  addGroupItems: (modelId: number, groupId: number, meshNodeIds: number[]) =>
    apiClient.post<ApiResponse<MeshGroup>>(`/models/${modelId}/groups/${groupId}/items`, {
      meshNodeIds,
    }),

  removeGroupItems: (modelId: number, groupId: number, meshNodeIds: number[]) =>
    apiClient.delete<ApiResponse<MeshGroup>>(`/models/${modelId}/groups/${groupId}/items`, {
      data: { meshNodeIds },
    }),

  // Material Bindings
  getMaterialBindings: (modelId: number) =>
    apiClient.get<ApiResponse<MeshMaterialResult[]>>(`/models/${modelId}/material-bindings`),

  saveMaterialBindings: (
    modelId: number,
    bindings: Array<{ meshNodeId?: number; groupId?: number; presetId: string; priority: number }>,
  ) =>
    apiClient.put<ApiResponse<MeshMaterialBinding[]>>(`/models/${modelId}/material-bindings`, {
      bindings,
    }),

  // 标签聚合查询
  findByTag: (tagId: number, opts?: { recursive?: boolean; groupBy?: string }) =>
    apiClient.get<any>(`/tags/${tagId}/meshes`, { params: opts }),

  /** 各标签的 mesh 计数；空 tagIds = 全部标签（避免全量 id 拼 GET query 超头上限 → 431） */
  getTagMeshCounts: (tagIds: number[]) =>
    apiClient.post<ApiResponse<Array<{ tagId: number; count: number }>>>('/tags/mesh-counts', {
      tagIds,
    }),

  /** 按 presetId 跨模型反向查询材质绑定引用（预设删除守卫配套：查被哪些模型/网格/分组绑定） */
  bindingRefsByPreset: (presetId: string) =>
    apiClient.get<ApiResponse<BindingRefRecord[]>>('/models/material-bindings/by-preset', {
      params: { presetId },
    }),
}

/** 按 presetId 反向查询的绑定引用（对齐服务端 BindingRefRecord） */
export interface BindingRefRecord {
  modelId: number
  modelName: string
  meshNodeId: number | null
  meshName: string
  groupId: number | null
  groupName: string
  presetId: string
  priority: number
}
