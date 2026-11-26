/**
 * SeedThree 树木显示精度与范围（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.2 #3，产出卡 t3；
 * 设计稿 `.st-lod-block` → `.st-lod-title` + `.st-field-label`「分层方式」+ 距离控件）。
 *
 * **导出契约不变（VAL-01）**：
 * - `SeedthreeLodMetric` / `LOD_METRIC_OPTIONS`：分层方式枚举与选项文案逐字不变；
 * - `SeedthreeLodValidation` / `validateSeedthreeLodControls`：签名与**规则集合**不变
 *   （distance 模式近/中景须有限正数且近景 ≤ 中景；screen 模式近/中景不参与分档；远景须为
 *   0（不限）或有限正数）——父组件复用同一函数控制保存，禁止出现第二套规则；
 * - **可访问契约不变**：`role="group"` 名称「树木显示精度与范围」、标签「近景高精度距离（m）」
 *   「中景显示距离（m）」「远景水平覆盖范围（m）」「分层方式」、复选框「不限」、分层方式下拉
 *   （本区块内唯一的 combobox）与三段说明文案逐字保留，供既有组件级用例零改动通过。
 *
 * 样式口径（t9 收口）：类名 `.st3-lod-block` 系列；静态视觉（标题/间距/字号/名称宽度/实时值/
 * 错误位/禁用态配色）全部由 `seedthreeWorkspace.css` 承载；组件内仅保留第三方的结构属性
 * （`size`、`ghost` 等），无 `style={{}}`。禁用态配色由 `data-disabled` 属性键控，
 * 不再按 `disabled` 计算行内颜色。
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { Checkbox, Collapse, InputNumber, Select, Slider } from 'antd'
import type { SeedthreeRingsConfig } from '@shared/types/seedthree-config'

export type SeedthreeLodMetric = 'distance' | 'screen'

/** 分层方式选项（方案 §7.1 文案；不承诺「切换即可不卡」，不展示假设 FPS） */
// eslint-disable-next-line react-refresh/only-export-components
export const LOD_METRIC_OPTIONS: Array<{ value: SeedthreeLodMetric; label: string }> = [
  { value: 'distance', label: '空间距离（推荐）' },
  { value: 'screen', label: '屏幕尺寸（实验性）' },
]

export interface SeedthreeLodValidation {
  near: string | null
  middle: string | null
  far: string | null
  /** 阻止保存的首个原因；null = 可保存（父组件据此禁用保存按钮） */
  blocking: string | null
}

const stepDigits = (step?: number) => {
  const s = (step ?? 1).toString()
  return s.includes('.') ? s.split('.')[1].length : 0
}
const isPositive = (v: number) => Number.isFinite(v) && v > 0
const isNonNegative = (v: number) => Number.isFinite(v) && v >= 0

/**
 * 树木显示范围校验（方案 §7.3）：distance 模式下近/中景须为有限正数且近景 ≤ 中景
 * （相等允许中环区间为空）；screen 模式下近/中景不参与分档，值仅保留、不阻断保存；
 * 远景水平范围两种模式都要求 0（不限）或有限正数。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function validateSeedthreeLodControls(
  rings: SeedthreeRingsConfig,
  lodMetric: SeedthreeLodMetric,
): SeedthreeLodValidation {
  let near: string | null = null
  let middle: string | null = null
  if (lodMetric === 'distance') {
    if (!isPositive(rings.nearRadius)) near = '近景高精度距离须为有限正数'
    if (!isPositive(rings.middleRadius)) middle = '中景显示距离须为有限正数'
    if (!near && !middle && rings.nearRadius > rings.middleRadius) {
      near = '近景高精度距离不得大于中景显示距离（两者相等表示中环为空）'
    }
  }
  const far = isNonNegative(rings.farRadius) ? null : '远景水平覆盖范围须为 0（不限）或有限正数'
  return { near, middle, far, blocking: near ?? middle ?? far }
}

/** 一行距离控件：名称 + 滑块 + 数值框（同一草稿值）+ 实时值；错误原因显示在该行下方 */
function RingRow({
  name,
  min,
  max,
  step,
  value,
  onChange,
  disabled,
  error,
  extra,
}: {
  name: string
  min: number
  max: number
  step: number
  value: number
  onChange: (v: number) => void
  disabled?: boolean
  error?: string | null
  extra?: ReactNode
}) {
  const digits = stepDigits(step)
  const safe = Number.isFinite(Number(value)) ? Number(value) : 0
  return (
    <div
      className="st3-control is-ring"
      data-control={name}
      data-disabled={disabled ? 'true' : 'false'}
    >
      <div className="st3-control-row">
        <span className="st3-control-name is-ring">{name}</span>
        {extra}
        <Slider
          className="st3-control-slider"
          min={min}
          max={max}
          step={step}
          value={safe}
          disabled={disabled}
          onChange={v => onChange(Number(v))}
        />
        <InputNumber
          size="small"
          className="st3-control-input is-ring"
          aria-label={name}
          min={min}
          max={max}
          step={step}
          precision={digits}
          value={safe}
          disabled={disabled}
          onChange={v => onChange(v ?? safe)}
        />
        <output className="st3-control-value st3-control-value-out">
          {safe.toFixed(Math.max(0, Math.min(20, Math.trunc(digits))))}
        </output>
      </div>
      {error && <div className="st3-control-error">{error}</div>}
    </div>
  )
}

