/**
 * 容器级相机钳制规则（新权威形态）。
 * 每条规则只绑定一个 owner（templateId|subject）；同一 owner 最多一条规则（包括停用规则）。
 * 旧的 l0/l1/l2 单例数据不迁移、不写回；新读取路径将其视为空规则目录。
 * 2026-09-07 Phase 1a：规则归属从 containerId 单键演进为 owner 复合键；containerId 保留 migration-only 读源。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

export type CameraClampMode = 'plane' | 'surface'

export interface CameraClampRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 1a 起权威；templateId + subject 局部覆盖，subject null = 模板级） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  mode: CameraClampMode
  plane?: { minHeight: number }
  surface?: { modelId: number; meshPrefixes: string[] }
}

export interface CameraClampConfigRecord {
  rules: CameraClampRule[]
}

export const DEFAULT_CAMERA_CLAMP_CONFIG: CameraClampConfigRecord = { rules: [] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRule(value: unknown): CameraClampRule | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const containerId = typeof value.containerId === 'string' ? value.containerId.trim() : ''
  const mode = value.mode === 'plane' || value.mode === 'surface' ? value.mode : null
  const owner = normalizeOwner(value.owner)
  // owner 权威；owner 缺失回退 containerId 构造模板级 owner（migration-only 旧数据）
  const effectiveOwner = owner ?? ownerFromContainerId(containerId)
  if (!id || !name || !effectiveOwner || !mode) return null

  if (mode === 'plane') {
    const plane = isRecord(value.plane) ? value.plane : {}
    const minHeight =
      typeof plane.minHeight === 'number' && Number.isFinite(plane.minHeight) ? plane.minHeight : 0
    return {
      id,
      name,
      enabled: value.enabled !== false,
      owner: effectiveOwner,
      ...(containerId ? { containerId } : {}),
      mode,
      plane: { minHeight },
    }
  }

  const surface = isRecord(value.surface) ? value.surface : {}
  const modelId =
    typeof surface.modelId === 'number' && Number.isInteger(surface.modelId) ? surface.modelId : 0
  const meshPrefixes = Array.isArray(surface.meshPrefixes)
    ? surface.meshPrefixes
        .filter((p): p is string => typeof p === 'string')
        .map(p => p.trim())
        .filter(Boolean)
    : []
  return {
    id,
    name,
    enabled: value.enabled !== false,
    owner: effectiveOwner,
    ...(containerId ? { containerId } : {}),
    mode,
    surface: { modelId, meshPrefixes },
  }
}

export function normalizeCameraClampConfig(value: unknown): CameraClampConfigRecord {
  if (!isRecord(value) || !Array.isArray(value.rules)) return DEFAULT_CAMERA_CLAMP_CONFIG
  return {
    rules: value.rules.map(normalizeRule).filter((rule): rule is CameraClampRule => rule !== null),
  }
}

/** 规则归属键归一（owner 权威；containerId 回退视作模板级） */
export function cameraClampRuleKeyOf(rule: CameraClampRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

export function validateCameraClampRules(rules: CameraClampRule[]): string[] {
  const errors: string[] = []
  const ruleIds = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ruleIds.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ruleIds.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = cameraClampRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条相机钳制配置')
    owners.add(key)
    if (rule.mode === 'plane') {
      if (!rule.plane || !Number.isFinite(rule.plane.minHeight)) {
        errors.push('plane 必须指定有效最低高度')
      }
    } else if (rule.mode === 'surface') {
      if (!rule.surface || !Number.isInteger(rule.surface.modelId) || rule.surface.modelId <= 0) {
        errors.push('surface 必须指定有效模型')
      }
      if (!rule.surface?.meshPrefixes.some(prefix => prefix.trim().length > 0)) {
        errors.push('surface 至少需要一个 Mesh 名称前缀')
      }
    } else {
      errors.push('相机钳制模式无效')
    }
  }
  return errors
}

/**
 * 按 owner 解析相机钳制规则（Phase 1a）：owner 精确 → 模板级 → none。
 * 兼容旧 containerId 调用（单键 → 模板级 owner；migration-only）。
 */
export function resolveCameraClampRule(
  config: CameraClampConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): CameraClampRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, cameraClampRuleKeyOf)
  return hit && validateCameraClampRules([hit]).length === 0 ? hit : null
}
