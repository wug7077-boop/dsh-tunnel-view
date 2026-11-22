/**
 * 配置收敛工作台 —— 控制面 HTTP 客户端（`W-7`）。
 *
 * 数据一律来自**真实 HTTP 接口**（UI 对齐稿 §11 明令禁止用示例数据顶替）：
 * `dsh-plugin/src/infra/config-snapshot/control-plane/rest.ts` 的 8 条路由（`R0` 交付），
 * 与 8 个 `tw_config_*` 工具**同一份定义**（同参数 DSL、同执行体、同门禁、同审计）。
 *
 * 本文件职责**只有传输**：
 * 1. 路由与入参装配（`CONFIG_CONTROL_PLANE_ROUTES` 是前端侧唯一路由清单）；
 * 2. 失败归一（`toControlPlaneFailure`）：服务端 `RestError.details` 里的**规范值原样保留**，
 *    网络/断连记 `transport: true`（**不伪造**服务端错误码）；
 * 3. 写面可用性判定（`writeFaceAbsent` / `probeWriteFace`）。
 *
 * 本文件**不含**任何域能力判定、优先级或校验规则（那些在服务端；前端只消费）。
 */
import { apiClient } from './client'
import type { ApiResponse } from '@shared/types/api'
import {
  CONFIG_CONTROL_PLANE_ROUTES,
  CONFIG_REVISION_CONFLICT,
  type ConfigApplyStatusResult,
  type ConfigCatalogResult,
  type ConfigControlPlaneFailure,
  type ConfigDiffResult,
  type ConfigEnvelope,
  type ConfigGetResult,
  type ConfigPublishResult,
  type ConfigRollbackResult,
  type ConfigValidateResult,
  type ConfigDriftResult,
  type ConfigScopeType,
  type ConfigTarget,
} from '@shared/types/config-control-plane'

/**
 * 一次读/写请求的**选择面**（域 + 粒度 + 作用域 id + 可选目标）。
 *
 * ⚠️ `scopeType` 的取值必须来自 `ConfigCatalogEntry.scopes`（读）或 `writeScopes`（写）；
 * 目标身份必须遵守 `targetIdentity`（Mesh = `modelId + nodePath`）。本模块只透传。
 */
export interface ConfigControlPlaneSelection {
  domain: string
  scopeType: ConfigScopeType
  scopeId?: string | null
  target?: ConfigTarget | null
}

/** 选择面 → 工具入参（缺省键**不发送**，与工具面「未传 = 用缺省」一致） */
function selectionArgs(selection: ConfigControlPlaneSelection): Record<string, string | number> {
  const args: Record<string, string | number> = {
    domain: selection.domain,
    scopeType: selection.scopeType,
  }
  if (selection.scopeId) args.scopeId = selection.scopeId
  if (selection.target) {
    args.targetModelId = selection.target.modelId
    args.targetNodePath = selection.target.nodePath
  }
  return args
}

/** 控制面错误码闭集之外的一切（网络/断连）都没有规范码 ⇒ 由 `transport` 显式表达 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function asEnvelope(value: unknown): ConfigEnvelope | null {
  if (!isRecord(value) || typeof value.code !== 'string') return null
  return value as unknown as ConfigEnvelope
}

function diagnosticsOf(envelope: ConfigEnvelope | null): ConfigControlPlaneFailure['diagnostics'] {
  const list = envelope?.diagnostics
  return Array.isArray(list) ? list : []
}

/**
 * 任意异常 → 统一失败面（**唯一**错误归一入口）。
 *
 * 服务端请求级拒绝的响应体（`shared/rest.ts:261,277`）：
 * - 成功：`{ code: 0, data: <规范值>, message: 'ok' }`
 * - 失败：`{ code: <http status>, data: null, message, details: <规范值> }`
 * ⇒ `details` 就是工具面的 `{ok:false, code, message, diagnostics, error}`，本函数把它原样留下。
 */
export function toControlPlaneFailure(error: unknown): ConfigControlPlaneFailure {
  const response = isRecord(error) ? (error as { response?: unknown }).response : undefined
  if (!isRecord(response)) {
    return {
      httpStatus: null,
      code: null,
      message: error instanceof Error ? error.message : String(error),
      diagnostics: [],
      details: null,
      transport: true,
      writeFaceAbsent: false,
    }
  }
  const status = typeof response.status === 'number' ? response.status : null
  const body = isRecord(response.data) ? (response.data as Record<string, unknown>) : null
  const details = asEnvelope(body?.details)
  const message =
    typeof body?.message === 'string'
      ? body.message
      : typeof details?.message === 'string'
        ? details.message
        : `请求失败（HTTP ${String(status ?? '?')}）`
  return {
    httpStatus: status,
    code: typeof details?.code === 'string' ? details.code : null,
    message,
    diagnostics: diagnosticsOf(details),
    details,
    transport: false,
    // 写路由未注册 = 服务端 `enableWriteRoutes=false`（rest.ts:229 写路由缺席，**不是**静默降级）
    writeFaceAbsent: status === 404,
  }
}

/** 是否 revision 冲突（HTTP 409 或规范码 `CONFIG_REVISION_CONFLICT`） */
export function isRevisionConflict(failure: ConfigControlPlaneFailure): boolean {
  return failure.httpStatus === 409 || failure.code === CONFIG_REVISION_CONFLICT
}

