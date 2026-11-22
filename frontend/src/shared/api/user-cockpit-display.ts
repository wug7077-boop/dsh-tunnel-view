/**
 * 展示控制面（admin 树上聚焦）—— **服务端出帧** REST 客户端。
 *
 * 服务端权威：`dsh-plugin/src/user-cockpit/index.ts` 的 `POST /user-cockpit/api/display/target-focus`
 * （**复用**驾驶舱工具 `uc_display_target_focus` 的同一实现 `executeTargetFocus`）；前端只递
 * **稳定引用**，相机帧一律由服务端生成（`PL-08`：调用方自算帧被明令禁止）。
 *
 * ⚠️ 前缀是插件独立 namespace（`C-036/F8`，既有 `/user-cockpit/api` 的子前缀），**不在**
 * `apiClient.baseURL`（主构建 `/api`、DSH 托管 `/twin/api`）之下 ⇒ 每个请求显式覆盖
 * `baseURL: ''`（与 `@shared/api/tool-admin` 同款；axios 对空 baseURL 原样使用请求路径）。
 *
 * 回执口径（与工具面/读面同一纪律）：**HTTP 状态不承载业务成败** —— 路由按 `POST` 恒 201，
 * 业务成功/拒绝都在信封 `data.status`（`accepted` / `rejected`）里，拒绝时给结构化 `diagnostic`
 * 且**未广播任何命令**。
 */
import type { AxiosRequestConfig } from 'axios'
import { apiClient } from './client'
import type { ApiResponse } from '@shared/types/api'

/** 本面 REST 前缀（与 `dsh-plugin/src/user-cockpit/index.ts` 的 `DISPLAY_REST_PREFIX` 同值） */
export const USER_COCKPIT_DISPLAY_REST_PREFIX = '/user-cockpit/api/display'

/** 目标种类（`TargetKind` 五值，与插件 `KIND_ORDER` 同序：`member` 末尾追加） */
export type DisplayTargetKind = 'space' | 'segment' | 'mileage' | 'mesh' | 'member'

/** 身份加注（读面 `tagClass` 口径；**不参与解析**，只用于回执/诊断分流） */
export type DisplayNodeKind = 'space' | 'group' | 'object' | 'member' | 'unclassified'

/** 稳定目标引用（**不含**任何坐标/取景值） */
export interface DisplayTargetRef {
  kind: DisplayTargetKind
  id: string | number
  lineTagId?: number
  nodeKind?: DisplayNodeKind
}

export interface DisplayFocusRequest {
  targetRef: DisplayTargetRef
  /** 调用方声明的目标场景容器（只校验配置有效性；服务端不推断「当前容器」） */
  containerId?: string
  /** 请求 id（回执与客户端 `admin:command:ack` 共用同一 id；缺省由服务端生成） */
  requestId?: string
}

/**
 * 聚焦回执（诚实回执：`focused` 恒 `false` —— 服务端不代客户端宣称已聚焦）。
 * 与 `uc_display_target_focus` 的工具面回执**同形同值**（同一实现的产物）。
 */
export interface DisplayFocusReceipt {
  requestId: string
  status: 'accepted' | 'rejected'
  focused: false
  broadcast: string | null
  action?: 'focus-segment' | 'focus-target'
  targetRef?: DisplayTargetRef
  containerId: string | null
  sourceRevision?: string
  revisionComparable?: boolean
  distance?: number
  distanceSource?: string
  up?: [number, number, number]
  /** 落点性质两态：`geometry` = 网格几何中心 / `positioning` = 已回退参考点（大致位置） */
  anchorKind?: 'positioning' | 'geometry'
  sources?: Array<{ kind: string; ref: string }>
  diagnostic?: { code: string; message: string; focused: false }
  note: string
}

/** 插件 namespace 请求配置：路径是绝对路径 ⇒ 显式清空 `baseURL`（见文件头注） */
const pluginConfig = (config: AxiosRequestConfig = {}): AxiosRequestConfig => ({
  ...config,
  baseURL: '',
})

export const userCockpitDisplayApi = {
  /** `POST …/target-focus`：服务端解析目标 → 生成帧 → WS 广播（**只表示已广播**，落位由客户端回执） */
  targetFocus(body: DisplayFocusRequest) {
    return apiClient.post<ApiResponse<DisplayFocusReceipt>>(
      `${USER_COCKPIT_DISPLAY_REST_PREFIX}/target-focus`,
      body,
      pluginConfig(),
    )
  },
}
