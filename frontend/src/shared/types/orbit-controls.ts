/**
 * 容器级轨道控制规则（独立数据域 twin-feature-orbit-controls，2026-09-04）。
 * 大屏 OrbitControls 参数 preset + 交互面开关，按场景容器规则目录消费（与 camera-clamp 同构）。
 * 一条规则只绑定一个容器/模板；同一 owner 最多一条规则（含停用规则）。
 * 旧 sceneConfig.l0/l1.orbitControls 与 scene-presentation.controls 不迁移、不写回；
 * 新读取路径将其视为空规则目录（渲染器按默认参数回退）。
 * 2026-09-07 Phase 1a：规则归属从 containerId 单键演进为 owner 复合键（templateId|subject）；
 * containerId 保留为 migration-only 读源（旧 JSON），新写不产生。
 * 2026-09-28：新增 `zoomSpeed` 可调项（滚轮每格缩放强度，1 = 引擎默认；渲染侧透传 drei）。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

export interface OrbitControlParams {
  /** 是否启用 OrbitControls（false = 不渲染控件，相机静态/由动画驱动） */
  enabled: boolean
  /** 阻尼系数（松手后刹车力度；0.08 默认） */
  dampingFactor: number
  /** 滚轮最近缩放距离（米） */
  minDistance: number
  /** 滚轮最远缩放距离（米） */
  maxDistance: number
  /**
   * 滚轮每格缩放步进强度（2026-09-28 新增可调项；渲染侧透传 drei `zoomSpeed`）。
   * 1 = 引擎默认（滚轮每格约缩放 5%）；越大每格缩放越剧烈，越小越细腻。advisory 范围 (0, 10]。
   */
  zoomSpeed: number
  /** 最小俯仰角（弧度；0 = 正上方俯视） */
  minPolarAngle: number
  /** 最大俯仰角（弧度；默认 ~0.65π 避免翻底） */
  maxPolarAngle: number
  /** 最小水平角（弧度；null = 不限） */
  minAzimuthAngle: number | null
  /** 最大水平角（弧度；null = 不限） */
  maxAzimuthAngle: number | null
  /** 允许旋转（拖拽旋转；2026-09-04 新增交互面开关） */
  enableRotate: boolean
  /** 允许缩放（滚轮/双指） */
  enableZoom: boolean
  /** 允许平移（右键/双指拖拽） */
  enablePan: boolean
}

export interface OrbitControlRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 1a 起权威：templateId + subject 局部覆盖；subject null = 模板级） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only：owner 缺失时视作模板级规则读源；新写不产生） */
  containerId?: string
  controls: OrbitControlParams
}

export interface OrbitControlsConfigRecord {
  rules: OrbitControlRule[]
}

export const DEFAULT_ORBIT_CONTROLS_CONFIG: OrbitControlsConfigRecord = { rules: [] }

/** 默认轨道控制参数（对齐旧 DEFAULT_PANORAMA_CONFIG.orbitControls；渲染器回退源同源） */
export const DEFAULT_ORBIT_CONTROLS_PARAMS: OrbitControlParams = {
  enabled: true,
  dampingFactor: 0.08,
  minDistance: 10,
  maxDistance: 20000,
  zoomSpeed: 1,
  minPolarAngle: 0,
  maxPolarAngle: Math.PI * 0.65,
  minAzimuthAngle: null,
  maxAzimuthAngle: null,
  enableRotate: true,
  enableZoom: true,
  enablePan: true,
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

/** 归一化轨道控制参数（缺字段回退默认；与后端 rules.normalizeOrbitControlParams 同构） */
export function normalizeOrbitControlParams(value: unknown): OrbitControlParams {
  const p = isRecord(value) ? value : {}
  return {
    enabled: bool(p.enabled, DEFAULT_ORBIT_CONTROLS_PARAMS.enabled),
    dampingFactor: num(p.dampingFactor, DEFAULT_ORBIT_CONTROLS_PARAMS.dampingFactor),
    minDistance: num(p.minDistance, DEFAULT_ORBIT_CONTROLS_PARAMS.minDistance),
    maxDistance: num(p.maxDistance, DEFAULT_ORBIT_CONTROLS_PARAMS.maxDistance),
    zoomSpeed: num(p.zoomSpeed, DEFAULT_ORBIT_CONTROLS_PARAMS.zoomSpeed),
    minPolarAngle: num(p.minPolarAngle, DEFAULT_ORBIT_CONTROLS_PARAMS.minPolarAngle),
    maxPolarAngle: num(p.maxPolarAngle, DEFAULT_ORBIT_CONTROLS_PARAMS.maxPolarAngle),
    minAzimuthAngle:
      p.minAzimuthAngle === null || p.minAzimuthAngle === undefined
        ? null
        : num(p.minAzimuthAngle, 0),
    maxAzimuthAngle:
      p.maxAzimuthAngle === null || p.maxAzimuthAngle === undefined
        ? null
        : num(p.maxAzimuthAngle, 0),
    enableRotate: bool(p.enableRotate, DEFAULT_ORBIT_CONTROLS_PARAMS.enableRotate),
    enableZoom: bool(p.enableZoom, DEFAULT_ORBIT_CONTROLS_PARAMS.enableZoom),
    enablePan: bool(p.enablePan, DEFAULT_ORBIT_CONTROLS_PARAMS.enablePan),
  }
}

function normalizeRule(value: unknown): OrbitControlRule | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const owner = normalizeOwner(value.owner)
  const containerId = typeof value.containerId === 'string' ? value.containerId.trim() : ''
  // owner 权威；owner 缺失回退 containerId 构造模板级 owner（migration-only 旧数据）
  const effectiveOwner = owner ?? ownerFromContainerId(containerId)
  if (!id || !name || !effectiveOwner) return null
  return {
    id,
    name,
    enabled: value.enabled !== false,
    owner: effectiveOwner,
    ...(containerId ? { containerId } : {}),
    controls: normalizeOrbitControlParams(value.controls),
  }
}

