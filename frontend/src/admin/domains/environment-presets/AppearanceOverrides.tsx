import { useState } from 'react'
import { Button, ColorPicker, InputNumber, Segmented, Select } from 'antd'
import type { SceneEnvironmentConfig, SceneEnvironmentStyle } from '@shared/types/scene-environment'
import { SEEDTHREE_MOUNTAIN_RANGES, type SeedthreeLightingZone } from '@shared/types/seedthree-config'

type Theme = 'dark' | 'light'
type Value = string | number | string[] | null | undefined
type Field = { key: string; label: string } & (
  | { kind: 'color'; nullable?: boolean }
  | { kind: 'number'; min: number; max: number; step: number }
  | { kind: 'gradient' | 'colors' }
)

const color = (key: string, label: string, nullable = false): Field => ({ key, label, kind: 'color', nullable })
const number = (key: string, label: string, min: number, max: number, step = 1): Field =>
  ({ key, label, kind: 'number', min, max, step })

const backgroundFields: Field[] = [
  { key: 'background.gradient.type', label: '渐变类型', kind: 'gradient' },
  color('background.gradient.radial.centerColor', '渐变中心色'),
  color('background.gradient.radial.midColor', '渐变中段色'),
  number('background.gradient.radial.midOffset', '渐变中段位置（%）', 0, 100),
  color('background.gradient.radial.edgeColor', '渐变边缘色'),
  number('background.gradient.radial.centerX', '渐变中心 X（%）', 0, 100),
  number('background.gradient.radial.centerY', '渐变中心 Y（%）', 0, 100),
  number('background.gradient.radial.radius', '渐变半径（%）', 1, 200),
  number('background.gradient.overlayOpacity', '渐变叠加不透明度', 0, 1, 0.01),
  { key: 'background.gradient.colors', label: '渐变色列表', kind: 'colors' },
  color('background.vignette.color', '暗角颜色'),
  number('background.vignette.topOpacity', '左上暗角强度', 0, 1, 0.01),
  number('background.vignette.bottomOpacity', '底部暗角强度', 0, 1, 0.01),
  number('background.vignette.topReach', '左上暗角延伸（%）', 0, 100),
  number('background.vignette.bottomReach', '底部暗角延伸（%）', 0, 100),
]

const lightFields = (zone: SeedthreeLightingZone): Field[] => {
  const prefix = 'lighting.zones.' + zone
  return [
    color(prefix + '.ambient.color', '环境光颜色'),
    number(prefix + '.ambient.intensity', '环境光强度', 0, 10, 0.01),
    color(prefix + '.hemisphere.skyColor', '半球光天空色'),
    color(prefix + '.hemisphere.groundColor', '半球光地面色'),
    number(prefix + '.hemisphere.intensity', '半球光强度', 0, 10, 0.01),
    color(prefix + '.directional.color', '太阳光颜色', true),
    number(prefix + '.directional.intensity', '太阳光强度', 0, 10, 0.01),
  ]
}

const fogFields: Field[] = [
  number('atmosphere.fog.distance', '线性雾距离（米）', 0, 20000, 10),
  color('atmosphere.fog.mountain.color', '山地雾颜色', true),
  number('atmosphere.fog.mountain.start', '山地雾起点（米）', 0, 10000),
  number('atmosphere.fog.mountain.density', '山地雾密度（1/米）', 0,
    SEEDTHREE_MOUNTAIN_RANGES.fogDensity.max, 0.000001),
  number('atmosphere.fog.mountain.maxOpacity', '山地雾最大不透明度', 0, 1, 0.01),
]

function valueAt(object: unknown, path: string[]): Value {
  let value = object
  for (const key of path) value = (value as Record<string, unknown> | undefined)?.[key]
  return value as Value
}

