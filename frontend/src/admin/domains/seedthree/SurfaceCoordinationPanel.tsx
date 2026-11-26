/** 地表协调独立配置块；只展示当前运行时已接入的参数。
 *  ★ §9（2026-09-30 用户反馈「地表颜色与设置不一致」修订）：颜色来源 / 有效目标基色 /
 *  与原纹理混合比例 / 协调强度分开呈现——custom 源配置色即目标基色（不受强度与回退色影响，
 *  旧实现 lerp(fallback, custom, strength) 已删）；strength 仅树木叶色源生效，
 *  语义 = 有效叶基色相对回退色的协调强度（0=回退色、1=纯物种 tint 近似色）。 */
import { useEffect, useState } from 'react'
import { InputNumber, Select, Switch } from 'antd'
import type { SeedthreeSurfaceCoordinationConfig } from '@shared/types/seedthree-config'
import {
  listSurfaceLeafColorSources,
  subscribeSurfaceLeafColors,
  type SurfaceLeafColorSource,
} from '../../../scene-runtime/material/surface-leaf-color'

type Config = SeedthreeSurfaceCoordinationConfig

/** 注册表 reason → 面板可读回退原因（与 surface-leaf-color 写入方语义对齐）。 */
const LEAF_FALLBACK_REASON: Record<string, string> = {
  'trees-disabled': '树木未启用，或协调来源未指向树木色',
  'species-missing': '物种叶色 tint 缺失或畸形',
}

/** 叶色注册表快照订阅：运行时按绑定预设写入/删除时即时刷新展示（§9 面板只读诊断）。 */
function useLeafColorSources(): SurfaceLeafColorSource[] {
  const [sources, setSources] = useState<SurfaceLeafColorSource[]>(() =>
    listSurfaceLeafColorSources(),
  )
  useEffect(() => {
    const unsubscribe = subscribeSurfaceLeafColors(() => setSources(listSurfaceLeafColorSources()))
    return unsubscribe
  }, [])
  return sources
}

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  disabled,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  disabled: boolean
  onChange: (value: number) => void
}) {
  return (
    <label className="st3-surface-field">
      <span className="st3-field-label">{label}</span>
      <InputNumber
        aria-label={label}
        size="small"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={next => onChange(next ?? value)}
      />
    </label>
  )
}

