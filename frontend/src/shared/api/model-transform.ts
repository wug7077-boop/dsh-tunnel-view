import { apiClient } from './client'

export interface ModelTransformData {
  upAxis: 'y' | 'z' | 'ny' | 'nz'
  forwardAxis: 'x' | 'y' | 'z' | 'nx' | 'ny' | 'nz'
  scale: number
  offset: [number, number, number]
}

export const modelTransformApi = {
  get: (versionId: number) =>
    apiClient.get<{ code: number; data: ModelTransformData; message: string }>(
      `/model-versions/${versionId}/transform`,
    ),

  update: (versionId: number, data: ModelTransformData) =>
    apiClient.put<{ code: number; data: ModelTransformData; message: string }>(
      `/model-versions/${versionId}/transform`,
      data,
    ),
}
