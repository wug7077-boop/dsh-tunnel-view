/**
 * Bloom 发光配置类型（独立数据域，2026-08-23；Phase 2c 2026-09-07 D6 规则目录范式）。
 * 服务端权威：dsh-plugin/src/features/bloom（单行 Json envelope，GET/PUT /twin/api/bloom）。
 * 前端权威：本文件（admin 配置页 + scene-runtime SceneRenderEffects 共用）。
 *
 * 排除语义（方案 docs/归档/plans/2026-08-23-bloom-selective-independent-plugin-plan.md §4）：
 * - excludeTags：普通部署实例（mesh userData._instanceKey === String(tagId)）不参与 bloom 提取；
 * - excludeGroups：合并渲染体整组（按 Object3D.name 匹配）——合并渲染体无逐实例 Object3D，
 *   标签粒度在其上不可达。组名为场景树中的真实容器组名：
 *   - `S3Layer_LOD*`：SeedThree 树（P8 streamer 挂在 SeedthreeCover → S3Layer_LOD0/1/2 层组；
 *     `*` 为前缀通配）——旧 `SeedthreeTrees`（expandTreeLevel 死代码）已由解析器别名迁移；
 *   - `ForestCover`：森林植被；`GroundCover`：地被/装饰容器组等；
 *   - `TREE_CARD_EXCLUSION_TOKEN`：SeedThree「树卡片」独立排除项——收集所有
 *     `userData.isTreeCard === true` 的卡片实例（远层 billboard 卡 + LOD 高模桶叶片/卡片桶 +
 *     水平树冠投影片），与树骨架解耦（骨架走 `S3Layer_LOD*`）。
 *
 * Phase 2c（D6）：规则目录范式——每条 rule 绑定一个 owner（templateId|subject），params 内嵌全参；
 * 无规则 = 不渲染（默认关安全侧）。旧全局单例形态仅由后端迁移包装承载（legacySnapshot），前端不消费。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** SeedThree「树卡片」独立排除 token（与组名匹配解耦，按 userData.isTreeCard 命中卡片实例）。
 *  单一权威源：resolveBloomExclusion 与 admin BloomConfig GROUP_OPTIONS 共用。 */
export const TREE_CARD_EXCLUSION_TOKEN = 'TreeCard'

/** Bloom 参数（原全局 BloomConfigRecord 全字段内嵌规则；排除语义见文件头） */
export interface BloomParams {
  /** bloom 总开关（false = 不渲染） */
  enabled: boolean
  /** 光晕强度（亮度倍率） */
  strength: number
  /** 扩散半径（光晕模糊半径） */
  radius: number
  /** 亮度门槛：低于此亮度的像素不参与 bloom 提取 */
  threshold: number
  /** 标签排除名单（普通部署实例） */
  excludeTags: number[]
  /** 渲染体整组排除名单（按 Object3D.name 匹配） */
  excludeGroups: string[]
}

/** Bloom 规则（公共壳 + 域专属 params） */
export interface BloomRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2c 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: BloomParams
}

/** Bloom 配置记录（envelope：schemaVersion/revision/rules + 迁移快照） */
export interface BloomConfigRecord {
  schemaVersion?: number
  revision?: number
  migratedFromSingleton?: boolean
  migrationBlocked?: boolean
  migrationBlockedReason?: string
  legacySnapshot?: Record<string, unknown>
  rules: BloomRule[]
}

/** 默认 bloom 参数（服务端 defaults 同源；仅新建规则表单预填，不作为「无规则激活」来源） */
export const DEFAULT_BLOOM_CONFIG: BloomParams = {
  enabled: false,
  strength: 1.5,
  radius: 0.4,
  threshold: 0.85,
  excludeTags: [],
  excludeGroups: [],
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

/** 归一化 bloom 参数（缺字段回退默认；非法值兜底默认字段） */
export function normalizeBloomParams(value: unknown): BloomParams {
  const p = isRecord(value) ? value : {}
  return {
    enabled: bool(p.enabled, DEFAULT_BLOOM_CONFIG.enabled),
    strength: num(p.strength, DEFAULT_BLOOM_CONFIG.strength),
    radius: num(p.radius, DEFAULT_BLOOM_CONFIG.radius),
    threshold: num(p.threshold, DEFAULT_BLOOM_CONFIG.threshold),
    excludeTags: Array.isArray(p.excludeTags)
      ? p.excludeTags.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      : [],
    excludeGroups: Array.isArray(p.excludeGroups)
      ? p.excludeGroups.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [],
  }
}

function normalizeRule(value: unknown): BloomRule | null {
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
    params: normalizeBloomParams(value.params),
  }
}

/**
 * 归一化 bloom 配置（envelope 保留元数据；rules 归一）。
 * 旧全局单例形态（无 rules 字段——迁移前遗留）→ 空规则目录（无规则不渲染；快照由后端承载）。
 */
export function normalizeBloomConfig(value: unknown): BloomConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is BloomRule => rule !== null)
    : []
  return {
    ...(typeof record.schemaVersion === 'number' ? { schemaVersion: record.schemaVersion } : {}),
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    ...(record.migratedFromSingleton === true ? { migratedFromSingleton: true } : {}),
    ...(record.migrationBlocked === true ? { migrationBlocked: true } : {}),
    ...(typeof record.migrationBlockedReason === 'string'
      ? { migrationBlockedReason: record.migrationBlockedReason }
      : {}),
    ...(isRecord(record.legacySnapshot) ? { legacySnapshot: record.legacySnapshot } : {}),
    rules,
  }
}

/** 规则归属键归一（owner 权威；containerId 回退视作模板级） */
export function bloomRuleKeyOf(rule: BloomRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；参数基本约束） */
export function validateBloomRules(rules: BloomRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = bloomRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条 Bloom 配置')
    owners.add(key)
    const p = rule.params
    if (!Number.isFinite(p.strength) || p.strength < 0) errors.push('光晕强度必须 ≥ 0')
    if (!Number.isFinite(p.radius) || p.radius < 0) errors.push('扩散半径必须 ≥ 0')
    if (!Number.isFinite(p.threshold) || p.threshold < 0 || p.threshold > 1) {
      errors.push('亮度门槛必须在 [0,1] 内')
    }
  }
  return errors
}

/**
 * 按 owner 解析 bloom 规则（Phase 2c：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——不渲染 bloom（默认关安全侧）。
 */
export function resolveBloomRule(
  config: BloomConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): BloomRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, bloomRuleKeyOf)
  return hit && validateBloomRules([hit]).length === 0 ? hit : null
}
