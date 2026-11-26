/**
 * SeedThree 植被页 · 草/灌木/岩石/枯枝参数面板（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.1 #11，产出卡 t3；
 * 设计稿 `.st-config-view#st-element-config` → `.st-control-wide`「密度（株 / m²）」+「最小尺寸」
 * 「最大尺寸」「显示距离（0 = 隐藏该类）」+「程序化兜底（贴图缺失时生效）」）。
 *
 * 能力口径（CAP-52..CAP-55，逐条保留既有语义，不新增字段、不改数量级）：
 * - 密度（株/m²）：逐类上限/步长/默认提示沿用重构前的 UI 范围；
 * - 尺寸范围（倍）：1 = 当前默认大小，按种子在 min..max 取均匀倍率；范围联动（顺推另一侧）由页面用
 *   既有纯函数 `resolveElementScalePatch` 落地，本组件只上报单侧 patch（受控）；
 * - 显示距离（m，超出隐藏；**0 = 隐藏该类**）：0 合法，与树开关无关（VAL-01 元素侧）；
 * - 程序化兜底开关：仅 `meta.hasFallbackToggle` 的元素有（岩石无贴图依赖，无该开关，CAP-55）；
 * - 草的「风动」开关（`grass.wind`，false = 草叶静止）保留（既有数据结构字段，不新增）。
 *
 * 受控组件：不持有配置、不保存；元素元数据来自 `element-meta.ts`（本组件不硬编码元素清单）。
 * 样式口径（t9 收口）：静态视觉由 `seedthreeWorkspace.css` 的 `.st3-config-view` /
 * `.st3-config-heading` / `.st3-control*` / `.st3-switch-row` / `.st3-hint` 承载；组件内无行内样式。
 */
import { InputNumber, Slider, Switch } from 'antd'
import type { SeedthreeElementScaleConfig } from '@shared/types/seedthree-config'
import type { ElementMeta } from './element-meta'

/** 逐类元素（草/灌木/岩石/枯枝；森林环带未交付，不在本面板范围） */
export type SeedthreeElementKind = 'grass' | 'shrubs' | 'rocks' | 'fallenLimbs'

/** 本面板消费的元素配置切片（与 `SeedthreeGrassConfig` / `SeedthreeElementConfig` 同源） */
export interface SeedthreeElementValue {
  enabled: boolean
  density: number
  scale: SeedthreeElementScaleConfig
  /** 显示距离（m）；0 = 隐藏该类 */
  displayRadius: number
  /** 程序化兜底（贴图缺失时生效） */
  fallback: boolean
  /** 草专属：风动开关（false = 草叶静止） */
  wind?: boolean
}

export interface ElementConfigPanelProps {
  /** 元素类别 */
  kind: SeedthreeElementKind
  /** 元素元数据（label / hasFallbackToggle；来自 element-meta 权威） */
  meta: ElementMeta
  /** 草稿中的该元素配置 */
  value: SeedthreeElementValue
  /** 该元素配置 patch（enabled / density / displayRadius / fallback / wind） */
  onPatch: (patch: Partial<SeedthreeElementValue>) => void
  /** 尺寸范围单侧 patch（区间联动由页面用 `resolveElementScalePatch` 落地） */
  onScaleChange: (patch: Partial<SeedthreeElementScaleConfig>) => void
}

/** 逐类密度控件范围与默认提示（沿用重构前的 UI 范围：max / step / 默认值说明） */
const DENSITY_RANGES: Record<SeedthreeElementKind, { max: number; step: number; def: number }> = {
  grass: { max: 10, step: 0.1, def: 0.25 },
  shrubs: { max: 0.5, step: 0.005, def: 0.002 },
  rocks: { max: 0.5, step: 0.005, def: 0.001 },
  fallenLimbs: { max: 0.2, step: 0.005, def: 0.0005 },
}

const stepDigits = (step?: number) => {
  const s = (step ?? 1).toString()
  return s.includes('.') ? s.split('.')[1].length : 0
}