export function SurfaceCoordinationPanel({
  value,
  onPatch,
}: {
  value: Config
  onPatch: (patch: Partial<Config>) => void
}) {
  const active = value.enabled && value.mode !== 'original'
  const unsupported =
    value.texture.source === 'asset' ||
    value.mask.source !== 'all' ||
    !!value.mask.excludeAssetId ||
    value.contact.enabled
  const treesSource = value.color.source === 'trees'
  const leafSources = useLeafColorSources()
  const registered = leafSources.filter(s => s.entries.length > 0)
  const speciesCount = registered.reduce((sum, s) => sum + s.entries.length, 0)
  const fallbackReasons = [
    ...new Set(
      leafSources
        .filter(s => !s.entries.length && s.reason)
        .map(s => LEAF_FALLBACK_REASON[s.reason as string] ?? s.reason),
    ),
  ]
  return (
    <section className="st3-env-card st3-surface-card" aria-labelledby="st3-surface-title">
      <div className="st3-env-card-head">
        <span id="st3-surface-title">地表协调</span>
        <label className="st3-env-switch">
          <Switch
            aria-label="启用地表协调"
            checked={value.enabled}
            onChange={enabled => onPatch({ enabled })}
          />
          <span className="st3-env-switch-label">启用</span>
        </label>
      </div>
      <div className="st3-env-card-body">
        <p className="st3-hint st3-env-hint">
          仅作用于明确绑定本预设的 Mesh。原纹理、混合与完全覆盖均可随时切回；关闭树木不影响本配置。
        </p>
        {unsupported ? (
          <p className="st3-inline-alert" role="alert">
            当前草稿包含尚未接入的资产纹理、遮罩或树下遮蔽参数；运行时会保留该 Mesh
            的基础表面，不会假装覆盖成功。
          </p>
        ) : null}
        {value.enabled && value.mode === 'original' ? (
          <p className="st3-hint" role="status">
            当前选择“原纹理”，地表协调不会改变 Mesh；请选择“混合”或“完全覆盖”查看效果。
          </p>
        ) : null}
        {value.enabled && treesSource ? (
          <p className="st3-hint" role="status">
            {registered.length
              ? `有效目标基色：回退色 ${value.color.fallback} ↔ 物种 tint 近似色按协调强度 ` +
                `${value.color.strength} 过渡（已注册 ${registered.length} 个预设、` +
                `${speciesCount} 个物种 tint；物种 tint 为近似色，非实测叶色）。`
              : `有效目标基色：回退色 ${value.color.fallback}（回退原因：${
                  fallbackReasons.length
                    ? fallbackReasons.join('；')
                    : '运行时尚未注册叶色——树木未启用、来源未指向树木色，或 3D 场景未加载'
                }）。`}
            灯光、阴影、雾与色调映射会改变最终像素。
          </p>
        ) : null}
        {value.enabled && !treesSource ? (
          <p className="st3-hint" role="status">
            有效目标基色：自定义色 {value.color.custom}
            （配置色即受光前基准，不受协调强度与回退色影响）。灯光、阴影、雾与色调映射会改变最终像素。
          </p>
        ) : null}
        <div className="st3-surface-grid">
          <label className="st3-surface-field">
            <span className="st3-field-label">地表模式</span>
            <Select
              aria-label="地表模式"
              size="small"
              value={value.mode}
              disabled={!value.enabled}
              options={[
                { value: 'original', label: '原纹理' },
                { value: 'blend', label: '混合' },
                { value: 'replace', label: '完全覆盖' },
              ]}
              onChange={mode => onPatch({ mode })}
            />
          </label>
          <NumberField
            label="与原纹理混合比例"
            value={value.blend}
            min={0}
            max={1}
            step={0.05}
            disabled={!active || value.mode !== 'blend'}
            onChange={blend => onPatch({ blend })}
          />
          <label className="st3-surface-field">
            <span className="st3-field-label">地表颜色来源</span>
            <Select
              aria-label="地表颜色来源"
              size="small"
              value={value.color.source}
              disabled={!active}
              options={[
                { value: 'trees', label: '树木叶色（物种 tint 近似）' },
                { value: 'custom', label: '自定义色' },
              ]}
              onChange={source => onPatch({ color: { ...value.color, source } })}
            />
          </label>
          <label className="st3-surface-field">
            <span className="st3-field-label">自定义地表颜色（即目标基色）</span>
            <input
              aria-label="地表自定义颜色"
              type="color"
              value={value.color.custom}
              disabled={!value.enabled}
              onChange={event =>
                onPatch({
                  color: { ...value.color, source: 'custom', custom: event.target.value },
                })
              }
            />
          </label>
          <label className="st3-surface-field">
            <span className="st3-field-label">回退色（树木叶色不可用时）</span>
            <input
              aria-label="地表回退色"
              type="color"
              value={value.color.fallback}
              disabled={!value.enabled}
              onChange={event =>
                onPatch({ color: { ...value.color, fallback: event.target.value } })
              }
            />
          </label>
          <NumberField
            label="协调强度（仅树木叶色源）"
            value={value.color.strength}
            min={0}
            max={1}
            step={0.05}
            disabled={!active || !treesSource}
            onChange={strength => onPatch({ color: { ...value.color, strength } })}
          />
          <NumberField
            label="亮度"
            value={value.color.brightness}
            min={0}
            max={2}
            step={0.05}
            disabled={!active}
            onChange={brightness => onPatch({ color: { ...value.color, brightness } })}
          />
          <NumberField
            label="饱和度"
            value={value.color.saturation}
            min={0}
            max={2}
            step={0.05}
            disabled={!active}
            onChange={saturation => onPatch({ color: { ...value.color, saturation } })}
          />
          <NumberField
            label="暖度"
            value={value.color.warmth}
            min={-1}
            max={1}
            step={0.05}
            disabled={!active}
            onChange={warmth => onPatch({ color: { ...value.color, warmth } })}
          />
          <NumberField
            label="纹理尺寸（m）"
            value={value.texture.worldSize}
            min={0.1}
            max={10000}
            step={1}
            disabled={!value.enabled}
            onChange={worldSize => onPatch({ texture: { ...value.texture, worldSize } })}
          />
          <NumberField
            label="纹理旋转（°）"
            value={value.texture.rotation}
            min={-360}
            max={360}
            step={5}
            disabled={!value.enabled}
            onChange={rotation => onPatch({ texture: { ...value.texture, rotation } })}
          />
          <NumberField
            label="程序纹理细节"
            value={value.texture.detail}
            min={0}
            max={1}
            step={0.05}
            disabled={!value.enabled}
            onChange={detail => onPatch({ texture: { ...value.texture, detail } })}
          />
          <NumberField
            label="林片尺度（m）"
            value={value.patch.size}
            min={0.1}
            max={10000}
            step={1}
            disabled={!value.enabled}
            onChange={size => onPatch({ patch: { ...value.patch, size } })}
          />
          <NumberField
            label="林片色差"
            value={value.patch.variation}
            min={0}
            max={1}
            step={0.05}
            disabled={!value.enabled}
            onChange={variation => onPatch({ patch: { ...value.patch, variation } })}
          />
          <NumberField
            label="微表面强度"
            value={value.detail.normalStrength}
            min={0}
            max={2}
            step={0.05}
            disabled={!value.enabled}
            onChange={normalStrength => onPatch({ detail: { ...value.detail, normalStrength } })}
          />
          <NumberField
            label="粗糙度"
            value={value.roughness}
            min={0}
            max={1}
            step={0.05}
            disabled={!value.enabled}
            onChange={roughness => onPatch({ roughness })}
          />
          <label className="st3-surface-field">
            <span className="st3-field-label">超远地表</span>
            <Select
              aria-label="超远地表"
              size="small"
              value={value.far.mode}
              disabled={!value.enabled}
              options={[
                { value: 'keep', label: '保持协调地表' },
                { value: 'original', label: '逐渐恢复原纹理' },
              ]}
              onChange={mode => onPatch({ far: { ...value.far, mode } })}
            />
          </label>
          <NumberField
            label="回原起点（m）"
            value={value.far.start}
            min={0}
            max={100000}
            step={10}
            disabled={!active || value.far.mode !== 'original'}
            onChange={start => onPatch({ far: { ...value.far, start } })}
          />
          <NumberField
            label="回原终点（m）"
            value={value.far.end}
            min={0}
            max={100000}
            step={10}
            disabled={!active || value.far.mode !== 'original'}
            onChange={end => onPatch({ far: { ...value.far, end } })}
          />
        </div>
        <p className="st3-hint st3-surface-pending">
          资产纹理、植被/资产遮罩与树下遮蔽参数不在本面板提供启用入口；已保存的相关字段保留，
          运行时按接线状态处理。树木叶色为物种 tint 近似色（vendor 物种表 foliage.tint），
          非逐叶真实取色；最终像素还会受灯光、阴影、雾与色调映射影响。
        </p>
      </div>
    </section>
  )
}
