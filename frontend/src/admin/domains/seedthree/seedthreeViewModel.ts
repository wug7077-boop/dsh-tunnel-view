/**
 * SeedThree 植被页 · 共享纯逻辑层（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.5 #22）。
 *
 * 覆盖：词表描述符取值、元素/参数分组元数据视图、计数与格式化、诊断（LOD 阻塞判定
 * **复用**既有 `validateSeedthreeLodControls`，不重写规则）、草稿脏值比较与差异计数。
 *
 * 硬约束：
 * - **零 React / 零网络 / 零存储**（纯函数，可被 t3/t5 与用例直接调用）；
 * - 物种与参数一律**实时取词表**（`/twin/api/seedthree/species|schema`）：本文件只做
 *   描述符 → 视图的映射与取值，**不硬编码物种清单、不硬编码参数 min/max/step/选项**；
 * - 退化输入（缺字段 / `NaN` / 空词表 / `null`）不抛错，一律给可渲染的兜底值；
 * - 与 `workspace-tier.ts` 分工不重叠：那边是响应式分档（DOM 观测 + 阈值），这边是业务数据。
 */
import type {
  SeedthreeControlDescriptor,
  SeedthreeControlsDict,
  SeedthreeKnobValue,
  SeedthreeRingsConfig,
  SeedthreeSchemaResponse,
  SeedthreeSpeciesItem,
  SeedthreeTreeConfig,
  SeedthreeTreeSpeciesConfig,
} from '@shared/types/seedthree-config'
import { validateSeedthreeFarCardFadeConfig } from '@shared/types/seedthree-config'
import {
  validateSeedthreeLodControls,
  type SeedthreeLodMetric,
  type SeedthreeLodValidation,
} from './SeedThreeLodControls'

/** 词表分组（`getSchema` 的四组；顺序即面板展示顺序） */
export const SCHEMA_GROUP_KEYS = ['shape', 'advanced', 'global', 'lod'] as const
export type SchemaGroupKey = (typeof SCHEMA_GROUP_KEYS)[number]

/** 分组中文名 → 词表 key 的**展示层**映射（词表分组本身仍是权威，不新增/删减分组） */
export const SCHEMA_GROUP_LABELS: Record<SchemaGroupKey, string> = {
  shape: '形态',
  advanced: '高级分枝',
  global: '全局',
  lod: '显示精度',
}

/**
 * 生境/叶型枚举 → 中文显示名（词表值保持上游英文枚举，仅显示层映射；C-052 词表权威不变）。
 * 与既有 `SeedThreeConfig.tsx` 的映射同边界（不得扩张为「物种清单」）。
 */
export const BIOME_LABELS: Record<string, string> = {
  temperate: '温带',
  desert: '沙漠',
}

export const FOLIAGE_LABELS: Record<string, string> = {
  leaves: '阔叶',
  rosette: '莲座叶',
  sprayClusters: '簇状叶',
}

/** 枚举显示名（未知值原样返回；空值给占位符） */
export function biomeLabel(biome?: string | null): string {
  return biome ? (BIOME_LABELS[biome] ?? biome) : '—'
}

export function foliageLabel(foliage?: string | null): string {
  return foliage ? (FOLIAGE_LABELS[foliage] ?? foliage) : '—'
}

/** 描述符的稳定键（词表条目以 `key` 或 `path`（高级分枝）标识） */
export function descriptorKey(desc: SeedthreeControlDescriptor): string {
  return desc.key ?? desc.path ?? ''
}

/**
 * 控件取值：字典未覆盖时回退词表默认值（bool 缺省 false、其余缺省 0）——
 * 与既有页面 `fieldValue` 同口径，避免「同一控件两套取值」。
 */
export function resolveControlValue(
  dict: SeedthreeControlsDict | null | undefined,
  desc: SeedthreeControlDescriptor,
): SeedthreeKnobValue {
  const d = dict ?? {}
  const key = descriptorKey(desc)
  const value = key ? d[key] : undefined
  if (value !== undefined && value !== null) return value
  if (desc.default !== undefined && desc.default !== null) return desc.default
  return desc.type === 'bool' ? false : 0
}