/** 数值行（名称 + 实时值 + 滑条 + 数值框；`disabled` = 该元素已关闭，参数保留） */
function NumberRow({
  name,
  min,
  max,
  step,
  value,
  disabled,
  onChange,
}: {
  name: string
  min?: number
  max?: number
  step?: number
  value: number
  disabled?: boolean
  onChange: (v: number) => void
}) {
  const digits = stepDigits(step)
  const safe = Number.isFinite(Number(value)) ? Number(value) : 0
  const hasRange = typeof min === 'number' && typeof max === 'number'
  return (
    <div className="st3-control" data-control={name}>
      <div className="st3-control-head">
        <span className="st3-control-name">{name}</span>
        <output className="st3-control-value">
          {safe.toFixed(Math.max(0, Math.min(20, Math.trunc(digits))))}
        </output>
      </div>
      <div className="st3-control-row">
        {hasRange ? (
          <Slider
            className="st3-control-slider"
            min={min}
            max={max}
            step={step}
            value={safe}
            disabled={disabled}
            aria-label={`${name}（滑条）`}
            onChange={v => onChange(Number(v))}
          />
        ) : null}
        <InputNumber
          size="small"
          className="st3-control-input is-wide"
          min={min}
          max={max}
          step={step}
          precision={digits}
          value={safe}
          aria-label={name}
          disabled={disabled}
          onChange={v => onChange(v ?? safe)}
        />
      </div>
    </div>
  )
}

export function ElementConfigPanel({
  kind,
  meta,
  value,
  onPatch,
  onScaleChange,
}: ElementConfigPanelProps) {
  const range = DENSITY_RANGES[kind] ?? DENSITY_RANGES.grass
  const enabled = !!value?.enabled
  /** 元素短名（「草（交叉四边形实例 + 风）」→「草」；全称仍在标题中） */
  const shortLabel = meta.label.split('（')[0] || meta.label
  const scale = value?.scale ?? { min: 1, max: 1 }

  return (
    <div className="st3-config-view" id="st-element-config" data-element={kind}>
      <div className="st3-config-heading">
        <div className="st3-config-heading-main">
          <h2 id="st-element-heading">{meta.label}</h2>
          <p id="st-element-hint">密度、尺寸范围、显示距离与程序化兜底在此维护</p>
        </div>
        <label className="st3-switch-row is-inline">
          <Switch
            checked={enabled}
            aria-label={`启用${shortLabel}`}
            onChange={v => onPatch({ enabled: v })}
          />
          <span className="st3-switch-label">启用{shortLabel}</span>
        </label>
      </div>

      {!enabled ? (
        <p
          className="st3-hint st3-element-disabled-note"
          data-testid={`st3-element-disabled-note-${kind}`}
        >
          该元素已关闭：参数保留，启用后按此配置渲染。
        </p>
      ) : null}

      <div className="st3-control-grid">
        <NumberRow
          name={`密度（株/m²，默认 ${range.def}）`}
          min={0}
          max={range.max}
          step={range.step}
          value={value?.density ?? 0}
          disabled={!enabled}
          onChange={v => onPatch({ density: Math.max(0, v) })}
        />

        <p className="st3-hint st3-control-note">
          尺寸范围（倍）：1 = 当前默认大小；每个实例会按种子在最小和最大尺寸之间随机取值
        </p>
        <NumberRow
          name="最小尺寸（倍）"
          min={0.1}
          max={5}
          step={0.05}
          value={scale.min}
          disabled={!enabled}
          onChange={v => onScaleChange({ min: v })}
        />
        <NumberRow
          name="最大尺寸（倍）"
          min={0.1}
          max={5}
          step={0.05}
          value={scale.max}
          disabled={!enabled}
          onChange={v => onScaleChange({ max: v })}
        />

        {/* 显示距离：0 = 隐藏该类；与树开关无关，元素侧始终可编辑（VAL-01） */}
        <NumberRow
          name="显示距离（m，超出隐藏；0=隐藏该类）"
          min={0}
          max={1000}
          step={10}
          value={value?.displayRadius ?? 0}
          disabled={!enabled}
          onChange={v => onPatch({ displayRadius: Math.max(0, v) })}
        />

        {/* 程序化兜底开关（岩石本为程序化几何 + 灰岩色，无贴图依赖，故无开关） */}
        {meta.hasFallbackToggle ? (
          <label className="st3-switch-row">
            <span className="st3-field-label">程序化兜底（贴图缺失时生效）</span>
            <Switch
              size="small"
              checked={!!value?.fallback}
              aria-label="程序化兜底（贴图缺失时生效）"
              disabled={!enabled}
              onChange={v => onPatch({ fallback: v })}
            />
          </label>
        ) : null}

        {/* 草专属风动开关（既有数据结构字段：false = 草叶静止） */}
        {kind === 'grass' ? (
          <label className="st3-switch-row">
            <span className="st3-field-label">草风动（关闭 = 草叶静止）</span>
            <Switch
              size="small"
              checked={value?.wind !== false}
              aria-label="草风动（关闭 = 草叶静止）"
              disabled={!enabled}
              onChange={v => onPatch({ wind: v })}
            />
          </label>
        ) : null}
      </div>
    </div>
  )
}

export default ElementConfigPanel
