/**
 * 地形弯曲规则目录共享类型（B1 重写，2026-09-07 Phase 1b；与后端 twin-feature-terrain-bend 对齐）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params（内嵌全参）；owner = { templateId, subject }
 * （subject null = 模板级；containerId 旧字段 migration-only 读源，新写不产生）。
 * 无规则语义：resolve 返回 null → 不弯曲（enabled=false 兜底，不主动改几何）。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** 弯曲模式：static = 现状（规则启用即弯）；altitude = 相机高度自适应（第二模式） */
export type TerrainBendMode = 'static' | 'altitude'

/** 高度自适应阈值（相机世界 y，米；要求 exitHeight < enterHeight 形成滞回带） */
export interface TerrainBendAltitude {
  /** 进入高度：相机 y ≥ 此值 → 弯曲 */
  enterHeight: number
  /** 退出高度：相机 y ≤ 此值 → 恢复平直 */
  exitHeight: number
}

/** 地形弯曲参数（内嵌全参；默认 = 旧 DEFAULT_TERRAIN_BEND_CONFIG） */
export interface TerrainBendParams {
  /** 弯曲总开关（false = 不弯曲） */
  enabled: boolean
  /** 曲率半径 R（越大越平） */
  radius: number
  /** 淡出起始半径 */
  fadeStart: number
  /** 淡出结束半径 */
  fadeEnd: number
  /** 弯曲模式（缺省/非法值回退 static：存量规则行为零变化） */
  mode?: TerrainBendMode
  /** mode='altitude' 时必填：进入/退出阈值（缺字段回退默认；mode='static' 时忽略但保留数据） */
  altitude?: TerrainBendAltitude
}

/** 地形弯曲规则（公共壳 + 域专属 params） */
export interface TerrainBendRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（B1 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: TerrainBendParams
}

/** 地形弯曲规则目录记录（单例 Json：rules + 服务端 envelope 元数据） */
export interface TerrainBendConfigRecord {
  schemaVersion?: number
  revision?: number
  rules: TerrainBendRule[]
}

/** 默认地形弯曲参数（仅新建规则表单预填；不作为「无规则激活」来源） */
export const DEFAULT_TERRAIN_BEND_PARAMS: TerrainBendParams = {
  enabled: true,
  radius: 80000,
  fadeStart: 4500,
  fadeEnd: 9900,
  mode: 'static',
}

/**
 * 默认高度自适应阈值（方案 §3.3 定案：进 1500 / 出 1200，滞回带 300m）。
 * 1500 高于相机钳制快速路径阈值（CAMERA_CLAMP_FAST_PATH_Y = 1000），语义同为相机世界 y（米）。
 */
export const DEFAULT_TERRAIN_BEND_ALTITUDE: TerrainBendAltitude = {
  enterHeight: 1500,
  exitHeight: 1200,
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

/**
 * 归一化高度阈值：缺字段/非法值回退默认。
 * mode='static' 且未提供 altitude → 返回 undefined（存量规则归一化形状不变，不新增字段）。
 */
function normalizeAltitude(value: unknown, mode: TerrainBendMode): TerrainBendAltitude | undefined {
  if (!isRecord(value)) {
    return mode === 'altitude' ? { ...DEFAULT_TERRAIN_BEND_ALTITUDE } : undefined
  }
  return {
    enterHeight: num(value.enterHeight, DEFAULT_TERRAIN_BEND_ALTITUDE.enterHeight),
    exitHeight: num(value.exitHeight, DEFAULT_TERRAIN_BEND_ALTITUDE.exitHeight),
  }
}

/** 归一化地形弯曲参数（缺字段回退默认；非法值兜底默认字段；mode 非法回退 static） */
export function normalizeTerrainBendParams(value: unknown): TerrainBendParams {
  const p = isRecord(value) ? value : {}
  const mode: TerrainBendMode = p.mode === 'altitude' ? 'altitude' : 'static'
  const altitude = normalizeAltitude(p.altitude, mode)
  return {
    enabled: bool(p.enabled, DEFAULT_TERRAIN_BEND_PARAMS.enabled),
    radius: num(p.radius, DEFAULT_TERRAIN_BEND_PARAMS.radius),
    fadeStart: num(p.fadeStart, DEFAULT_TERRAIN_BEND_PARAMS.fadeStart),
    fadeEnd: num(p.fadeEnd, DEFAULT_TERRAIN_BEND_PARAMS.fadeEnd),
    mode,
    ...(altitude ? { altitude } : {}),
  }
}

function normalizeRule(value: unknown): TerrainBendRule | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const containerId = typeof value.containerId === 'string' ? value.containerId.trim() : ''
  const owner = normalizeOwner(value.owner)
  // owner 权威；owner 缺失回退 containerId 构造模板级 owner（migration-only 旧数据）
  const effectiveOwner = owner ?? ownerFromContainerId(containerId)
  if (!id || !name || !effectiveOwner) return null
  return {
    id,
    name,
    enabled: value.enabled !== false,
    owner: effectiveOwner,
    ...(containerId ? { containerId } : {}),
    params: normalizeTerrainBendParams(value.params),
  }
}

