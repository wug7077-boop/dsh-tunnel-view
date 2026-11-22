import { apiClient } from './client'
import { HEAVY_READ_TIMEOUT_MS } from './timeouts'
import type {
  ApiResponse,
  Model,
  ModelVersion,
  ModelMetadata,
  ModelVersionClips,
  Tag,
} from '@shared/types'

export interface PresignUploadParams {
  fileName: string
  fileSize: number
  name?: string
  version?: string
  notes?: string
  modelId?: number
  assemblyInheritMode?: string
  assemblyInheritFromId?: number
}

export interface PresignUploadResult {
  uploadUrl: string
  /** **模型 id**（业务身份/标签/Mesh 匹配用），⛔ 不是版本 id */
  modelId: number
  /** **版本 id**（上传确认/发布等**版本语义**链路的入参），TD-047 前该字段缺声明，导致前端误用 modelId 冒充 */
  versionId: number
  objectKey: string
  expiresIn: number
}

// ========== Model 级 API ==========

export const modelApi = {
  /** 新建模型（只需名称） */
  create: (name: string) => apiClient.post<ApiResponse<Model>>('/models', { name }),

  /** 模型列表（含当前版本信息）。全量响应当前 1.4MB ⇒ 走重型读超时（全局 10s 会被并发误判成失败） */
  list: () => apiClient.get<ApiResponse<Model[]>>('/models', { timeout: HEAVY_READ_TIMEOUT_MS }),

  /** 模型详情（含所有版本） */
  get: (modelId: number) =>
    apiClient.get<ApiResponse<Model & { versions: ModelVersion[] }>>(`/models/${modelId}`),

  /** 删除模型 */
  delete: (modelId: number) =>
    apiClient.delete<ApiResponse<{ deleted: boolean }>>(`/models/${modelId}`),

  /** 切换启用/禁用 */
  toggleEnabled: (modelId: number) =>
    apiClient.patch<ApiResponse<{ id: number; name: string; enabled: boolean }>>(
      `/models/${modelId}/toggle-enabled`,
    ),
}

// ========== 版本级 API ==========

export const modelsApi = {
  /** 上传版本文件到指定模型 */
  presignUpload: (params: PresignUploadParams) =>
    apiClient.post<ApiResponse<PresignUploadResult>>('/models/presign-upload', params),

  /** 确认上传完成（**版本语义**：入参为版本 id，后端 provider `confirmUpload` 走 assertVersion） */
  confirmUpload: (versionId: number) =>
    apiClient.put<ApiResponse<{ modelVersion: ModelVersion }>>(`/models/${versionId}/confirm`),

  /** 可选 resourcePath 资源守卫：经 axios params 原样透传，由服务端校验资源归属（不匹配 409）。 */
  getDownloadUrl: (versionId: number, resourcePath?: string) =>
    apiClient.get<ApiResponse<{ downloadUrl: string; expiresIn: number }>>(
      `/model-versions/${versionId}/download-url`,
      resourcePath === undefined ? undefined : { params: { resourcePath } },
    ),

  /** 发布版本（不再需要选择场景） */
  publish: (versionId: number) =>
    apiClient.put<ApiResponse<ModelVersion>>(`/models/${versionId}/publish`),

  /** 获取当前发布的模型列表（当前版本模型；2026-09-24 起已无「按场景过滤」参数） */
  findCurrentModels: () =>
    apiClient.get<ApiResponse<(ModelVersion & { tags?: { tag: Tag }[] })[]>>('/models/current'),

  getMetadata: (versionId: number) =>
    apiClient.get<ApiResponse<ModelMetadata>>(`/model-versions/${versionId}/metadata`),

  /**
   * 版本动画片段目录（R2 AN-C01：「该资源版本确实有哪些片段」）。
   * `extracted:false` = 未提取（不猜——不得据此宣称「不含动画」）；
   * `extracted:true, clips:[]` = 已提取且确无片段；`index` = 匿名片段标识/同名消歧键。
   */
  getClips: (versionId: number) =>
    apiClient.get<ApiResponse<ModelVersionClips>>(`/models/versions/${versionId}/clips`),

  /** 删除版本 */
  deleteVersion: (versionId: number) =>
    apiClient.delete<ApiResponse<{ deleted: boolean }>>(`/model-versions/${versionId}`),

  /** 设置标签（Phase 4 起：id 是模型ID，模型级唯一真相源） */
  setTags: (
    modelId: number,
    tagIds: number[],
    conditions?: {
      assignmentMode: 'direct-v2'
      expectRevision: number
      expectTreeRevision: string
    },
  ) =>
    apiClient.post<ApiResponse<Array<{ tag: Tag }>>>(`/models/${modelId}/tags`, {
      tagIds,
      ...(conditions ?? {}),
    }),

  /** 移除标签（模型级） */
  removeTag: (modelId: number, tagId: number) =>
    apiClient.delete<ApiResponse<{ deleted: boolean }>>(`/models/${modelId}/tags/${tagId}`),

  /** 版本列表 */
  listAll: (params?: { tagId?: number; isCurrent?: boolean }) =>
    apiClient.get<
      ApiResponse<
        (ModelVersion & {
          tags?: { tag: Tag }[]
          model?: { id?: number; name?: string; enabled?: boolean }
        })[]
      >
    >('/models/versions', { params }),

  /**
   * 当前实例清单（GET /models/instances/current；行 id = 当前版本 id）。
   * **实例 id 的唯一权威语义**——动画域目标折算/服务端权威重检与运行时取证同源此清单；
   * `metaModelsApi.get().instances[]` 的实例 id 是另一 id 空间（MetaModelInstance.id），
   * 两者不可混用（T12 审查 high 修复：候选源必须走本清单）。
   */
  listCurrentInstances: () =>
    apiClient.get<
      ApiResponse<
        {
          id: number
          version: string
          filePath: string
          isCurrent: boolean
          tags?: { tag: { id: number; name: string }; metaModelId?: number | null }[]
          model?: { id?: number; name?: string; enabled?: boolean }
        }[]
      >
    >('/models/instances/current'),
}

/**
 * 按模型业务 id 获取当前版本的签名资源地址。
 * 模型 id 与版本 id 属于不同身份空间；只有唯一 isCurrent 版本才可用于下载。
 * 可选 resourcePath 资源守卫在唯一真版本解析后原样转发版本接口，
 * 不降级丢弃、也不请求不持守卫的模型直连地址。
 */
export async function getCurrentModelDownloadUrl(
  modelId: number,
  resourcePath?: string,
): Promise<string> {
  const response = await modelApi.get(modelId)
  const currentVersions = (response.data?.versions ?? []).filter(version => version.isCurrent)
  if (currentVersions.length !== 1) {
    throw new Error(`模型 #${modelId} 当前版本不唯一，无法获取下载地址`)
  }
  const download = await modelsApi.getDownloadUrl(currentVersions[0].id, resourcePath)
  const downloadUrl = download.data?.downloadUrl
  if (typeof downloadUrl !== 'string' || downloadUrl.length === 0) {
    throw new Error(`模型版本 #${currentVersions[0].id} 未返回下载地址`)
  }
  return downloadUrl
}