/** 控件类型（词表未标 type 但有 options 的视为下拉；用于控件形态分派） */
export function descriptorKind(
  desc: SeedthreeControlDescriptor,
): 'bool' | 'color' | 'dropdown' | 'number' {
  if (desc.type === 'bool') return 'bool'
  if (desc.type === 'color') return 'color'
  if (desc.options) return 'dropdown'
  return 'number'
}

/** 一个分组的视图项（键 + 描述符 + 当前值 + 形态） */
export interface SchemaControlView {
  key: string
  descriptor: SeedthreeControlDescriptor
  value: SeedthreeKnobValue
  kind: 'bool' | 'color' | 'dropdown' | 'number'
}

/** 一个分组的视图（组名 + 中文标签 + 条目） */
export interface SchemaGroupView {
  group: SchemaGroupKey
  label: string
  controls: SchemaControlView[]
}

/**
 * 词表描述符 → 分组视图（键来自 `getSchema`，值来自草稿字典 + 默认值兜底）。
 * 空词表 / `null` → 返回四个空分组（面板可据此显示空态，而不是崩溃）。
 */
export function schemaGroupViews(
  schema: SeedthreeSchemaResponse | null | undefined,
  dict: SeedthreeControlsDict | null | undefined,
): SchemaGroupView[] {
  return SCHEMA_GROUP_KEYS.map(group => {
    const descriptors = Array.isArray(schema?.[group]) ? (schema?.[group] ?? []) : []
    return {
      group,
      label: SCHEMA_GROUP_LABELS[group],
      controls: descriptors.map(descriptor => ({
        key: descriptorKey(descriptor),
        descriptor,
        value: resolveControlValue(dict, descriptor),
        kind: descriptorKind(descriptor),
      })),
    }
  })
}

/** 分组计数（用于「N 项」徽标；只计有稳定键的条目——无键条目不可写入字典） */
export function schemaGroupCounts(
  schema: SeedthreeSchemaResponse | null | undefined,
): Record<SchemaGroupKey, number> {
  const counts = { shape: 0, advanced: 0, global: 0, lod: 0 } as Record<SchemaGroupKey, number>
  for (const group of SCHEMA_GROUP_KEYS) {
    const descriptors = Array.isArray(schema?.[group]) ? (schema?.[group] ?? []) : []
    counts[group] = descriptors.filter(d => descriptorKey(d) !== '').length
  }
  return counts
}

/**
 * 覆盖计数：草稿字典中**实际写入且不等于词表默认值**的键数量
 * （用于「已覆盖 N / M 项」读数；未被覆盖的键不显示）。
 */
export function overrideCount(
  dict: SeedthreeControlsDict | null | undefined,
  descriptors: SeedthreeControlDescriptor[] | null | undefined,
): number {
  const d = dict ?? {}
  const list = Array.isArray(descriptors) ? descriptors : []
  let n = 0
  for (const desc of list) {
    const key = descriptorKey(desc)
    if (!key) continue
    const value = d[key]
    if (value === undefined || value === null) continue
    const fallback = desc.default ?? (desc.type === 'bool' ? false : 0)
    if (value !== fallback) n += 1
  }
  return n
}

// ── 元素分组元数据视图（计数与分组） ────────────────────────────────────────

/** 元素清单条目（左栏渲染所需最小形状；与 `element-meta.ts` 的 `ElementPanelItem` 同构） */
export interface ElementLike {
  key: string
  label: string
  disabled?: boolean
}

/**
 * 「N / M 可用」计数：只统计可用项（未交付项不计入分子，但计入分母）。
 * 空清单 → `{ used: 0, total: 0 }`（不冒充 5 / 6）。
 */
export function availableCount(items: ElementLike[] | null | undefined): {
  used: number
  total: number
} {
  const list = Array.isArray(items) ? items : []
  return { used: list.filter(i => !i.disabled).length, total: list.length }
}

/** 响应式分档下**应在 DOM 中保留**的元素（视觉隐藏与可访问性一致，§10.2 第 4 条） */
export function shouldHideForNarrow(isNarrow: boolean): boolean {
  return isNarrow
}

// ── 数值 / 单位格式化 ──────────────────────────────────────────────────────

