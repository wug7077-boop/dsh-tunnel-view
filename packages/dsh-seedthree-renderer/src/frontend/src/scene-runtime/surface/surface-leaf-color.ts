/**
 * SeedThree M4-A 地表叶色（树地同色 §3.1）：物种 tint → 线性空间权重条目，
 * 按 presetId 注册、支持订阅热更新——地表协调材质消费本注册表注入
 * uSCTreeColors/uSCTreeWeights uniform（创建时快照 + 订阅原地刷新，不重建程序）。
 *
 * - 物种叶色权威源是 vendor 物种表（`SPECIES[key].foliage.tint`，sRGB hex），
 *   由接线方（SeedThreeRenderer）注入 resolveTint 读取——本模块不 import vendor，
 *   也禁止复制第二份物种表；
 * - 颜色一律 **线性工作空间** 0..1（与 GLSL 受光前混合一致）；
 * - 任一物种 tint 缺失 → deriveSurfaceLeafColors 整体返回 null，由调用方决定
 *   fallback + 诊断 reason（'species-missing' 等）。
 */
// srgbHexToLinear 来自 shared 纯模块（零依赖）：本模块因此不 import three，
// admin 面板消费本模块（注册表只读视图）不会把 three 拖进 dist-dsh（2026-09-30 复审 P2 处置）。
export { srgbHexToLinear } from '../../shared/utils/srgb'
import { srgbHexToLinear } from '../../shared/utils/srgb'

/** 单物种叶色条目；color 为线性空间 [r,g,b] 0..1，weight 为归一化后权重（和为 1）。 */
export interface SurfaceLeafColorEntry {
  key: string
  color: [number, number, number]
  weight: number
}

/** 单预设叶色源快照；reason=null 表示正常取色，否则记录确定性 fallback 原因。 */
export interface SurfaceLeafColorSource {
  presetId: string
  entries: SurfaceLeafColorEntry[]
  version: number
  /** null=正常；'trees-disabled' | 'species-missing' | ... 供诊断面板/排障读取 */
  reason: string | null
}

/**
 * sRGB hex → 线性空间：实现已迁至 `@shared/utils/srgb`（本文件 re-export 保持
 * 既有消费面与测试 API 稳定）。转换式与 three ColorManagement 逐常量一致；
 * 「单次规范线性化 vs vendor 二次转换」的语义登记随实现迁移，见 shared 模块头注释。
 */

/** 六位精度归一（0.000001 步进；末条吃掉累计误差使权重和严格为 1）。 */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

/**
 * 由物种 key/权重列表推导叶色条目（纯函数）：
 * - 剔除非正权重；权重和 ≤0、物种为空、或任一物种 tint 缺失 → 返回 null；
 * - 权重按和归一化（保留 6 位精度，和为 1）。
 */
export function deriveSurfaceLeafColors(
  species: Array<{ key: string; weight: number }>,
  resolveTint: (key: string) => string | null,
): SurfaceLeafColorEntry[] | null {
  const active = (species ?? []).filter(s => Number.isFinite(s.weight) && s.weight > 0)
  if (!active.length) return null
  const total = active.reduce((sum, s) => sum + s.weight, 0)
  if (!(total > 0)) return null
  const entries: SurfaceLeafColorEntry[] = []
  let used = 0
  active.forEach((s, i) => {
    const tint = resolveTint(s.key)
    if (!tint) return undefined // 任一缺失 → 整体 null（调用方决定 fallback + reason）
    const isLast = i === active.length - 1
    const weight = isLast ? round6(1 - used) : round6(s.weight / total)
    used = round6(used + weight)
    entries.push({ key: s.key, color: srgbHexToLinear(tint), weight })
  })
  if (entries.length !== active.length) return null
  return entries
}

// ── 每预设注册表（Map 存储；订阅回调按 presetId 通知，材质侧原地刷 uniform） ──

interface RegistryValue {
  entries: SurfaceLeafColorEntry[]
  version: number
  reason: string | null
}

const registry = new Map<string, RegistryValue>()
const listeners = new Set<(presetId: string) => void>()
let versionCounter = 0

/**
 * 写入（或删除）一个预设的叶色源：
 * - source=null 删除该预设条目（卸载/预设切换 cleanup 路径）；
 * - source.version 可选：缺省时内部单调自增（调用方也可显式给 version 透传）；
 * - 每次写入都通知订阅者（消费方按 presetId 过滤）。
 */
export function setSurfaceLeafColors(
  presetId: string,
  source: (Omit<SurfaceLeafColorSource, 'presetId' | 'version'> & { version?: number }) | null,
): void {
  if (source === null) {
    registry.delete(presetId)
  } else {
    const version =
      typeof source.version === 'number' && Number.isFinite(source.version)
        ? source.version
        : ++versionCounter
    registry.set(presetId, {
      entries: source.entries,
      version,
      reason: source.reason ?? null,
    })
  }
  for (const fn of listeners) fn(presetId)
}

/** 读取一个预设的叶色源快照；未注册返回 null（消费端走 fallback）。 */
export function getSurfaceLeafColors(presetId: string): SurfaceLeafColorSource | null {
  const hit = registry.get(presetId)
  if (!hit) return null
  return { presetId, entries: hit.entries, version: hit.version, reason: hit.reason }
}

/**
 * 枚举当前注册表全部预设快照（只读诊断视图；§9 面板「有效目标基色」展示用——
 * 协调配置是全局草稿、叶色按绑定预设键控，面板无从得知单一 presetId，
 * 故按「每个已注册预设的物种数 / 回退原因」逐条呈现）。entries 为共享引用，
 * 消费方不得原地修改。
 */
export function listSurfaceLeafColorSources(): SurfaceLeafColorSource[] {
  return Array.from(registry.entries(), ([presetId, v]) => ({
    presetId,
    entries: v.entries,
    version: v.version,
    reason: v.reason,
  }))
}

/** 订阅叶色源变化（回调带 presetId）；返回退订函数。 */
export function subscribeSurfaceLeafColors(fn: (presetId: string) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

// ── 引用计数保留语义（同预设多 mesh 绑定共享条目） ──────────────────────────
// 复审 P1-2：多绑定时任一实例卸载不得删掉整个预设的条目（幸存实例静默退回
// fallback 属静默失效）——持有计数归零才删除。

/** 每 presetId 的持有者计数（retain/release 严格配对）。 */
const retainCounts = new Map<string, number>()

/**
 * 保留语义写入：计数 +1 并 set 当前源；返回 release 函数（计数 −1，**减到 0 才**
 * 删除条目并通知）。同预设多 mesh 绑定各持一个 release，单实例卸载不影响幸存实例。
 */
export function retainSurfaceLeafColors(
  presetId: string,
  source: (Omit<SurfaceLeafColorSource, 'presetId' | 'version'> & { version?: number }) | null,
): () => void {
  retainCounts.set(presetId, (retainCounts.get(presetId) ?? 0) + 1)
  setSurfaceLeafColors(presetId, source)
  return () => {
    const next = (retainCounts.get(presetId) ?? 1) - 1
    if (next <= 0) {
      retainCounts.delete(presetId)
      setSurfaceLeafColors(presetId, null)
    } else {
      retainCounts.set(presetId, next)
    }
  }
}
