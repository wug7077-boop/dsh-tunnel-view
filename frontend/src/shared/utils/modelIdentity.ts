/**
 * 模型身份解析唯一收口（M2 真相源，2026-10-12 P0 防御垫层）。
 *
 * 背景：`/models/current`、`/models/versions` 等版本行接口的行顶层 `id` 是**版本 id**；
 * 模型 id 只在内嵌 `model.id`（服务端 `models/provider.ts#listVersions` 构造性恒带）或
 * 平铺 `modelId` 字段。历史上 15 处 `row.model?.id ?? row.id` 回退的右分支在行缺 `model`
 * 关系时把版本 id 冒充模型 id（2026-08-19 L0CameraClamp 同型事故）。
 *
 * 本模块契约：
 *  - 优先 `model.id`，其次平铺 `modelId`；两源并存且不一致时以 `model.id` 为准并告警；
 *  - 两源皆缺 ⇒ 返回 `null` + 诊断（含调用点 ctx），调用方按链路显式 missing/跳过处理；
 *  - **绝不**回退版本行顶层 `id`。
 *
 * 诊断通道：壳级 logger（`getShellLogger`，进环形缓冲 + console 镜像）；未注册时降级
 * `console.warn`（与 scene-runtime 既有 warn 形态一致）。同 ctx 去重（一次告警防刷屏，
 * 先例 `useMeshCatalogSource#reportedDegradation`）。
 */
import { getShellLogger } from '@shared/diagnostics'

/** 可解析模型身份的行最小面（版本行 wire / 缓存行 / 容器引用等结构兼容） */
export interface ModelIdentityRowLike {
  /** 平铺模型 id（部分缓存/引用形态；`/models/*` 版本行 wire 不带） */
  modelId?: number | null
  /** 内嵌模型关系（版本行构造性恒带；缺 = 数据面异常） */
  model?: { id?: number | null } | null
}

/** 同 ctx 告警去重集的容量上限（超限清空重记，防长会话无界增长） */
const MAX_WARN_CTX = 256
const warnedCtx = new Set<string>()

/** 仅供测试重置去重态（跨用例隔离；生产面不得调用） */
export function resetModelIdentityDiagnosticsForTest(): void {
  warnedCtx.clear()
}

function warnOnce(key: string, message: string): void {
  if (warnedCtx.has(key)) return
  if (warnedCtx.size >= MAX_WARN_CTX) warnedCtx.clear()
  warnedCtx.add(key)
  const logger = getShellLogger()
  if (logger) {
    logger.warn('model.identity.unresolved', message, { attributes: { ctx: key } })
  } else {
    console.warn(`[modelIdentity] ${message}`)
  }
}

/**
 * 解析行的模型 id（M2 真相源）。
 * @param row  待解析行（只读 `model.id` / `modelId`，顶层 id 一律不读）
 * @param ctx  调用点定位（进诊断日志，如 `'ModelScene.sceneModels'`）
 * @returns 模型 id；两源皆缺时 `null`（已告警）——调用方不得以其他 id 冒充
 */
export function resolveModelId(
  row: ModelIdentityRowLike | null | undefined,
  ctx: string,
): number | null {
  const relId = typeof row?.model?.id === 'number' ? row.model.id : null
  const flatId = typeof row?.modelId === 'number' ? row.modelId : null
  if (relId != null && flatId != null && relId !== flatId) {
    warnOnce(
      `${ctx}#conflict:${relId}/${flatId}`,
      `模型身份两源并存且不一致（ctx=${ctx}：model.id=${relId}，modelId=${flatId}），以 model.id 为准`,
    )
    return relId
  }
  if (relId != null) return relId
  if (flatId != null) return flatId
  warnOnce(ctx, `版本行缺模型身份（ctx=${ctx}：model.id 与 modelId 均缺）——不回退版本行顶层 id`)
  return null
}