/** 按 step 推导小数位（与控件步进一致；非法 step → 0 位） */
export function stepDigits(step?: number): number {
  if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) return 0
  const s = step.toString()
  return s.includes('.') ? (s.split('.')[1] ?? '').length : 0
}

/** 固定小数位格式化；非有限值给占位符（不抛错） */
export function formatNumber(value: unknown, digits = 0): string {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toFixed(Math.max(0, Math.min(20, Math.trunc(digits))))
}

/** 带单位格式化（如 `1.20 m` / `45°` / `0.42`）；单位可空 */
export function formatWithUnit(value: unknown, unit?: string, digits = 0): string {
  const text = formatNumber(value, digits)
  return unit ? `${text}${unit}` : text
}

/** 密度等小数值：最多 3 位有效小数、去掉尾随零；非法值给占位符 */
export function formatDensity(value: unknown): string {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return '—'
  const text = n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  return text === '' || text === '-' ? '0' : text
}

/** 元素组成摘要（模板库「元素组成」列的既有口径：只列启用的元素标签） */
export function enabledElementLabels(
  flags: Array<{ label: string; enabled: boolean }> | null | undefined,
): string {
  const list = Array.isArray(flags) ? flags : []
  const on = list.filter(f => f.enabled).map(f => f.label)
  return on.length > 0 ? on.join(' / ') : '无'
}

// ── 诊断（含 LOD 阻塞判定复用） ─────────────────────────────────────────────

export type SeedthreeDiagnosticLevel = 'error' | 'warning'

/** 结构化诊断（失败态/校验态统一形状；UI 只渲染，不自行判定） */
export interface SeedthreeDiagnostic {
  level: SeedthreeDiagnosticLevel
  /** 稳定码（用例与埋点据此断言，不依赖文案） */
  code: string
  message: string
  /** 是否阻断主操作（保存） */
  blocking: boolean
}

/**
 * 树木显示范围诊断 —— **复用** `validateSeedthreeLodControls`：
 * 规则集合只允许保持不变（§11.1「禁止删减校验」）；本函数只做「校验结果 → 诊断列表」的
 * 形状转换，不重复判定、不改写原因文案。
 */
export function lodDiagnostics(
  rings: SeedthreeRingsConfig | null | undefined,
  lodMetric: SeedthreeLodMetric | null | undefined,
): SeedthreeDiagnostic[] {
  const safeRings: SeedthreeRingsConfig = {
    nearRadius: Number(rings?.nearRadius),
    middleRadius: Number(rings?.middleRadius),
    farRadius: Number(rings?.farRadius),
  }
  const check: SeedthreeLodValidation = validateSeedthreeLodControls(
    safeRings,
    lodMetric === 'screen' ? 'screen' : 'distance',
  )
  const out: SeedthreeDiagnostic[] = []
  if (check.near)
    out.push({ level: 'error', code: 'lod-near', message: check.near, blocking: true })
  if (check.middle)
    out.push({ level: 'error', code: 'lod-middle', message: check.middle, blocking: true })
  if (check.far) out.push({ level: 'error', code: 'lod-far', message: check.far, blocking: true })
  return out
}

/** LOD 首因（保存阻塞原因）；无阻塞 → `null`。页面据此禁用主操作（VAL-01）。 */
export function lodBlockingReason(
  rings: SeedthreeRingsConfig | null | undefined,
  lodMetric: SeedthreeLodMetric | null | undefined,
): string | null {
  return lodDiagnostics(rings, lodMetric).find(d => d.blocking)?.message ?? null
}

/**
 * 预设保存的阻断原因（VAL-01 / VAL-02）：名称为空优先于 LOD 校验，LOD 校验优先于
 * 均衡远环树卡距离淡出校验（2026-10-09 方案 §2.2 第 4 条）——fade 分支**复用**共享
 * `validateSeedthreeFarCardFadeConfig`（不重写第二套判定）：
 * - 开启且非法的组阻塞保存（即使暂切到其它画质也阻塞：切档只改 quality、不清 farFade）；
 * - 关闭组或缺组不阻塞（草稿参数保留，重新开启后再检查）。
 * 均可保存 → `null`。
 */