export function SeedThreeLodControls({
  lodMetric,
  rings,
  onMetricChange,
  onRingsChange,
  disabled = false,
}: {
  /** 分层方式：'distance' = 近/中环按空间（三维）距离；'screen' = 屏幕投影尺寸（实验性） */
  lodMetric: SeedthreeLodMetric
  rings: SeedthreeRingsConfig
  onMetricChange: (metric: SeedthreeLodMetric) => void
  onRingsChange: (patch: Partial<SeedthreeRingsConfig>) => void
  /** 树木关闭时整体禁用（元素显示距离不受影响，仍可编辑） */
  disabled?: boolean
}) {
  const isDistance = lodMetric === 'distance'
  const farUnlimited = rings.farRadius === 0
  // 「不限」关闭时恢复本次编辑内的有限值；没有历史值才取中景值，不暗中覆盖已有非零值（§7.2）
  const lastFiniteFar = useRef<number | null>(rings.farRadius > 0 ? rings.farRadius : null)
  useEffect(() => {
    if (rings.farRadius > 0) lastFiniteFar.current = rings.farRadius
  }, [rings.farRadius])
  const check = validateSeedthreeLodControls(rings, lodMetric)

  return (
    <div role="group" aria-label="树木显示精度与范围" className="st3-lod-block">
      <div className="st3-lod-title">树木显示精度与范围</div>
      <span className="st3-field-label">分层方式</span>
      <Select
        size="small"
        className="st3-lod-select"
        value={lodMetric}
        disabled={disabled}
        aria-label="分层方式"
        onChange={v => onMetricChange(v)}
        options={LOD_METRIC_OPTIONS}
      />
      <div className="st3-hint st3-lod-hint">
        {isDistance ? (
          <>
            近、中景按相机到树根的空间距离分档：镜头升高后，附近树木会随空间距离增加逐步切换到远景。
          </>
        ) : (
          <>
            近中景精度由屏幕中的树木大小决定：「近景高精度距离」「中景显示距离」不参与分档（值保留，
            切回空间距离即生效）。
          </>
        )}
      </div>
      <RingRow
        name="近景高精度距离（m）"
        min={5}
        max={1000}
        step={10}
        value={rings.nearRadius}
        disabled={disabled || !isDistance}
        error={check.near}
        onChange={v => onRingsChange({ nearRadius: v })}
      />
      <RingRow
        name="中景显示距离（m）"
        min={10}
        max={1500}
        step={10}
        value={rings.middleRadius}
        disabled={disabled || !isDistance}
        error={check.middle}
        onChange={v => onRingsChange({ middleRadius: v })}
      />
      <RingRow
        name="远景水平覆盖范围（m）"
        min={0}
        max={10000}
        step={100}
        value={rings.farRadius}
        disabled={disabled || farUnlimited}
        error={check.far}
        extra={
          <Checkbox
            checked={farUnlimited}
            disabled={disabled}
            onChange={e => {
              if (e.target.checked) {
                onRingsChange({ farRadius: 0 })
              } else {
                onRingsChange({ farRadius: lastFiniteFar.current ?? rings.middleRadius })
              }
            }}
          >
            不限
          </Checkbox>
        }
        onChange={v => onRingsChange({ farRadius: v })}
      />
      <div className="st3-hint st3-lod-foot">
        近、中景包含高度差；远景覆盖按水平距离计算。远景水平边界仍会先裁剪树木。
      </div>
      {/* §7.4 高空检查入口（默认折叠；不接入「自动升高镜头」按钮） */}
      <Collapse
        size="small"
        ghost
        className="st3-lod-collapse"
        items={[
          {
            key: 'high-altitude-check',
            label: '如何检查高空效果',
            children: (
              <ol className="st3-lod-steps">
                <li>保存当前预设；</li>
                <li>在已绑定该预设的场景中查看；</li>
                <li>保持水平位置不变，升高镜头；</li>
                <li>检查树木逐步转为远景、地表元素退场；</li>
                <li>降低镜头，检查植被恢复正常。</li>
              </ol>
            ),
          },
        ]}
      />
    </div>
  )
}