export function normalizeOrbitControlsConfig(value: unknown): OrbitControlsConfigRecord {
  if (!isRecord(value) || !Array.isArray(value.rules)) return DEFAULT_ORBIT_CONTROLS_CONFIG
  return {
    rules: value.rules.map(normalizeRule).filter((rule): rule is OrbitControlRule => rule !== null),
  }
}

/** 规则归属键归一（owner 权威；containerId 回退视作模板级——与 resolveRuleByOwner keyOf 共用） */
export function orbitRuleKeyOf(rule: OrbitControlRule): string | null {
  return rule.owner
    ? ruleOwnershipKey(rule.owner)
    : ownerFromContainerId(rule.containerId ?? '')
      ? ruleOwnershipKey({ templateId: (rule.containerId as string).trim(), subject: null })
      : null
}

export function validateOrbitControlRules(rules: OrbitControlRule[]): string[] {
  const errors: string[] = []
  const ruleIds = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ruleIds.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ruleIds.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = orbitRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条轨道控制配置')
    owners.add(key)
    const c = rule.controls
    if (!Number.isFinite(c.dampingFactor) || c.dampingFactor <= 0) {
      errors.push('阻尼系数必须为正数')
    }
    if (!Number.isFinite(c.minDistance) || c.minDistance < 0) errors.push('最小距离必须 ≥ 0')
    if (!Number.isFinite(c.maxDistance) || c.maxDistance <= 0) errors.push('最大距离必须 > 0')
    if (c.maxDistance < c.minDistance) errors.push('最大距离不能小于最小距离')
    if (!Number.isFinite(c.zoomSpeed) || c.zoomSpeed <= 0 || c.zoomSpeed > 10) {
      errors.push('缩放倍率必须在 (0, 10] 内')
    }
    if (!Number.isFinite(c.minPolarAngle) || c.minPolarAngle < 0) {
      errors.push('最小俯仰角必须 ≥ 0')
    }
    if (!Number.isFinite(c.maxPolarAngle) || c.maxPolarAngle > Math.PI) {
      errors.push('最大俯仰角必须在 [0, π] 内')
    }
    if (c.maxPolarAngle < c.minPolarAngle) errors.push('最大俯仰角不能小于最小俯仰角')
    if (c.minAzimuthAngle !== null && !Number.isFinite(c.minAzimuthAngle)) {
      errors.push('最小水平角必须为数字或 null')
    }
    if (c.maxAzimuthAngle !== null && !Number.isFinite(c.maxAzimuthAngle)) {
      errors.push('最大水平角必须为数字或 null')
    }
  }
  return errors
}

/**
 * 按 owner 解析轨道控制规则（Phase 1a）：owner 精确（templateId+subject）→ 模板级（subject:null）→ none。
 * 兼容旧 containerId 调用（单键 → 模板级 owner；migration-only）。
 */
export function resolveOrbitControlRule(
  config: OrbitControlsConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): OrbitControlRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, orbitRuleKeyOf)
  return hit && validateOrbitControlRules([hit]).length === 0 ? hit : null
}
