/**
 * 场景切换动画规则目录共享类型（Phase 2d 重写，2026-09-07 能力绑定收敛 D1-2/D2 收编；
 * P1-1 收尾（Codex）：规则收敛为「仅动画参数」。
 * 对后端 twin-feature-scene-transition）。
 * 规则 = 公共壳（id/name/enabled/owner）+ 域专属 params；P0-3 定案「落点由 replaceSlot/导航
 * 请求携带完整 spec」——transition 规则不再持有层级字段。
 * **`targetLevel` 显式断代（TD-042 #1；残余清理批 INC-A 2026-09-22 定案）**：该字段为
 * **只读兼容字段（断代）**——不再演进、**不引入容器 id 语义**；`normalize` 仅兼容读取旧数据的
 * `'L0' | 'L1'`（非 L0/L1 一律丢弃，防旧数据崩）、`validate` 仅接受 `'L0' | 'L1'`（**不放宽**）。
 * 依据：**生产消费者 0 / 生产者 0**——无任何组件读取本字段；管理端 `toRule()` 恒写 `params: {}`
 * （写面恒不产出）。若将来需要按容器 id 表达落点，**另批新增字段**，不得复用 `targetLevel`。
 * （插件侧同构实现与登记见 `dsh-plugin/src/features/scene-transition/rules.ts`。）
 * 当前骨架 params 为空壳（无动画参数字段），动画参数面待 Phase 3 扩展；规则存在性用于激活门控。
 * owner = { templateId, subject }（subject null = 模板级；containerId 旧字段 migration-only 读源）。
 * 无规则语义：resolve 返回 null → 无容器切换动画覆盖。
 */
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

/**
 * 场景切换动画参数（当前骨架为空壳：仅动画参数，无层级字段；动画参数面待 Phase 3 扩展）。
 * 注：规则存在性（命中且启用）用于切换动画激活门控，params 当前不携带驱动值。
 */
export interface SceneTransitionParams {
  /**
   * @deprecated **已断代（TD-042 #1，只读兼容）**：落点由 replaceSlot/导航请求携带（P0-3），
   * 规则不再持有层级字段。字段仅保留旧数据兼容读（normalize 归一化、写面恒不产出），
   * 不对旧数据删除防崩；**不引入容器 id 语义**——需要时另批新增字段，不复用本字段。
   */
  targetLevel?: 'L0' | 'L1'
}

/** 场景切换动画规则（公共壳 + 域专属 params） */
export interface SceneTransitionRule {
  id: string
  name: string
  enabled: boolean
  /** 规则归属 owner（Phase 2d 权威：templateId|subject；缺省回退 containerId migration-only） */
  owner?: SceneRuleOwnershipKey
  /** 旧单键（migration-only 读源；新写不产生） */
  containerId?: string
  params: SceneTransitionParams
}

/** 场景切换动画配置记录（envelope：schemaVersion/revision/rules + 迁移快照） */
export interface SceneTransitionConfigRecord {
  schemaVersion?: number
  revision?: number
  legacySnapshot?: Record<string, unknown>
  migratedFromSingleton?: boolean
  rules: SceneTransitionRule[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 归一化场景切换动画参数（断代登记：`targetLevel` 仅 `L0`/`L1` 合法——兼容读取旧数据，新配置写不产出；
 *  容器 id 等其它值一律**丢弃**，需容器语义时另批新增字段） */
export function normalizeSceneTransitionParams(value: unknown): SceneTransitionParams {
  const rec = isRecord(value) ? value : {}
  const p: SceneTransitionParams = {}
  if (rec.targetLevel === 'L0' || rec.targetLevel === 'L1') p.targetLevel = rec.targetLevel
  return p
}

function normalizeRule(value: unknown): SceneTransitionRule | null {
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
    params: normalizeSceneTransitionParams(value.params),
  }
}

/** 归一化配置（envelope 保留元数据；rules 归一；旧单例形态 → 空规则目录） */
export function normalizeSceneTransitionConfig(value: unknown): SceneTransitionConfigRecord {
  const record = isRecord(value) ? value : {}
  const rules = Array.isArray(record.rules)
    ? record.rules.map(normalizeRule).filter((rule): rule is SceneTransitionRule => rule !== null)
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
export function sceneTransitionRuleKeyOf(rule: SceneTransitionRule): string | null {
  if (rule.owner) return ruleOwnershipKey(rule.owner)
  const cid = rule.containerId?.trim()
  return cid ? ruleOwnershipKey({ templateId: cid, subject: null }) : null
}

/** 校验规则目录（同 owner 唯一；非空 id/name/owner） */
export function validateSceneTransitionRules(rules: SceneTransitionRule[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const owners = new Set<string>()
  for (const rule of rules) {
    if (!rule.id.trim() || ids.has(rule.id)) errors.push('配置 ID 必须唯一且不能为空')
    ids.add(rule.id)
    if (!rule.name.trim()) errors.push('配置名称不能为空')
    const key = sceneTransitionRuleKeyOf(rule)
    if (!key) {
      errors.push('规则必须绑定 owner（templateId 或旧 containerId）')
      continue
    }
    if (owners.has(key)) errors.push('一个模板/主体只能绑定一条切换动画配置')
    owners.add(key)
    if (
      rule.params.targetLevel !== undefined &&
      rule.params.targetLevel !== 'L0' &&
      rule.params.targetLevel !== 'L1'
    ) {
      // 断代登记（TD-042 #1）：不接受容器 id 等新值——放宽校验即为「新值唯一写出」造通道，本批明确不做
      errors.push('动画落点档位必须为 L0 或 L1')
    }
  }
  return errors
}

/**
 * 按 owner 解析切换动画规则（Phase 2d：owner 精确 → 模板级 → none；兼容旧 containerId 调用）。
 * 返回 null = 无规则/停用/数据不一致——无容器切换动画覆盖。
 */
export function resolveSceneTransitionRule(
  config: SceneTransitionConfigRecord | null | undefined,
  containerIdOrOwner: string | SceneRuleOwnershipKey | null | undefined,
): SceneTransitionRule | null {
  const owner =
    containerIdOrOwner == null || typeof containerIdOrOwner === 'string'
      ? ownerFromContainerId(typeof containerIdOrOwner === 'string' ? containerIdOrOwner : '')
      : containerIdOrOwner
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, sceneTransitionRuleKeyOf)
  return hit && validateSceneTransitionRules([hit]).length === 0 ? hit : null
}

/** @deprecated 场景切换动画已规则目录化（Phase 2d 2026-09-07）；预设配置类型仅作迁移期读取面 */
export type SceneTransitionPresetConfig = SceneTransitionParams