/** 写出请求体（`payload` 缺省不发送的键一律省略） */
interface WriteBody extends Record<string, unknown> {
  domain: string
  scopeType: ConfigScopeType
}

function writeBody(
  selection: ConfigControlPlaneSelection,
  extra: Record<string, unknown>,
): WriteBody {
  return { ...selectionArgs(selection), ...extra } as WriteBody
}

/** 写面可用性探测结果（首屏判据；`unknown` = 探测本身失败，不据此禁用按钮） */
export type ConfigWriteFaceState = 'enabled' | 'absent' | 'unknown'

/**
 * 探测写面是否注册。
 *
 * ⚠️ 为什么用**空体 `POST /config/publish`**：服务端在 `httpHandler` 里**先**做参数 DSL 校验
 * （`httpArgsOf` → 必填缺席 ⇒ `RestError(400)`，`rest.ts:187-193`），**后**才调用
 * `tool.execute`（`rest.ts:213`）⇒ 空体请求在**到达执行体之前**就被参数层拒绝：
 * - 路由存在 ⇒ `400 缺少必填参数`（**不进执行体、不落库、不写审计**）；
 * - 路由未注册 ⇒ `404`（`enableWriteRoutes=false`，`rest.ts:229`）。
 * ⇒ 本探测**零写入、零审计**，只用来把「写面未启用」在首屏就**显式**告诉用户
 * （否则用户会看到一个必然失败的发布按钮：UI 稿 §10「不显示可成功执行的假按钮」）。
 */
export async function probeWriteFace(): Promise<ConfigWriteFaceState> {
  try {
    await apiClient.post(CONFIG_CONTROL_PLANE_ROUTES.publish, {})
    // 空体不可能通过参数层 ⇒ 能返回成功说明契约已变；按「可用」处理并在调用点显示真实错误
    return 'enabled'
  } catch (error) {
    const failure = toControlPlaneFailure(error)
    if (failure.transport) return 'unknown'
    return failure.writeFaceAbsent ? 'absent' : 'enabled'
  }
}

export const configControlPlaneApi = {
  /** `GET /twin/api/config/catalog-list`（域能力矩阵；`domain` 省略 = 全部受控域） */
  catalog(domain?: string) {
    return apiClient.get<ApiResponse<ConfigCatalogResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.catalogList,
      {
        params: domain ? { domain } : undefined,
      },
    )
  },

  /** `GET /twin/api/config/get`（desired + effective + 逐字段来源） */
  get(selection: ConfigControlPlaneSelection, includeEffective = true) {
    return apiClient.get<ApiResponse<ConfigGetResult>>(CONFIG_CONTROL_PLANE_ROUTES.get, {
      params: { ...selectionArgs(selection), includeEffective },
    })
  },

  /** `POST /twin/api/config/validate`（无状态，不落库） */
  validate(
    selection: ConfigControlPlaneSelection,
    payload: unknown,
    depth: 'schema' | 'semantic' | 'runtime' | 'all' = 'all',
  ) {
    return apiClient.post<ApiResponse<ConfigValidateResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.validate,
      writeBody(selection, { payload, depth }),
    )
  },

  /** `POST /twin/api/config/diff`（无状态，不落库） */
  diff(selection: ConfigControlPlaneSelection, payload: unknown, baseRevision: number | null) {
    return apiClient.post<ApiResponse<ConfigDiffResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.diff,
      writeBody(selection, { payload, ...(baseRevision === null ? {} : { baseRevision }) }),
    )
  },

  /** `POST /twin/api/config/publish`（写；`expectedRevision` 为并发门禁基线） */
  publish(
    selection: ConfigControlPlaneSelection,
    payload: unknown,
    expectedRevision: number | null,
    reason?: string,
  ) {
    return apiClient.post<ApiResponse<ConfigPublishResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.publish,
      writeBody(selection, {
        payload,
        expectedRevision,
        ...(reason ? { reason } : {}),
      }),
    )
  },

  /** `GET /twin/api/config/apply-status`（应用状态；无 ACK ⇒ 显式 unknown） */
  applyStatus(
    selection: ConfigControlPlaneSelection,
    extra: { requestId?: string; includeClients?: boolean } = {},
  ) {
    return apiClient.get<ApiResponse<ConfigApplyStatusResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.applyStatus,
      { params: { ...selectionArgs(selection), ...extra } },
    )
  },

  /**
   * `POST /twin/api/config/rollback`（写）。
   * `snapshotVersion` 来自 `GET /twin/api/config-snapshots?type=<domain>`（历史唯一读面，
   * 与发布链写入的快照同源：`publish.ts:850` 以 **`domain`** 作为 `configType` 记录）。
   */
  rollback(
    selection: ConfigControlPlaneSelection,
    snapshotVersion: number,
    expectedRevision: number | null,
    reason?: string,
  ) {
    return apiClient.post<ApiResponse<ConfigRollbackResult>>(
      CONFIG_CONTROL_PLANE_ROUTES.rollback,
      writeBody(selection, {
        snapshotVersion,
        expectedRevision,
        ...(reason ? { reason } : {}),
      }),
    )
  },

  /** `GET /twin/api/config/drift-check`（漂移逐条 findings） */
  driftCheck(selection: ConfigControlPlaneSelection, includeUnknown = true) {
    return apiClient.get<ApiResponse<ConfigDriftResult>>(CONFIG_CONTROL_PLANE_ROUTES.driftCheck, {
      params: { ...selectionArgs(selection), includeUnknown },
    })
  },
}
