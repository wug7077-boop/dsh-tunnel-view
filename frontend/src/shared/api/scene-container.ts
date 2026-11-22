import { apiClient } from './client'
import type {
  ApiResponse,
  SceneContainerRecord,
  SceneContainerDefinition,
  DefaultSceneContainerRecord,
} from '@shared/types'

/** 场景容器 API（M2 核心域，与服务端 twin-feature-scene-container 插件对应） */
export const sceneContainerApi = {
  list() {
    return apiClient.get<ApiResponse<SceneContainerRecord[]>>('/scene-containers')
  },
  get(id: string) {
    return apiClient.get<ApiResponse<SceneContainerRecord>>(`/scene-containers/${id}`)
  },
  create(data: { id: string; level: string; name: string; definition?: SceneContainerDefinition }) {
    return apiClient.post<ApiResponse<SceneContainerRecord>>('/scene-containers', data)
  },
  update(
    id: string,
    patch: {
      level?: string
      name?: string
      enabled?: boolean
      definition?: SceneContainerDefinition
      expectRevision?: number
    },
  ) {
    return apiClient.put<ApiResponse<SceneContainerRecord>>(`/scene-containers/${id}`, patch)
  },
  remove(id: string) {
    return apiClient.delete<ApiResponse<SceneContainerRecord>>(`/scene-containers/${id}`)
  },
  /** 首次激活容器配置（2026-09-03：进入场景自动激活的容器；null = 未配置走首容器兜底） */
  getDefault() {
    return apiClient.get<ApiResponse<DefaultSceneContainerRecord>>('/scene-containers/default')
  },
  setDefault(containerId: string | null) {
    return apiClient.put<ApiResponse<DefaultSceneContainerRecord>>('/scene-containers/default', {
      containerId,
    })
  },
}
