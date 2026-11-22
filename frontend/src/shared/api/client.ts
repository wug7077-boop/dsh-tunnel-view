import axios, { type AxiosRequestConfig } from 'axios'

/** API 基址：DSH 托管构建经 /twin/api 反代（VITE_API_BASE），主构建保持 /api */
export const apiBase = import.meta.env.VITE_API_BASE || '/api'

/**
 * 后端返回的绝对 API 路径（如 /api/model-versions/:id/download）→ 当前 API 基址下的绝对 URL。
 * 供非 axios 消费方（three.js GLTFLoader、window.open 等）使用；axios 消费方直接走 apiClient.baseURL。
 */
export const resolveApiUrl = (path: string) =>
  path.startsWith('/api') ? `${apiBase}${path.slice('/api'.length)}` : path

const _apiClient = axios.create({
  // DSH 托管构建经 /twin/api 反代（VITE_API_BASE）；默认值保持现状（/api）
  baseURL: apiBase,
  timeout: 10000,
  headers: { 'Content-Type': 'application/json' },
})

_apiClient.interceptors.request.use(config => {
  const token = localStorage.getItem('token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

_apiClient.interceptors.response.use(
  res => res.data,
  err => {
    if (err.response?.status === 401) {
      localStorage.removeItem('token')
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('twin:credential-changed'))
    }
    // 统一诊断（阶段 3 ① axios 半边）：失败响应透传服务端 x-request-id（REST dispatcher
    // 失败时分配并回传），挂到错误对象上——诊断桥（createQueryCacheLoggerBridge 的
    // onError 经 err.requestId 提取）用它把前端失败事件与同一次失败的服务端事件关联。
    // axios 已把响应头名规范化为小写；非法值不挂（与消费侧 1..128 校验同口径）。
    const requestId: unknown = err?.response?.headers?.['x-request-id']
    if (typeof requestId === 'string' && requestId.length >= 1 && requestId.length <= 128) {
      ;(err as { requestId?: string }).requestId = requestId
    }
    return Promise.reject(err)
  },
)

// 响应拦截器始终将 AxiosResponse<T> 解包为 T，因此类型层面需要同步
// 使 apiClient.get<T>() 直接返回 Promise<T> 而非 Promise<AxiosResponse<T>>
export const apiClient = _apiClient as unknown as {
  get<T = any>(url: string, config?: AxiosRequestConfig): Promise<T>
  post<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>
  put<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>
  patch<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>
  delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<T>
}
