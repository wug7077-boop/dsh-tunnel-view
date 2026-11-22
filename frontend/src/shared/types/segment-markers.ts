/**
 * 单体标尺规则目录共享类型（Phase 2d 重写，2026-09-07 能力绑定收敛 D1-2；对后端 twin-feature-segment-markers）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params（**现役** centerline/gazePoint 两区块内嵌）；
 * owner = { templateId, subject }（subject null = 模板级；containerId 旧字段 migration-only 读源）。
 * 无规则语义：resolve 返回 null → 无容器标尺覆盖（消费方按默认/不激活处理）。
 *
 * P4 T10（2026-09-17，**暂时退役**，TD-026）：`chainageRulers`（里程标尺）与 `markerSphere`（标记球）
 * 两区块退役（二者都消费 chain-linear-v1 的 `linearStart`/`linearEnd`，等真实段里程↔世界坐标映射落地后重建）：
 *  - 类型区块已从本文件删除（不再有命名类型）；
 *  - **遗留字段处置 = 归一化丢弃（ignored）**：`normalizeSegmentMarkersParams` 只搬**现役**区块，
 *    线上规则里残留的 `chainageRulers`/`markerSphere` 一律**不解释、不报错、不带出**
 *    （旧实现本就"缺区块不注入"，删除后等价于"未知区块不注入"），并在下一次保存时自然清除；
 *  - 理由：区块已**退役**（语义无消费者），告警/保留类型只会把操作者引向一个已无意义的概念；
 *    退役事实登记于 TD-026 + 两个组件文件头（`scene-l1/MarkerSphere.tsx` / `LinearRulers.tsx`）。
 *  （服务端 `dsh-plugin/src/features/segment-markers/rules.ts` 仍保留两区块定义与归一化 —— 服务端域本轮不退役，
 *   其区块校验均为条件式 ⇒ 删/留字段都能读写通过；整域退役走 TD-026 挂账。）
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/** 中心线（旧 debug.centerline；几何唯一来源 = P3 读面 centerline.points） */
export interface MarkersCenterline {
  enabled: boolean
  opacity: number
  showRulers: boolean
}

/** L1 注视点（旧 l1.gazePoint） */
export interface MarkersGazePoint {
  enabled: boolean
  color: string
  size: number
  style: 'crosshair' | 'dot' | 'ring'
}

/** 单体标尺参数（**现役**两区块全参内嵌规则；退役区块见文件头 T10 说明） */
export interface SegmentMarkersParams {
  centerline?: MarkersCenterline
  gazePoint?: MarkersGazePoint
}

/** 单体标尺规则（公共壳 + 域专属 params） */
export interface SegmentMarkersRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2d 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: SegmentMarkersParams
}

/** 单体标尺配置记录（envelope：schemaVersion/revision/rules + 迁移快照） */
export interface SegmentMarkersConfigRecord {
  schemaVersion?: number
  revision?: number
  legacySnapshot?: Record<string, unknown>
  migratedFromSingleton?: boolean
  rules: SegmentMarkersRule[]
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

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

function centerline(value: unknown): MarkersCenterline {
  const rec = isRecord(value) ? value : {}
  return {
    enabled: bool(rec.enabled, false),
    opacity: num(rec.opacity, 1),
    showRulers: bool(rec.showRulers, false),
  }
}

function gazePoint(value: unknown): MarkersGazePoint {
  const rec = isRecord(value) ? value : {}
  const style = rec.style === 'dot' || rec.style === 'ring' ? rec.style : 'crosshair'
  return {
    enabled: bool(rec.enabled, false),
    color: str(rec.color, '#ffd666'),
    size: num(rec.size, 12),
    style,
  }
}

/**
 * 归一化单体标尺参数（缺区块不注入；非法字段回退默认）。
 * T10（TD-026）：`chainageRulers`/`markerSphere` 已退役 ⇒ **不读取、不报错**（归一化丢弃，
 * 见文件头「遗留字段处置」）；线上规则的残留字段在下一次保存时自然清除。
 */
export function normalizeSegmentMarkersParams(value: unknown): SegmentMarkersParams {
  const rec = isRecord(value) ? value : {}
  const p: SegmentMarkersParams = {}
  if (rec.centerline !== undefined) p.centerline = centerline(rec.centerline)
  if (rec.gazePoint !== undefined) p.gazePoint = gazePoint(rec.gazePoint)
  return p
}

function normalizeRule(value: unknown): SegmentMarkersRule | null {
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
    params: normalizeSegmentMarkersParams(value.params),
  }
}

/** 归一化配置（envelope 保留元数据；rules 归一；旧单例形态 → 空规则目录） */
export function normalizeSegmentMarkersConfig(value: unknown): SegmentMarkersConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is SegmentMarkersRule => rule !== null)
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
export function segmentMarkersRuleKeyOf(rule: SegmentMarkersRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner；参数约束 —— 仅**现役**区块，退役区块不再校验，见 TD-026） */
export function validateSegmentMarkersRules(rules: SegmentMarkersRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = segmentMarkersRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条标尺配置')
    owners.add(key)
    const p = rule.params
    if (p.centerline && (!Number.isFinite(p.centerline.opacity) || p.centerline.opacity < 0)) {
      errors.push('中心线透明度必须 ≥ 0')
    }
  }
  return errors
}

/**
 * 按 owner 解析单体标尺规则（Phase 2d：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——无容器标尺覆盖。
 */
export function resolveSegmentMarkersRule(
  config: SegmentMarkersConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): SegmentMarkersRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, segmentMarkersRuleKeyOf)
  return hit && validateSegmentMarkersRules([hit]).length === 0 ? hit : null
}

/** @deprecated 单体标尺已规则目录化（Phase 2d 2026-09-07）；预设配置类型仅作迁移期读取面 */
export type SegmentMarkersPresetConfig = SegmentMarkersParams
