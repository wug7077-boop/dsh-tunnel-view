/**
 * 段内轴定位规则目录共享类型（Phase 2d 重写，2026-09-07 能力绑定收敛 D1-2；对后端 twin-feature-segment-locate）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params（focusDistance + 可选 gazePoint 内嵌——
 * 旧 SegmentLocatePresetConfig 全字段）；owner = { templateId, subject }
 * （subject null = 模板级；containerId 旧字段 migration-only 读源）。
 * 无规则语义：resolve 返回 null → 无容器定位覆盖（消费方按默认处理）。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** 段内注视点（旧 l2.gazePoint；L2 段内定位注视点） */
export interface SegmentLocateGazePoint {
  enabled?: boolean
  size?: number
  color?: string
  style?: 'crosshair' | 'dot' | 'ring'
  defaultFormula?: {
    heightOffset: number
    forwardOffset: number
  }
}

/** 段内轴定位参数（focusDistance + 可选注视点） */
export interface SegmentLocateParams {
  /** 聚焦距离（相机到段内目标的聚焦距离） */
  focusDistance: number
  gazePoint?: SegmentLocateGazePoint
}

/** 段内轴定位规则（公共壳 + 域专属 params） */
export interface SegmentLocateRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2d 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: SegmentLocateParams
}

/** 段内轴定位配置记录（envelope：schemaVersion/revision/rules + 迁移快照） */
export interface SegmentLocateConfigRecord {
  schemaVersion?: number
  revision?: number
  legacySnapshot?: Record<string, unknown>
  migratedFromSingleton?: boolean
  rules: SegmentLocateRule[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function gazePoint(value: unknown): SegmentLocateGazePoint {
  const rec = isRecord(value) ? value : {}
  const gp: SegmentLocateGazePoint = {}
  if (typeof rec.enabled === 'boolean') gp.enabled = rec.enabled
  if (typeof rec.size === 'number' && Number.isFinite(rec.size)) gp.size = rec.size
  if (typeof rec.color === 'string' && rec.color.trim()) gp.color = rec.color
  if (rec.style === 'dot' || rec.style === 'ring' || rec.style === 'crosshair') gp.style = rec.style
  if (isRecord(rec.defaultFormula)) {
    gp.defaultFormula = {
      heightOffset: num((rec.defaultFormula as Record<string, unknown>).heightOffset, 0),
      forwardOffset: num((rec.defaultFormula as Record<string, unknown>).forwardOffset, 0),
    }
  }
  return gp
}

/** 默认聚焦距离（对齐旧默认） */
export const DEFAULT_SEGMENT_LOCATE_FOCUS = 800

/** 归一化段内轴定位参数（缺字段回退默认） */
export function normalizeSegmentLocateParams(value: unknown): SegmentLocateParams {
  const rec = isRecord(value) ? value : {}
  const p: SegmentLocateParams = {
    focusDistance: num(rec.focusDistance, DEFAULT_SEGMENT_LOCATE_FOCUS),
  }
  if (rec.gazePoint !== undefined) p.gazePoint = gazePoint(rec.gazePoint)
  return p
}

function normalizeRule(value: unknown): SegmentLocateRule | null {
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
    params: normalizeSegmentLocateParams(value.params),
  }
}

/** 归一化配置（envelope 保留元数据；rules 归一；旧单例形态 → 空规则目录） */
export function normalizeSegmentLocateConfig(value: unknown): SegmentLocateConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is SegmentLocateRule => rule !== null)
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
export function segmentLocateRuleKeyOf(rule: SegmentLocateRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；focusDistance > 0） */
export function validateSegmentLocateRules(rules: SegmentLocateRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = segmentLocateRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条定位配置')
    owners.add(key)
    if (!Number.isFinite(rule.params.focusDistance) || rule.params.focusDistance <= 0) {
      errors.push('聚焦距离必须为正数')
    }
    if (rule.params.gazePoint?.size !== undefined && rule.params.gazePoint.size <= 0) {
      errors.push('注视点尺寸必须为正数')
    }
  }
  return errors
}

/**
 * 按 owner 解析段内定位规则（Phase 2d：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——无容器定位覆盖。
 */
export function resolveSegmentLocateRule(
  config: SegmentLocateConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): SegmentLocateRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, segmentLocateRuleKeyOf)
  return hit && validateSegmentLocateRules([hit]).length === 0 ? hit : null
}

/** @deprecated 段内轴定位已规则目录化（Phase 2d 2026-09-07）；预设配置类型仅作迁移期读取面 */
export type SegmentLocatePresetConfig = SegmentLocateParams
