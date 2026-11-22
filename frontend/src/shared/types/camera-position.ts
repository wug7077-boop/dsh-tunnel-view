/**
 * 相机位规则目录共享类型（Phase 2d 重写，2026-09-07 能力绑定收敛 D1-2；对后端 twin-feature-camera-position）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params（视点序列 presets 内嵌）；
 * owner = { templateId, subject }（subject null = 模板级；containerId 旧字段 migration-only 读源）。
 * 无规则语义：resolve 返回 null → 无容器视点覆盖（消费方按默认处理）。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** 视点条目（旧 CameraPositionPresetConfig 条目同构） */
export interface CameraPositionPresetEntry {
  name: string
  position: [number, number, number]
  target: [number, number, number]
  rotationAngle?: number
}

/** 相机位参数（视点序列内嵌规则——与 template views 分离） */
export interface CameraPositionParams {
  presets: CameraPositionPresetEntry[]
}

/** 相机位规则（公共壳 + 域专属 params） */
export interface CameraPositionRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2d 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: CameraPositionParams
}

/** 大屏调试 HUD 开关（2026-10-08 坐标 HUD 归域：随 envelope 一次 PUT 原子生效，WS 推送实时刷新） */
export interface CameraPositionHudConfig {
  /** 大屏实时相机坐标 HUD（Pos/Target）显隐；缺省 = 关 */
  coords?: boolean
}

/** 相机位配置记录（envelope：schemaVersion/revision/rules + 迁移快照 + 域级 hud 开关） */
export interface CameraPositionConfigRecord {
  schemaVersion?: number
  revision?: number
  legacySnapshot?: Record<string, unknown>
  migratedFromSingleton?: boolean
  hud?: CameraPositionHudConfig
  rules: CameraPositionRule[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function triple(value: unknown): [number, number, number] {
  return Array.isArray(value) && value.length === 3
    ? (value.map(v => (typeof v === 'number' && Number.isFinite(v) ? v : 0)) as [
        number,
        number,
        number,
      ])
    : [0, 0, 0]
}

/** 归一化视点条目 */
export function normalizeCameraPresetEntry(value: unknown): CameraPositionPresetEntry {
  const rec = isRecord(value) ? value : {}
  const entry: CameraPositionPresetEntry = {
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : '未命名视点',
    position: triple(rec.position),
    target: triple(rec.target),
  }
  if (typeof rec.rotationAngle === 'number' && Number.isFinite(rec.rotationAngle)) {
    entry.rotationAngle = rec.rotationAngle
  }
  return entry
}

/** 归一化参数 */
export function normalizeCameraPositionParams(value: unknown): CameraPositionParams {
  const rec = isRecord(value) ? value : {}
  return {
    presets: Array.isArray(rec.presets) ? rec.presets.map(normalizeCameraPresetEntry) : [],
  }
}

/** 默认相机位参数（视点序列空） */
export const DEFAULT_CAMERA_POSITION_PARAMS: CameraPositionParams = { presets: [] }

function normalizeRule(value: unknown): CameraPositionRule | null {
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
    params: normalizeCameraPositionParams(value.params),
  }
}

/** 归一化 hud 开关（非对象/字段非法 = 视为未配置） */
export function normalizeCameraPositionHud(value: unknown): CameraPositionHudConfig | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.coords !== 'boolean') return undefined
  return { coords: value.coords }
}

/** 归一化配置（envelope 保留元数据 + hud 开关；rules 归一） */
export function normalizeCameraPositionConfig(value: unknown): CameraPositionConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is CameraPositionRule => rule !== null)
    : []
  const hud = normalizeCameraPositionHud(record.hud)
  return {
    ...(typeof record.schemaVersion === 'number' ? { schemaVersion: record.schemaVersion } : {}),
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    ...(isRecord(record.legacySnapshot) ? { legacySnapshot: record.legacySnapshot } : {}),
    ...(record.migratedFromSingleton === true ? { migratedFromSingleton: true } : {}),
    ...(hud ? { hud } : {}),
    rules,
  }
}

/** 规则归属键归一 */
export function cameraPositionRuleKeyOf(rule: CameraPositionRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；presets 非空） */
export function validateCameraPositionRules(rules: CameraPositionRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = cameraPositionRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条相机位配置')
    owners.add(key)
    if (!Array.isArray(rule.params.presets) || rule.params.presets.length === 0) {
      errors.push('视点序列不能为空（presets 至少 1 个视点）')
      continue
    }
    for (const p of rule.params.presets) {
      if (!p.name.trim()) errors.push('视点名称不能为空')
      if (!p.position.every(v => Number.isFinite(v)) || !p.target.every(v => Number.isFinite(v))) {
        errors.push(`视点「${p.name}」坐标必须为有限数`)
      }
    }
  }
  return errors
}

/** 按 owner 解析相机位规则（owner 精确 → 模板级 → none；兼容旧 containerId 调用） */
export function resolveCameraPositionRule(
  config: CameraPositionConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): CameraPositionRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, cameraPositionRuleKeyOf)
  return hit && validateCameraPositionRules([hit]).length === 0 ? hit : null
}

/** @deprecated 相机位已规则目录化（Phase 2d 2026-09-07）；预设类型仅作迁移期读取面 */
export type CameraPositionPresetConfig = CameraPositionParams