export function presetSaveBlockingReason(input: {
  presetName: string
  trees: SeedthreeTreeConfig | null | undefined
}): string | null {
  if (!String(input?.presetName ?? '').trim()) return '预设名称不能为空'
  const trees = input?.trees
  if (!trees || typeof trees !== 'object') return null
  const lod = lodBlockingReason(trees.rings, trees.farCard?.lodMetric)
  if (lod) return lod
  return validateSeedthreeFarCardFadeConfig(trees.farCard?.farFade)
}

// ── 草稿脏值比较与差异计数 ────────────────────────────────────────────────

/** 结构稳定序列化：对象键排序，保证「仅键顺序不同」不算变更 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // undefined / 函数 / 符号在 JSON 里不存在，统一记为空标记（两侧一致即等价）
    return typeof value === 'undefined' ? 'null' : JSON.stringify(value ?? null)
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => typeof v !== 'undefined')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

/** 语义等价（只比内容，不比引用 / 键顺序）；退化输入不抛错 */
export function isSameSeedthreeValue(a: unknown, b: unknown): boolean {
  try {
    return stableStringify(a) === stableStringify(b)
  } catch {
    return false
  }
}

/** 顶层字段差异（`field` = 差异字段名，`dirty` = 该字段是否与基线不同） */
export interface SeedthreeDiffEntry {
  field: string
  dirty: boolean
}

/**
 * 顶层字段逐个比较（草稿 vs 基线），返回**全部**字段的 dirty 标记。
 * 基线为 `null`/`undefined`（如「新建草稿」，无对照）→ 全部视为脏（有草稿内容即视为待保存）。
 */
export function diffTopLevel(draft: unknown, baseline: unknown): SeedthreeDiffEntry[] {
  const d = (draft ?? {}) as Record<string, unknown>
  if (!d || typeof d !== 'object') return []
  if (baseline === null || baseline === undefined) {
    return Object.keys(d).map(field => ({ field, dirty: true }))
  }
  const b = (baseline ?? {}) as Record<string, unknown>
  const fields = Array.from(new Set([...Object.keys(d), ...Object.keys(b)])).sort()
  return fields.map(field => ({ field, dirty: !isSameSeedthreeValue(d[field], b[field]) }))
}

/**
 * 差异计数（顶层字段计「处」，与试点 `scene-presentation` 的「N 处未保存变更」同口径）。
 * 基线缺省（新建草稿）→ 计数 = 草稿非空顶层字段数。
 */
export function countDirtyFields(draft: unknown, baseline: unknown): number {
  return diffTopLevel(draft, baseline).filter(entry => entry.dirty).length
}

/** 未保存变更读数文案（详情栏/未保存条共用；0 处 → `null`，由调用方决定是否渲染） */
export function dirtySummary(draft: unknown, baseline: unknown): string | null {
  const n = countDirtyFields(draft, baseline)
  return n > 0 ? `${n} 处（草稿未提交）` : null
}

// ── 词表派生（生境集合等；不硬编码枚举） ────────────────────────────────────

/** 生境词表 = 物种词表去重派生（`biomes = Set(speciesList.map(s => s.biome))`） */
export function biomesFromSpecies(species: SeedthreeSpeciesItem[] | null | undefined): string[] {
  const list = Array.isArray(species) ? species : []
  return Array.from(new Set(list.map(s => s?.biome).filter((b): b is string => !!b)))
}

/** 物种下拉项（值 = 词表 key，标签 = 词表 name + 显示层生境映射） */
export function speciesOptions(
  species: SeedthreeSpeciesItem[] | null | undefined,
): Array<{ value: string; label: string }> {
  const list = Array.isArray(species) ? species : []
  return list
    .filter(s => !!s?.key)
    .map(s => ({ value: s.key, label: `${s.name}（${biomeLabel(s.biome)}）` }))
}

/** 多物种混交行的展示名（行物种不在词表中时原样回退，不隐藏成空白） */
export function mixRowLabel(
  row: SeedthreeTreeSpeciesConfig | null | undefined,
  species: SeedthreeSpeciesItem[] | null | undefined,
): string {
  const key = row?.species ?? ''
  if (!key) return '—'
  const hit = (Array.isArray(species) ? species : []).find(s => s.key === key)
  return hit ? hit.name : key
}
