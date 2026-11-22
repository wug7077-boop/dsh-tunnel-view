/**
 * 巡游规则目录共享类型（Phase 2d 重写，2026-09-07 能力绑定收敛 D1-2；对后端 twin-feature-camera-tour）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params（巡游全参标量内嵌——旧 CameraTourPresetConfig
 * 全字段）；owner = { templateId, subject }（subject null = 模板级；containerId 旧字段 migration-only 读源）。
 * 无规则语义：resolve 返回 null → 无容器巡游覆盖（消费方按默认/不激活处理）。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** 巡游参数（标量全参内嵌规则——旧 CameraTourPresetConfig 全字段） */
export interface CameraTourParams {
  enabled: boolean
  /** 视点停留时长（ms） */
  holdMs: number
  /** 视点间过渡时长（ms） */
  transitionMs: number
  /** 抬升比例（可选） */
  liftRatio?: number
  /** 高度偏移（可选） */
  heightOffset?: number
  /** 段间经原点返回（可选） */
  viaHome?: boolean
  /** 漂移环绕周期（可选） */
  driftOrbitMs?: number
}

/** 巡游规则（公共壳 + 域专属 params） */
export interface CameraTourRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2d 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: CameraTourParams
}

/** 巡游配置记录（envelope：schemaVersion/revision/rules + 迁移快照） */
export interface CameraTourConfigRecord {
  schemaVersion?: number
  revision?: number
  legacySnapshot?: Record<string, unknown>
  migratedFromSingleton?: boolean
  rules: CameraTourRule[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** 默认巡游参数（对齐旧默认；仅新建规则表单预填） */
export const DEFAULT_CAMERA_TOUR_PARAMS: CameraTourParams = {
  enabled: false,
  holdMs: 4000,
  transitionMs: 10000,
}

/** 归一化巡游参数（缺字段回退默认） */
export function normalizeCameraTourParams(value: unknown): CameraTourParams {
  const rec = isRecord(value) ? value : {}
  const p: CameraTourParams = {
    enabled: bool(rec.enabled, DEFAULT_CAMERA_TOUR_PARAMS.enabled),
    holdMs: num(rec.holdMs, DEFAULT_CAMERA_TOUR_PARAMS.holdMs),
    transitionMs: num(rec.transitionMs, DEFAULT_CAMERA_TOUR_PARAMS.transitionMs),
  }
  if (typeof rec.liftRatio === 'number' && Number.isFinite(rec.liftRatio))
    p.liftRatio = rec.liftRatio
  if (typeof rec.heightOffset === 'number' && Number.isFinite(rec.heightOffset)) {
    p.heightOffset = rec.heightOffset
  }
  if (typeof rec.viaHome === 'boolean') p.viaHome = rec.viaHome
  if (typeof rec.driftOrbitMs === 'number' && Number.isFinite(rec.driftOrbitMs)) {
    p.driftOrbitMs = rec.driftOrbitMs
  }
  return p
}

function normalizeRule(value: unknown): CameraTourRule | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const containerId = typeof value.containerId === 'string' ? value.containerId.trim() : ''
  const owner = normalizeOwner(value.owner)
  const effectiveOwner = owner ?? ownerFromContainerId(containerId)
  if (!id || !name || !effectiveOwner) return null
  return {
    id,
    name,
    enabled: value.enabled !== false,
    owner: effectiveOwner,
    ...(containerId ? { containerId } : {}),
    params: normalizeCameraTourParams(value.params),
  }
}

/** 归一化配置（envelope 保留元数据；rules 归一；旧单例形态 → 空规则目录） */
export function normalizeCameraTourConfig(value: unknown): CameraTourConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is CameraTourRule => rule !== null)
    : []
  return {
    ...(typeof record.schemaVersion === 'number' ? { schemaVersion: record.schemaVersion } : {}),
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    ...(isRecord(record.legacySnapshot) ? { legacySnapshot: record.legacySnapshot } : {}),
    ...(record.migratedFromSingleton === true ? { migratedFromSingleton: true } : {}),
    rules,
  }
}

/** 规则归属键归一（owner 权威；containerId 回退视作模板级） */
export function cameraTourRuleKeyOf(rule: CameraTourRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；参数非负） */
export function validateCameraTourRules(rules: CameraTourRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = cameraTourRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条巡游配置')
    owners.add(key)
    const p = rule.params
    if (!Number.isFinite(p.holdMs) || p.holdMs < 0) errors.push('停留时长必须 ≥ 0')
    if (!Number.isFinite(p.transitionMs) || p.transitionMs < 0) errors.push('过渡时长必须 ≥ 0')
    if (p.liftRatio !== undefined && (!Number.isFinite(p.liftRatio) || p.liftRatio < 0)) {
      errors.push('抬升比例必须 ≥ 0')
    }
    if (p.driftOrbitMs !== undefined && (!Number.isFinite(p.driftOrbitMs) || p.driftOrbitMs < 0)) {
      errors.push('漂移周期必须 ≥ 0')
    }
  }
  return errors
}

/**
 * 按 owner 解析巡游规则（Phase 2d：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——无容器巡游覆盖。
 */
export function resolveCameraTourRule(
  config: CameraTourConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): CameraTourRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, cameraTourRuleKeyOf)
  return hit && validateCameraTourRules([hit]).length === 0 ? hit : null
}

/** @deprecated 巡游已规则目录化（Phase 2d 2026-09-07）；预设配置类型仅作迁移期读取面 */
export type CameraTourPresetConfig = CameraTourParams