function withValue(object: Record<string, unknown>, [key, ...rest]: string[], value: Value): Record<string, unknown> {
  const next = { ...object }
  if (rest.length) {
    const child = withValue((next[key] ?? {}) as Record<string, unknown>, rest, value)
    if (Object.keys(child).length) next[key] = child
    else delete next[key]
  } else if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

export function GradientColors({ colors, onChange, disabled }: {
  colors: string[]
  onChange: (colors: string[]) => void
  disabled?: boolean
}) {
  return <>
    {colors.map((color, index) => (
      <div className="st3-env-row-controls" key={index}>
        <ColorPicker value={color} format="hex" disabledAlpha showText disabled={disabled}
          aria-label={'渐变色 ' + (index + 1)}
          onChange={value => onChange(colors.map((item, i) => i === index ? value.toHexString() : item))} />
        <Button size="small" type="text" disabled={disabled}
          aria-label={'移除渐变色 ' + (index + 1)}
          onClick={() => onChange(colors.filter((_, i) => i !== index))}>移除</Button>
      </div>
    ))}
    <Button size="small" disabled={disabled} onClick={() => onChange([...colors, colors.at(-1) ?? '#ffffff'])}>
      添加渐变色
    </Button>
  </>
}

function OverrideField({ field, value, base, set, disabled }: {
  field: Field; value: Value; base: Value; set: (value: Value) => void; disabled?: boolean
}) {
  const active = value === undefined ? base : value
  switch (field.kind) {
    case 'number':
      return <InputNumber size="small" aria-label={field.label} value={typeof value === 'number' ? value : null}
        placeholder={typeof base === 'number' ? String(base) : '继承'} min={field.min} max={field.max} step={field.step}
        disabled={disabled} onChange={value => set(value ?? undefined)} />
    case 'color':
      return <ColorPicker aria-label={field.label} format="hex" disabledAlpha value={typeof active === 'string' ? active : null}
        showText={color => active == null ? '跟随基础值或生境' : color.toHexString()}
        allowClear={field.nullable} onClear={field.nullable ? () => set(null) : undefined}
        disabled={disabled} onChange={color => set(color.toHexString())} />
    case 'gradient':
      return <Select size="small" aria-label={field.label} value={typeof value === 'string' ? value : undefined}
        placeholder={base === 'linear' ? '继承线性' : '继承径向'} options={[
          { label: '径向', value: 'radial' }, { label: '线性', value: 'linear' },
        ]} disabled={disabled} onChange={set} />
    case 'colors':
      return <GradientColors colors={Array.isArray(active) ? active : []} onChange={set} disabled={disabled} />
  }
}

// disabled：外观模式为「自定义」时深浅覆盖不生效，控件整体禁用但保留取值。
export function AppearanceOverrides({ config, zone, onZoneChange, onChange, disabled = false }: {
  config: SceneEnvironmentConfig
  zone: SeedthreeLightingZone
  onZoneChange: (zone: SeedthreeLightingZone) => void
  onChange: (appearance: SceneEnvironmentConfig['appearance']) => void
  disabled?: boolean
}) {
  const [theme, setTheme] = useState<Theme>('dark')
  const { appearance } = config
  return <details className="st3-env-overrides" data-surface="group">
    <summary data-control-kind="flat">深浅主题参数</summary>
    <p className="st3-env-hint">主题覆盖按项保存。继承时使用基础配置，两个主题可分别调整。</p>
    <Segmented<Theme> aria-label="编辑主题" value={theme} onChange={setTheme} disabled={disabled}
      options={[{ label: '深色主题', value: 'dark' }, { label: '浅色主题', value: 'light' }]} />
    {[
      { label: '背景与暗角覆盖', fields: backgroundFields },
      { label: '灯光覆盖', fields: lightFields(zone), zoned: true },
      { label: '雾效覆盖', fields: fogFields },
    ].map(group => <details key={group.label} className="st3-env-overrides" data-surface="group">
      <summary data-control-kind="flat">{group.label}</summary>
      {group.zoned && <Segmented<SeedthreeLightingZone> aria-label="主题灯光档位" value={zone} onChange={onZoneChange}
        disabled={disabled} options={[{ label: '总览档', value: 'overview' }, { label: '详情档', value: 'detail' }]} />}
      {group.fields.map(field => {
        const path = field.key.split('.')
        const variant = appearance[theme]
        const value = valueAt(variant, path)
        const set = (value: Value) => onChange({ ...appearance, [theme]: withValue(variant, path, value) as SceneEnvironmentStyle })
        return <div className="st3-env-row" key={field.key} data-st3-field={`env.appearance.${theme}.${field.key}`}>
          <span className="st3-field-label">{field.label}</span>
          <div className="st3-env-row-controls">
            <OverrideField field={field} base={valueAt(config, path)} value={value} set={set} disabled={disabled} />
            {value !== undefined && <Button size="small" type="text" aria-label={field.label + '恢复继承'}
              disabled={disabled} onClick={() => set(undefined)}>恢复继承</Button>}
          </div>
        </div>
      })}
    </details>)}
  </details>
}
