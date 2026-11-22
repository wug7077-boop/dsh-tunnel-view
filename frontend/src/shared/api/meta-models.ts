import { apiClient } from './client'
import { HEAVY_READ_TIMEOUT_MS } from './timeouts'
import type { ApiResponse } from '@shared/types/api'
import type {
  MetaModelItem,
  MetaModelDetail,
  PresignUploadDto,
  PresignUploadResult,
  CreateInstanceDto,
  CreateInstanceResult,
  BatchCreateInstanceDto,
  BatchCreateInstanceResult,
  InstanceTagRenderInfo,
  ModuleSelectionPreview,
  ModuleSelectionPreviewRequest,
} from '@shared/types/meta-model'

export const metaModelsApi = {
  /** 元模型列表 */
  list: () => apiClient.get<ApiResponse<MetaModelItem[]>>('/meta-models'),

  /**
   * D-03 稳定实例归属批量读面（POST-as-read）：按 MetaModelInstance.id 查归属
   * （存在性不依赖 isCurrent；resolved 行携带 modelId；不存在的实例不返回行）。
   * 换轴 v3 权威源（动画候选/大屏双面之一）。
   */
  listInstanceOwners: (instanceIds: number[]) =>
    apiClient.post<
      ApiResponse<
        Array<
          | { instanceId: number; status: 'resolved'; metaModelId: number; modelId: number }
          | { instanceId: number; status: 'model-missing'; metaModelId: number }
          | { instanceId: number; status: 'owner-ambiguous'; metaModelId: number }
        >
      >
    >('/meta-models/instance-owners', { instanceIds }),

  /** 创建元模型 */
  create: (name: string, codePrefix?: string) =>
    apiClient.post<ApiResponse<MetaModelItem>>('/meta-models', { name, codePrefix }),

  /** 更新元模型(name 可修改；codePrefix = 实例代号前缀；isDecorative 标记纯装饰构件；
   *  装配编码覆盖字段已退役，历史读面保留) */
  update: (
    id: number,
    data: {
      name?: string
      codePrefix?: string
      isDecorative?: boolean
    },
  ) => apiClient.patch<ApiResponse<MetaModelItem>>(`/meta-models/${id}`, data),

  /** 元模型详情（含版本和实例） */
  get: (id: number) => apiClient.get<ApiResponse<MetaModelDetail>>(`/meta-models/${id}`),

  /** 删除元模型 */
  delete: (id: number) => apiClient.delete<ApiResponse<{ message: string }>>(`/meta-models/${id}`),

  /** 上传新版本（获取 presign URL） */
  presignUpload: (metaModelId: number, dto: PresignUploadDto) =>
    apiClient.post<ApiResponse<PresignUploadResult>>(
      `/meta-models/${metaModelId}/versions/presign-upload`,
      dto,
    ),

  /** 确认上传完成 */
  confirmUpload: (versionId: number) =>
    apiClient.post<ApiResponse<{ fileSize: number }>>(`/meta-models/versions/${versionId}/confirm`),

  /** 发布版本（更新所有实例标签） */
  publish: (metaModelId: number, versionId: number) =>
    apiClient.post<ApiResponse<{ message: string; instanceCount: number }>>(
      `/meta-models/${metaModelId}/versions/${versionId}/publish`,
    ),

  /** 获取版本下载 URL */
  getDownloadUrl: (versionId: number) =>
    apiClient.get<ApiResponse<{ downloadUrl: string }>>(
      `/meta-models/versions/${versionId}/download-url`,
    ),

  /** 单个创建实例标签 */
  createInstance: (metaModelId: number, dto: CreateInstanceDto) =>
    apiClient.post<ApiResponse<CreateInstanceResult>>(`/meta-models/${metaModelId}/instances`, dto),

  /** 批量创建实例标签 */
  batchCreateInstances: (metaModelId: number, dto: BatchCreateInstanceDto) =>
    apiClient.post<ApiResponse<BatchCreateInstanceResult>>(
      `/meta-models/${metaModelId}/instances/batch`,
      dto,
    ),

  /** 删除实例映射 */
  deleteInstance: (instanceId: number) =>
    apiClient.delete<ApiResponse<{ message: string; tagId: number }>>(
      `/meta-models/instances/${instanceId}`,
    ),

  /** 清空元模型全部实例:级联删除实例标签与内部模型 */
  clearInstances: (metaModelId: number) =>
    apiClient.delete<ApiResponse<{ message: string; deletedCount: number }>>(
      `/meta-models/${metaModelId}/instances`,
    ),

  /** 编辑实例编号:新标签名 = 元模型前缀-编号,同步标签与内部模型,不改变标签树 */
  renameInstance: (instanceId: number, code: string) =>
    apiClient.patch<ApiResponse<{ message: string; tagName: string }>>(
      `/meta-models/instances/${instanceId}/rename`,
      { code },
    ),

  /** 查询活跃标签关联的实例标签渲染信息（大屏用）；空 tagIds = 全部实例（避免 GET query 撑爆 URL → 431）。
   *  空入参响应当前约 1MB ⇒ 走重型读超时（全局 10s 会被并发误判成失败）。 */
  getInstancesByActiveTags: (tagIds: number[]) =>
    apiClient.post<ApiResponse<InstanceTagRenderInfo[]>>(
      '/meta-models/instances-by-active-tags',
      { tagIds },
      { timeout: HEAVY_READ_TIMEOUT_MS },
    ),

  /** U6：模块「按名称选择 Mesh」只读提议（POST-as-read；**零写入**——最终保存仍走
   *  既有模块整表替换写面，见域内 metaModelModuleProvider）。rule 省略 + moduleKey 给出
   *  ⇒ 用该模块已保存 selectionRule 做模板换版重解析检查。 */
  selectionPreview: (metaModelId: number, body: ModuleSelectionPreviewRequest) =>
    apiClient.post<ApiResponse<ModuleSelectionPreview>>(
      `/meta-models/${metaModelId}/modules/selection-preview`,
      body,
    ),

  /** 模块定义清单（GET /meta-models/:id/modules；`pivot`/`axis` 为元模型局部坐标元组，
   *  D-23 出参口径）。大屏动画权威的模块特征面数据源（instanceModule 绑定的 pivot 权威）。 */
  listModules: (metaModelId: number) =>
    apiClient.get<
      ApiResponse<
        {
          moduleKey: string
          name: string
          meshNodeIds?: number[]
          pivot?: [number, number, number] | null
          axis?: [number, number, number] | null
          revision: number
        }[]
      >
    >(`/meta-models/${metaModelId}/modules`),
}