/** 归一化规则目录（保留服务端 envelope 元数据；空/非法输入 → 空目录） */
export function normalizeTerrainBendConfig(value: unknown): TerrainBendConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is TerrainBendRule => rule !== null)
    : []
  return {
    ...(typeof record.schemaVersion === 'number' ? { schemaVersion: record.schemaVersion } : {}),
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    rules,
  }
}

/** 规则归属键归一（owner 权威；containerId 回退视作模板级） */
export function terrainBendRuleKeyOf(rule: TerrainBendRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 高度阈值校验（mode='altitude' 必填；两者须 ≥ 0 且有限，exitHeight < enterHeight 形成滞回） */
function validateAltitude(params: TerrainBendParams, errors: string[]): void {
  if (params.mode !== 'altitude') return
  const alt = params.altitude
  if (!alt) {
    errors.push('高度自适应模式必须配置进入/退出高度')
    return
  }
  const enterOk = Number.isFinite(alt.enterHeight) && alt.enterHeight >= 0
  const exitOk = Number.isFinite(alt.exitHeight) && alt.exitHeight >= 0
  if (!enterOk) errors.push('进入高度必须为 ≥ 0 的有限数')
  if (!exitOk) errors.push('退出高度必须为 ≥ 0 的有限数')
  if (enterOk && exitOk && alt.exitHeight >= alt.enterHeight) {
    errors.push('退出高度必须小于进入高度（滞回）')
  }
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；参数基本约束） */
export function validateTerrainBendRules(rules: TerrainBendRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = terrainBendRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条地形弯曲配置')
    owners.add(key)
    const p = rule.params
    if (!Number.isFinite(p.radius) || p.radius <= 0) errors.push('曲率半径必须为正数')
    if (!Number.isFinite(p.fadeStart) || p.fadeStart < 0) errors.push('淡出起始半径必须 ≥ 0')
    if (!Number.isFinite(p.fadeEnd) || p.fadeEnd < 0) errors.push('淡出结束半径必须 ≥ 0')
    if (p.fadeStart > p.fadeEnd) errors.push('淡出起始半径不能大于结束半径')
    validateAltitude(p, errors)
  }
  return errors
}

/**
 * 按 owner 解析地形弯曲规则（B1：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——不弯曲（enabled=false 兜底，不主动改几何）。
 */
export function resolveTerrainBendRule(
  config: TerrainBendConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): TerrainBendRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, terrainBendRuleKeyOf)
  return hit && validateTerrainBendRules([hit]).length === 0 ? hit : null
}

// 兼容旧名（迁移期读取面；预设形态已退役）
/** @deprecated B1 迁移后地形弯曲为规则目录形态，预设类型仅作旧 JSON 迁移读取面 */
export type TerrainBendPresetConfig = TerrainBendParams
/** @deprecated 见 TerrainBendPresetConfig */
export const DEFAULT_TERRAIN_BEND_CONFIG = DEFAULT_TERRAIN_BEND_PARAMS
