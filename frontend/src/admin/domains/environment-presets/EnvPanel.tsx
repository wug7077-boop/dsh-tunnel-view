import { forwardRef, useImperativeHandle, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ColorPicker, InputNumber, Segmented, Slider, Switch } from 'antd'
import type {
  EnvironmentLightDirection,
  SceneEnvironmentAmbientLightConfig,
  SceneEnvironmentAtmosphereConfig,
  SceneEnvironmentBackgroundConfig,
  SceneEnvironmentConfig,
  SceneEnvironmentHemisphereLightConfig,
  SceneEnvironmentLightingConfig,
  SceneEnvironmentLightingZoneConfig,
} from '@shared/types/scene-environment'
import { DEFAULT_SCENE_ENVIRONMENT_CONFIG } from '@shared/types/scene-environment'
import type {
  SeedthreeFogConfig,
  SeedthreeLightingZone,
  SeedthreeShadowLightingConfig,
  SeedthreeTerrainSunOcclusionConfig,
} from '@shared/types/seedthree-config'
import {
  LIGHTING_MAP_SIZES,
  SEEDTHREE_MOUNTAIN_RANGES,
  SEEDTHREE_SUN_COLOR_PRESETS,
  SEEDTHREE_SUN_INTENSITY_MAX,
  SEEDTHREE_SUN_INTENSITY_MIN,
} from '@shared/types/seedthree-config'
import {
  SEEDTHREE_ENVIRONMENT_SECTION_META,
  type SeedthreeEnvironmentSection,
} from './settings'
import { biomeLabel, type SeedthreeTier } from './settings'
import { AppearanceOverrides, GradientColors } from './AppearanceOverrides'
import { findVisibleSeedthreeAnchor, focusSeedthreeAnchor } from './seedthreePanelFocus'

/**
 * 命令式定位句柄（与 TreeConfigPanel / PlacementPanel 同构；文件内各自声明）。
 */
export interface SeedthreePanelFocusHandle {
  /**
   * 按 fieldPath（稳定叶路径，与 `seedthreeWorkbenchModel` 差异 path 同口径）定位字段：
   * 滚入可视区（scrollIntoView）并优先聚焦行内可用控件；控件被条件禁用时聚焦所在行容器。
   * zones 字段（`env.lighting.zones.<档>.…`）命中另一档时**先切视口档再定位**（返回
   * `'focused'`，实际聚焦随重渲染完成）。
   * @returns `'focused'` 已定位（含已受理的切档定位）；`'not-found'` 当前可见面板内无该锚点。
   */
  focusField(path: string): 'focused' | 'not-found'
}

/** zones 字段路径中的视口档段（focusField 切档定位用） */
const ZONE_PATH_RE = /^env\.lighting\.zones\.(overview|detail)\./

export interface EnvPanelProps {
  /** 当前环境预设草稿（受控） */
  draft: SceneEnvironmentConfig
  /** 环境预设草稿 patch（逐元素；子树 patch 须携带完整子树） */
  onPatch: (patch: Partial<SceneEnvironmentConfig>) => void
  /** 生境词表（由物种词表派生，非静态枚举） */
  biomes: string[]
  /** 该预设历史/回滚入口槽位（页面注入；缺省不渲染该入口） */
  snapshotSlot?: ReactNode
  /** 布局分档（窄档单列） */
  tier: SeedthreeTier
  /** 受控分类（light|shadow|fog|motion|effects|all）；未传 = 全参数面板（既有行为） */
  activeSection?: SeedthreeEnvironmentSection
  initialZone?: SeedthreeLightingZone
  /** 分类切换上抛（与 activeSection 成对使用；默认 light 由容器持有并回传） */
  onSectionChange?: (section: SeedthreeEnvironmentSection) => void
}

/**
 * 一行数值控件（名称 + 滑块 + 数值框，同一草稿值）。
 * 数值框与滑块共享 min/max/step，键盘可精确输入（C-057 §4 键盘可达）。
 */
function EnvNumberRow({
  name,
  min,
  max,
  step,
  value,
  disabled,
  testId,
  fieldPath,
  onChange,
}: {
  name: string
  min: number
  max: number
  step: number
  value: number
  disabled?: boolean
  /** 数值框 testid（滑块/数值框共享同一 aria-label 时用于精确定位；可省） */
  testId?: string
  /** 稳定锚点（data-st3-field）；行容器 tabIndex=-1 供 focusField 聚焦 */
  fieldPath?: string
  onChange: (v: number) => void
}) {
  const digits = step.toString().includes('.') ? (step.toString().split('.')[1] ?? '').length : 0
  return (
    <div className="st3-env-row" data-st3-field={fieldPath} tabIndex={fieldPath ? -1 : undefined}>
      <span className="st3-field-label">{name}</span>
      <div className="st3-env-row-controls">
        <Slider
          className="st3-env-slider"
          min={min}
          max={max}
          step={step}
          value={Number.isFinite(value) ? value : min}
          disabled={disabled}
          aria-label={`${name} 滑块`}
          onChange={v => onChange(Number(v))}
        />
        <InputNumber
          size="small"
          className="st3-env-number"
          aria-label={name}
          data-testid={testId}
          min={min}
          max={max}
          step={step}
          precision={digits}
          value={Number.isFinite(value) ? value : min}
          disabled={disabled}
          onChange={v => onChange(Number(v ?? value))}
        />
      </div>
    </div>
  )
}

/** 颜色行（ColorPicker；allowClear 的行留空 = null 跟随生境） */
function EnvColorRow({
  name,
  value,
  disabled,
  testId,
  fieldPath,
  allowClear,
  presets,
  onChange,
  onClear,
}: {
  name: string
  value: string | null
  disabled?: boolean
  testId?: string
  fieldPath?: string
  allowClear?: boolean
  presets?: Array<{ label: string; colors: string[] }>
  onChange: (v: string) => void
  onClear?: () => void
}) {
  return (
    <div className="st3-env-row" data-st3-field={fieldPath} tabIndex={fieldPath ? -1 : undefined}>
      <span className="st3-field-label">{name}</span>
      <div className="st3-env-row-controls">
        <ColorPicker
          value={value ?? null}
          disabled={disabled}
          format="hex"
          showText
          allowClear={allowClear}
          {...(presets ? { presets } : {})}
          data-testid={testId}
          onChange={c => onChange(c.toHexString())}
          {...(allowClear && onClear ? { onClear } : {})}
        />
      </div>
    </div>
  )
}

/**
 * 山地雾 UI 取值区间（M5-C）——单一来源口径：density 用 shared `SEEDTHREE_MOUNTAIN_RANGES`
 * （对数滑杆 + 数值框直存物理值），其余为 UI 收窄档（归一化钳制更宽 ⇒ UI 值恒可通过）。
 */
const FOG_MOUNTAIN_START_MAX = 10000
const FOG_MOUNTAIN_BASE_MIN = -500
const FOG_MOUNTAIN_BASE_MAX = 5000
const FOG_MOUNTAIN_FALLOFF_MIN = 1
const FOG_MOUNTAIN_FALLOFF_MAX = 2000
const FOG_MOUNTAIN_POWER_MIN = 1
const FOG_MOUNTAIN_POWER_MAX = 64

/** 阴影技术参数 UI 区间（保存侧归一化为逐对校验，UI 不做组校验） */
const SHADOW_BIAS_MIN = -0.01
const SHADOW_BIAS_MAX = 0.01
const SHADOW_NORMAL_BIAS_MAX = 10
const SHADOW_RADIUS_MAX = 32
const SHADOW_NEAR_MAX = 1000
const SHADOW_FAR_MAX = 20000
const SHADOW_ORTHO_MIN = -2000
const SHADOW_ORTHO_MAX = 2000

/** 太阳方向（angles 档 UI 区间；方案 §2.3 不夹 5–88°，仰角给 -90..90） */
const SUN_AZIMUTH_MIN = 0
const SUN_AZIMUTH_MAX = 360
const SUN_ELEVATION_MIN = -90
const SUN_ELEVATION_MAX = 90

/**
 * 环境光底座颜色存储形态（保族转换：rgb() 族经取色器改色后仍按 rgb 族回写；
 * hex 族或未知形态 ⇒ hex）。导出供测试直接断言保族合同。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function toStoredEnvLightingColor(
  next: { toHexString(): string; toRgbString(): string },
  prev: string,
): string {
  return /^rgba?\(/i.test(prev.trim()) ? next.toRgbString() : next.toHexString()
}

/**
 * 不可变更新 `lighting.zones[zone]`（ambient/hemisphere/directional/shadow/terrainSunOcclusion
 * 部分覆盖，其余 zone 原样保留），返回**新** lighting 子树整棵上抛——页面 `patchEnv` 是浅
 * 合并，patch `lighting` 必须携带完整子树且不得原地改 draft。旧数据 zones[zone] 缺失时以
 * 新环境默认常量为基值展开。
 */
function patchZoneLighting(
  lighting: SceneEnvironmentLightingConfig,
  zone: SeedthreeLightingZone,
  part: {
    ambient?: Partial<SceneEnvironmentAmbientLightConfig>
    hemisphere?: Partial<SceneEnvironmentHemisphereLightConfig>
    directional?: Partial<SceneEnvironmentLightingZoneConfig['directional']>
    shadow?: Partial<SeedthreeShadowLightingConfig>
    terrainSunOcclusion?: Partial<SeedthreeTerrainSunOcclusionConfig>
  },
): SceneEnvironmentLightingConfig {
  const base = lighting.zones?.[zone] ?? DEFAULT_SCENE_ENVIRONMENT_CONFIG.lighting.zones[zone]
  return {
    zones: {
      ...lighting.zones,
      [zone]: {
        ambient: { ...base.ambient, ...(part.ambient ?? {}) },
        hemisphere: { ...base.hemisphere, ...(part.hemisphere ?? {}) },
        directional: {
          ...base.directional,
          ...(part.directional ?? {}),
          // 方向判别联合整体替换（跨 mode 逐字段合并不产生混合形态）
          direction: part.directional?.direction
            ? part.directional.direction
            : base.directional.direction,
        },
        shadow: { ...base.shadow, ...(part.shadow ?? {}) },
        terrainSunOcclusion: {
          ...base.terrainSunOcclusion,
          ...(part.terrainSunOcclusion ?? {}),
        },
      },
    },
  }
}

/**
 * 密度行（山地雾专用）：**非线性（对数）滑杆 + 精确数值输入**；数值框直存物理值（1/m）。
 */
function EnvDensityRow({
  name,
  value,
  disabled,
  fieldPath,
  onChange,
}: {
  name: string
  value: number
  disabled?: boolean
  fieldPath?: string
  onChange: (v: number) => void
}) {
  const densityMax = SEEDTHREE_MOUNTAIN_RANGES.fogDensity.max
  const LOG_LO = 0.000001
  const LOG_SPAN = Math.log(densityMax / LOG_LO)
  const toPosition = (v: number) =>
    v <= 0 ? 0 : Math.min(1, Math.max(0, Math.log(v / LOG_LO) / LOG_SPAN))
  const fromPosition = (p: number) =>
    p <= 0 ? 0 : Math.round(LOG_LO * Math.exp(LOG_SPAN * p) * 1e6) / 1e6
  const safe = Number.isFinite(value) ? value : 0
  return (
    <div className="st3-env-row" data-st3-field={fieldPath} tabIndex={fieldPath ? -1 : undefined}>
      <span className="st3-field-label">{name}</span>
      <div className="st3-env-row-controls">
        <Slider
          className="st3-env-slider"
          min={0}
          max={1}
          step={0.001}
          value={toPosition(safe)}
          disabled={disabled}
          aria-label={`${name} 滑块`}
          tooltip={{ formatter: p => `${fromPosition(Number(p))} 1/m` }}
          onChange={p => onChange(fromPosition(Number(p)))}
        />
        <InputNumber
          size="small"
          className="st3-env-number"
          aria-label={name}
          min={0}
          max={densityMax}
          step={0.0001}
          value={safe}
          disabled={disabled}
          onChange={v => onChange(Number(v ?? safe))}
        />
      </div>
    </div>
  )
}

/** 元素卡片：标题 + 启用开关 + 附属控件（关闭时控件禁用但保留可见，值不丢） */
function EnvCard({
  title,
  hint,
  enabled,
  onToggle,
  toggleLabel,
  children,
  wide,
  extra,
  noToggle,
  envSection,
  sectionHidden,
  fieldPath,
}: {
  title: string
  hint?: string
  enabled: boolean
  /** noToggle=false 时必传（开关回调）；noToggle=true 的卡可省 */
  onToggle?: (v: boolean) => void
  /** 开关可访问名（如「启用天空」）；缺省 `<title> 启用` */
  toggleLabel?: string
  children?: ReactNode
  /** 跨整行（渲染效果卡） */
  wide?: boolean
  extra?: ReactNode
  /** 无总开关的卡隐藏「启用」Switch（假总开关形似失效控件） */
  noToggle?: boolean
  /** 环境分类标识（data-env-section；常驻卡不传——不随分类隐藏） */
  envSection?: SeedthreeEnvironmentSection
  /** 受控分类下是否隐藏（hidden 属性驱动；兼容模式恒 false） */
  sectionHidden?: boolean
  /** 卡头锚点（data-st3-field，通常是「启用 X」开关字段） */
  fieldPath?: string
}) {
  return (
    <article
      data-surface="group"
      className={`st3-env-card${wide ? ' is-wide' : ''}`}
      data-env-section={envSection}
      hidden={sectionHidden}
    >
      <div
        className="st3-env-card-head"
        data-st3-field={fieldPath}
        tabIndex={fieldPath ? -1 : undefined}
      >
        <span>{title}</span>
        {!noToggle && (
          <label className="st3-env-switch">
            <Switch
              size="small"
              checked={enabled}
              aria-label={toggleLabel ?? `${title} 启用`}
              onChange={onToggle}
            />
            <span className="st3-env-switch-label">启用</span>
          </label>
        )}
      </div>
      <div className="st3-env-card-body">
        {hint ? <p className="st3-hint st3-env-hint">{hint}</p> : null}
        {extra}
        {children}
      </div>
    </article>
  )
}

/** 太阳方向（判别联合）编辑行组：mode 切换整体替换 direction，不跨 mode 合并 */
function DirectionRows({
  direction,
  disabled,
  fieldPath,
  onPatch,
}: {
  direction: EnvironmentLightDirection
  disabled: boolean
  /** 方向锚点（`env.lighting.zones.<档>.directional.direction`，整体替换语义） */
  fieldPath: string
  onPatch: (next: EnvironmentLightDirection) => void
}) {
  const isAngles = direction.mode === 'angles'
  return (
    <>
      <div className="st3-env-row" data-st3-field={fieldPath} tabIndex={-1}>
        <span className="st3-field-label">方向方式</span>
        <div className="st3-env-row-controls">
          <Segmented
            size="small"
            name="st3-sun-direction-mode"
            value={direction.mode}
            disabled={disabled}
            aria-label="方向方式"
            data-testid="st3-sun-direction-mode"
            options={[
              { label: '角度（方位/仰角）', value: 'angles' },
              { label: '偏移向量', value: 'offset' },
            ]}
            onChange={v =>
              onPatch(
                v === 'angles'
                  ? { mode: 'angles', azimuth: 135, elevation: 45 }
                  : { mode: 'offset', offset: [70, 20, -10] },
              )
            }
          />
        </div>
      </div>
      {isAngles ? (
        <>
          <EnvNumberRow
            name="方位角（0-360°）"
            min={SUN_AZIMUTH_MIN}
            max={SUN_AZIMUTH_MAX}
            step={1}
            value={direction.azimuth}
            disabled={disabled}
            onChange={v => onPatch({ mode: 'angles', azimuth: v, elevation: direction.elevation })}
          />
          <EnvNumberRow
            name="仰角（-90-90°）"
            min={SUN_ELEVATION_MIN}
            max={SUN_ELEVATION_MAX}
            step={1}
            value={direction.elevation}
            disabled={disabled}
            onChange={v => onPatch({ mode: 'angles', azimuth: direction.azimuth, elevation: v })}
          />
        </>
      ) : (
        ([0, 1, 2] as const).map(axis => (
          <EnvNumberRow
            key={axis}
            name={`偏移 ${['X', 'Y', 'Z'][axis]}`}
            min={-10000}
            max={10000}
            step={1}
            value={direction.offset[axis]}
            disabled={disabled}
            onChange={v => {
              const next: [number, number, number] = [
                direction.offset[0],
                direction.offset[1],
                direction.offset[2],
              ]
              next[axis] = v
              onPatch({ mode: 'offset', offset: next })
            }}
          />
        ))
      )}
    </>
  )
}

export const EnvPanel = forwardRef<SeedthreePanelFocusHandle, EnvPanelProps>(function EnvPanel(
  { draft, onPatch, biomes, snapshotSlot, tier, activeSection, onSectionChange, initialZone = 'overview' },
  ref,
) {
  const env = draft
  // 受控分类：activeSection 未传 = 全参数面板（既有行为：无分类导航、不隐藏卡片）
  const isSectionControlled = activeSection !== undefined
  const sectionHidden = (section: SeedthreeEnvironmentSection) =>
    isSectionControlled && activeSection !== 'all' && activeSection !== section
  const rootRef = useRef<HTMLDivElement>(null)
  // focusField 跨档定位的待办锚点（切档重渲染后由下方 effect 消费）
  const pendingFocusRef = useRef<string | null>(null)

  // 氛围门 / 各元素启用态（新合同：atmosphere.enabled 是雾/风/云/音效/效果的贡献门）
  const atmoEnabled = env.atmosphere.enabled
  const fog = env.atmosphere.fog
  const fogMountainDisabled = !atmoEnabled || !fog.enabled || fog.mode !== 'mountain'

  // 两档 zones 灯组/阴影/山影共用的视口档（纯 UI 态，不属于 env 配置）
  const [lightingZone, setLightingZone] = useState<SeedthreeLightingZone>(initialZone)
  // 命令式定位：zones 字段命中另一档时先切档，待重渲染后定位
  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    pendingFocusRef.current = null
    const root = rootRef.current
    if (!root) return
    const anchor = findVisibleSeedthreeAnchor(root, pending)
    if (anchor) focusSeedthreeAnchor(anchor)
  })
  useImperativeHandle(ref, () => ({
    focusField(path: string) {
      const root = rootRef.current
      if (!root) return 'not-found'
      const zoneMatch = path.match(ZONE_PATH_RE)
      if (zoneMatch && zoneMatch[1] !== lightingZone) {
        pendingFocusRef.current = path
        setLightingZone(zoneMatch[1] as SeedthreeLightingZone)
        return 'focused'
      }
      const anchor = findVisibleSeedthreeAnchor(root, path)
      if (!anchor) return 'not-found'
      focusSeedthreeAnchor(anchor)
      return 'focused'
    },
  }))
  // 当前档基值（旧数据 zones[zone] 缺失时回新环境默认常量）
  const zoneLighting =
    env.lighting.zones?.[lightingZone] ??
    DEFAULT_SCENE_ENVIRONMENT_CONFIG.lighting.zones[lightingZone]
  // 子树 patch（不可变更新，整棵 lighting/background/atmosphere 上抛）
  const patchAmbient = (part: Partial<SceneEnvironmentAmbientLightConfig>) =>
    onPatch({ lighting: patchZoneLighting(env.lighting, lightingZone, { ambient: part }) })
  const patchHemisphere = (part: Partial<SceneEnvironmentHemisphereLightConfig>) =>
    onPatch({ lighting: patchZoneLighting(env.lighting, lightingZone, { hemisphere: part }) })
  const patchDirectional = (part: Partial<SceneEnvironmentLightingZoneConfig['directional']>) =>
    onPatch({ lighting: patchZoneLighting(env.lighting, lightingZone, { directional: part }) })
  const patchShadow = (part: Partial<SeedthreeShadowLightingConfig>) =>
    onPatch({ lighting: patchZoneLighting(env.lighting, lightingZone, { shadow: part }) })
  const patchTerrainSunOcclusion = (part: Partial<SeedthreeTerrainSunOcclusionConfig>) =>
    onPatch({
      lighting: patchZoneLighting(env.lighting, lightingZone, { terrainSunOcclusion: part }),
    })
  const patchBackground = (part: Partial<SceneEnvironmentBackgroundConfig>) =>
    onPatch({ background: { ...env.background, ...part } })
  const patchAtmosphere = (part: Partial<SceneEnvironmentAtmosphereConfig>) =>
    onPatch({ atmosphere: { ...env.atmosphere, ...part } })

  // 视口档 Segmented（多卡共用同一 state，任一切换全部同步；name 显式互异）
  const zoneSegmented = (groupLabel: string, testId: string) => (
    <div className="st3-env-row">
      <span className="st3-field-label">视口档</span>
      <div className="st3-env-row-controls">
        <Segmented
          size="small"
          name={testId}
          value={lightingZone}
          aria-label={groupLabel}
          data-testid={testId}
          options={[
            { label: '总览', value: 'overview' },
            { label: '详情', value: 'detail' },
          ]}
          onChange={v => setLightingZone(v as SeedthreeLightingZone)}
        />
      </div>
    </div>
  )

  const bgMode = env.background.mode
  const bgDisabled = !env.background.enabled
  // 自定义外观模式直接取基础背景与灯光，深浅主题覆盖不参与取值。
  const overridesDisabled = env.appearance.mode === 'custom'

  return (
    <div
      className="st3-env-panel"
      data-tier={tier}
      ref={rootRef}
      data-env-active-section={activeSection}
    >
      {/* 环境分类导航（受控时渲染，兼容模式不渲染保持全参数面板） */}
      {isSectionControlled ? (
        <div
          className="st3-config-groups"
          role="group"
          aria-label="环境分类"
          data-st3-nav="environment-sections"
        >
          {SEEDTHREE_ENVIRONMENT_SECTION_META.map(m => {
            const active = m.key === activeSection
            return (
              <button
                key={m.key}
                type="button"
                aria-pressed={active}
                aria-controls={m.key === 'all' ? undefined : `st3-env-section-${m.key}`}
                className={`st3-group-tab${active ? ' is-active' : ''}`}
                data-env-section-tab={m.key}
                onClick={() => onSectionChange?.(m.key)}
              >
                <span className="st3-group-tab-label">{m.label}</span>
              </button>
            )
          })}
        </div>
      ) : null}

      {/* 常驻卡：环境总开关 + 氛围门 + 快照入口（不随分类隐藏） */}
      <div data-surface="group" className="st3-env-card is-takeover">
        <div className="st3-env-card-head">
          <span>环境预设</span>
          <label className="st3-env-switch" data-st3-field="env.enabled" tabIndex={-1}>
            <Switch
              aria-label="环境总开关"
              checked={env.enabled}
              onChange={v => onPatch({ enabled: v })}
            />
            <span className="st3-env-switch-label">环境总开关</span>
          </label>
        </div>
        <div className="st3-env-card-body">
          <p className="st3-hint st3-env-hint is-tight">
            环境总开关（关闭 = 清理本环境灯光、天空、雾、风和背景贡献，不复活任何旧来源）。
            参数随当前环境预设保存；在「场景容器」管理页可为容器绑定保存后的预设。
          </p>
          <div className="st3-env-row" data-st3-field="env.atmosphere.enabled" tabIndex={-1}>
            <span className="st3-field-label">氛围（雾/风/云/音效/效果）</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="氛围"
                checked={atmoEnabled}
                onChange={v => patchAtmosphere({ enabled: v })}
              />
            </div>
          </div>
          {snapshotSlot ? <div className="st3-env-snapshot-slot">{snapshotSlot}</div> : null}
        </div>
      </div>

      <div className="st3-env-grid">
        <EnvCard
          title="场景明暗外观"
          hint="固定深浅或跟随页面主题。变体只覆盖视觉值；自定义模式保留基础配色。"
          enabled={true}
          noToggle
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath="env.appearance.mode"
        >
          <div className="st3-env-row" data-st3-field="env.appearance.mode" tabIndex={-1}>
            <span className="st3-field-label">外观模式</span>
            <div className="st3-env-row-controls">
              <Segmented
                aria-label="场景明暗模式"
                value={env.appearance.mode}
                options={[
                  { label: '跟随页面', value: 'follow-ui' },
                  { label: '固定深色', value: 'dark' },
                  { label: '固定浅色', value: 'light' },
                  { label: '自定义', value: 'custom' },
                ]}
                onChange={mode =>
                  onPatch({
                    appearance: {
                      ...env.appearance,
                      mode: mode as SceneEnvironmentConfig['appearance']['mode'],
                    },
                  })
                }
              />
            </div>
          </div>
          {overridesDisabled && (
            <p className="st3-hint st3-env-hint">
              当前为「自定义」外观模式，直接使用基础背景与灯光参数，以下深/浅主题覆盖不生效。
            </p>
          )}
          {(['dark', 'light'] as const).map(theme => (
            <div
              className="st3-env-row"
              data-st3-field={`env.appearance.${theme}.background.color`}
              key={theme}
            >
              <span className="st3-field-label">{theme === 'dark' ? '深色' : '浅色'}背景覆盖</span>
              <div className="st3-env-row-controls">
                <ColorPicker
                  value={env.appearance[theme].background?.color ?? env.background.color}
                  disabledAlpha
                  disabled={overridesDisabled}
                  aria-label={theme === 'dark' ? '深色背景覆盖' : '浅色背景覆盖'}
                  allowClear={env.appearance[theme].background?.color !== undefined}
                  onClear={() => {
                    const { color: _, ...background } = env.appearance[theme].background ?? {}
                    onPatch({ appearance: { ...env.appearance, [theme]: { ...env.appearance[theme], background } } })
                  }}
                  onChange={(_, color) =>
                    onPatch({
                      appearance: {
                        ...env.appearance,
                        [theme]: {
                          ...env.appearance[theme],
                          background: { ...env.appearance[theme].background, color },
                        },
                      },
                    })
                  }
                />
              </div>
            </div>
          ))}
          <AppearanceOverrides config={env} zone={lightingZone} onZoneChange={setLightingZone}
            disabled={overridesDisabled} onChange={appearance => onPatch({ appearance })} />
        </EnvCard>
        {/* 背景（Canvas 颜色与 DOM 渐变/暗角同源；mode 是唯一选择器） */}
        <EnvCard
          title="背景"
          hint="Canvas 背景与 DOM 渐变/暗角同源；模式 = 纯色 / 渐变 / 透明（透明 = 不留背景残留）"
          enabled={env.background.enabled}
          toggleLabel="背景贡献"
          onToggle={v => patchBackground({ enabled: v })}
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath="env.background.enabled"
        >
          <div className="st3-env-row" data-st3-field="env.background.mode" tabIndex={-1}>
            <span className="st3-field-label">背景模式</span>
            <div className="st3-env-row-controls">
              <Segmented
                size="small"
                name="st3-bg-mode"
                value={bgMode}
                disabled={bgDisabled}
                aria-label="背景模式"
                data-testid="st3-bg-mode"
                options={[
                  { label: '纯色', value: 'color' },
                  { label: '渐变', value: 'gradient' },
                  { label: '透明', value: 'transparent' },
                ]}
                onChange={v =>
                  patchBackground({ mode: v as SceneEnvironmentBackgroundConfig['mode'] })
                }
              />
            </div>
          </div>
          <EnvColorRow
            name="背景纯色"
            value={env.background.color}
            disabled={bgDisabled || bgMode !== 'color'}
            testId="st3-bg-color"
            fieldPath="env.background.color"
            onChange={v => patchBackground({ color: v })}
          />
          <div className="st3-env-row" data-st3-field="env.background.gradient.type" tabIndex={-1}>
            <span className="st3-field-label">渐变类型</span>
            <div className="st3-env-row-controls">
              <Segmented
                size="small"
                name="st3-bg-gradient-type"
                value={env.background.gradient.type}
                disabled={bgDisabled || bgMode !== 'gradient'}
                aria-label="渐变类型"
                data-testid="st3-bg-gradient-type"
                options={[
                  { label: '径向', value: 'radial' },
                  { label: '线性', value: 'linear' },
                ]}
                onChange={v =>
                  patchBackground({
                    gradient: {
                      ...env.background.gradient,
                      type: v as SceneEnvironmentBackgroundConfig['gradient']['type'],
                    },
                  })
                }
              />
            </div>
          </div>
          {(
            [
              ['centerColor', '径向渐变中心色', 'color'],
              ['midColor', '径向渐变中段色', 'color'],
              ['midOffset', '径向渐变中段位置', 'number'],
              ['edgeColor', '径向渐变边缘色', 'color'],
              ['centerX', '径向渐变中心 X', 'number'],
              ['centerY', '径向渐变中心 Y', 'number'],
              ['radius', '径向渐变半径', 'number'],
            ] as const
          ).map(([key, label, kind]) =>
            kind === 'color' ? (
              <EnvColorRow
                key={key}
                name={label}
                value={env.background.gradient.radial[key] ?? null}
                allowClear={key === 'midColor'}
                onClear={key === 'midColor' ? () => {
                  const { midColor: _, ...radial } = env.background.gradient.radial
                  patchBackground({ gradient: { ...env.background.gradient, radial } })
                } : undefined}
                disabled={bgDisabled || bgMode !== 'gradient'}
                fieldPath={`env.background.gradient.radial.${key}`}
                onChange={v =>
                  patchBackground({
                    gradient: {
                      ...env.background.gradient,
                      radial: { ...env.background.gradient.radial, [key]: v },
                    },
                  })
                }
              />
            ) : (
              <EnvNumberRow
                key={key}
                name={label}
                min={key === 'midOffset' ? 0 : key === 'radius' ? 1 : 0}
                max={key === 'midOffset' ? 100 : key === 'radius' ? 200 : 100}
                step={1}
                value={env.background.gradient.radial[key] ?? 0}
                disabled={bgDisabled || bgMode !== 'gradient'}
                fieldPath={`env.background.gradient.radial.${key}`}
                onChange={v =>
                  patchBackground({
                    gradient: {
                      ...env.background.gradient,
                      radial: { ...env.background.gradient.radial, [key]: v },
                    },
                  })
                }
              />
            ),
          )}
          <div className="st3-env-row" data-st3-field="env.background.gradient.colors">
            <span className="st3-field-label">渐变色列表</span>
            <GradientColors colors={env.background.gradient.colors ?? []} disabled={bgDisabled || bgMode !== 'gradient'}
              onChange={colors => patchBackground({ gradient: { ...env.background.gradient, colors } })} />
          </div>
          <EnvNumberRow
            name="渐变叠加不透明度（0-1）"
            min={0}
            max={1}
            step={0.01}
            value={env.background.gradient.overlayOpacity}
            disabled={bgDisabled || bgMode !== 'gradient'}
            fieldPath="env.background.gradient.overlayOpacity"
            onChange={v =>
              patchBackground({
                gradient: { ...env.background.gradient, overlayOpacity: v },
              })
            }
          />
          <EnvNumberRow
            name="地面渐变透明度比例（0-1）"
            min={0}
            max={1}
            step={0.01}
            value={env.background.gradient.groundOpacityScale}
            disabled={bgDisabled || bgMode !== 'gradient'}
            fieldPath="env.background.gradient.groundOpacityScale"
            onChange={v =>
              patchBackground({
                gradient: { ...env.background.gradient, groundOpacityScale: v },
              })
            }
          />
          <div
            className="st3-env-row"
            data-st3-field="env.background.vignette.enabled"
            tabIndex={-1}
          >
            <span className="st3-field-label">暗角</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="暗角"
                checked={env.background.vignette.enabled}
                disabled={bgDisabled}
                onChange={v =>
                  patchBackground({
                    vignette: { ...env.background.vignette, enabled: v },
                  })
                }
              />
            </div>
          </div>
          <EnvColorRow
            name="暗角颜色"
            value={env.background.vignette.color}
            disabled={bgDisabled || !env.background.vignette.enabled}
            fieldPath="env.background.vignette.color"
            onChange={v => patchBackground({ vignette: { ...env.background.vignette, color: v } })}
          />
          {(
            [
              ['topOpacity', '顶部暗角强度（0-1）'],
              ['bottomOpacity', '底部暗角强度（0-1）'],
              ['topReach', '顶部暗角范围（%）'],
              ['bottomReach', '底部暗角范围（%）'],
            ] as const
          ).map(([key, label]) => (
            <EnvNumberRow
              key={key}
              name={label}
              min={0}
              max={key.endsWith('Opacity') ? 1 : 100}
              step={key.endsWith('Opacity') ? 0.01 : 1}
              value={env.background.vignette[key]}
              disabled={bgDisabled || !env.background.vignette.enabled}
              fieldPath={`env.background.vignette.${key}`}
              onChange={v =>
                patchBackground({ vignette: { ...env.background.vignette, [key]: v } })
              }
            />
          ))}
        </EnvCard>

        <EnvCard
          title="天空"
          hint="生境派生天顶 / 地平线渐变（无独立 colorMode 词表）"
          enabled={env.atmosphere.sky.enabled}
          toggleLabel="启用天空"
          onToggle={v => patchAtmosphere({ sky: { enabled: v } })}
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath="env.atmosphere.sky.enabled"
        />

        {/* 太阳（方向光，按视口档取值；方向为 angles/offset 判别联合整体替换） */}
        <EnvCard
          title="太阳"
          hint="词表范围：方位角 0-360° / 强度 0-10；颜色留空 = 跟随生境太阳色；角度不夹 5–88°（方向可改偏移向量）"
          enabled={zoneLighting.directional.enabled}
          toggleLabel="启用太阳"
          onToggle={v => patchDirectional({ enabled: v })}
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath={`env.lighting.zones.${lightingZone}.directional.enabled`}
        >
          {zoneSegmented('太阳视口档', 'st3-lighting-zone-directional')}
          <EnvNumberRow
            name="强度（0-10）"
            min={SEEDTHREE_SUN_INTENSITY_MIN}
            max={SEEDTHREE_SUN_INTENSITY_MAX}
            step={0.1}
            value={zoneLighting.directional.intensity}
            disabled={!zoneLighting.directional.enabled}
            fieldPath={`env.lighting.zones.${lightingZone}.directional.intensity`}
            onChange={v => patchDirectional({ intensity: v })}
          />
          <EnvColorRow
            name="颜色"
            value={zoneLighting.directional.color}
            disabled={!zoneLighting.directional.enabled}
            testId="st3-sun-color"
            fieldPath={`env.lighting.zones.${lightingZone}.directional.color`}
            allowClear
            presets={SEEDTHREE_SUN_COLOR_PRESETS}
            onChange={v => patchDirectional({ color: v })}
            onClear={() => patchDirectional({ color: null })}
          />
          <DirectionRows
            direction={zoneLighting.directional.direction}
            disabled={!zoneLighting.directional.enabled}
            fieldPath={`env.lighting.zones.${lightingZone}.directional.direction`}
            onPatch={next => patchDirectional({ direction: next })}
          />
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.directional.followGaze`}
            tabIndex={-1}
          >
            <span className="st3-field-label">跟随注视点</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="跟随注视点"
                checked={zoneLighting.directional.followGaze}
                disabled={!zoneLighting.directional.enabled}
                onChange={v => patchDirectional({ followGaze: v })}
              />
            </div>
          </div>
        </EnvCard>

        {/* 环境光底座（按视口档取值；可与半球光同开） */}
        <EnvCard
          title="环境光底座"
          hint="环境光底座（可与半球光同时开启）；总览 / 详情两档分别取值"
          enabled={zoneLighting.ambient.enabled}
          toggleLabel="底座开关"
          onToggle={v => patchAmbient({ enabled: v })}
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath={`env.lighting.zones.${lightingZone}.ambient.enabled`}
        >
          {zoneSegmented('环境光底座视口档', 'st3-lighting-zone-ambient')}
          <EnvNumberRow
            name="底座强度（0-10）"
            min={0}
            max={10}
            step={0.1}
            value={zoneLighting.ambient.intensity}
            disabled={!zoneLighting.ambient.enabled}
            fieldPath={`env.lighting.zones.${lightingZone}.ambient.intensity`}
            onChange={v => patchAmbient({ intensity: v })}
          />
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.ambient.color`}
            tabIndex={-1}
          >
            <span className="st3-field-label">底座颜色</span>
            <div className="st3-env-row-controls">
              {/* 颜色原样存储：rgb() 族经 toStoredEnvLightingColor 保族回写（不强制转 hex） */}
              <ColorPicker
                value={zoneLighting.ambient.color}
                showText
                disabledAlpha
                disabled={!zoneLighting.ambient.enabled}
                data-testid="st3-ambient-color"
                onChange={value =>
                  patchAmbient({
                    color: toStoredEnvLightingColor(value, zoneLighting.ambient.color),
                  })
                }
              />
            </div>
          </div>
        </EnvCard>

        {/* 半球光（旧补光去向；天穹色自上、地色自下，可与底座同开） */}
        <EnvCard
          title="半球光"
          hint="天光色自上、地色自下的半球光（旧「补光」去向）；可与环境光底座同时开启"
          enabled={zoneLighting.hemisphere.enabled}
          toggleLabel="半球光开关"
          onToggle={v => patchHemisphere({ enabled: v })}
          envSection="light"
          sectionHidden={sectionHidden('light')}
          fieldPath={`env.lighting.zones.${lightingZone}.hemisphere.enabled`}
        >
          {zoneSegmented('半球光视口档', 'st3-lighting-zone-hemisphere')}
          <EnvNumberRow
            name="强度（0-5）"
            min={0}
            max={5}
            step={0.1}
            value={zoneLighting.hemisphere.intensity}
            disabled={!zoneLighting.hemisphere.enabled}
            fieldPath={`env.lighting.zones.${lightingZone}.hemisphere.intensity`}
            onChange={v => patchHemisphere({ intensity: v })}
          />
          <EnvColorRow
            name="天光色"
            value={zoneLighting.hemisphere.skyColor}
            disabled={!zoneLighting.hemisphere.enabled}
            testId="st3-fill-sky-color"
            fieldPath={`env.lighting.zones.${lightingZone}.hemisphere.skyColor`}
            onChange={v => patchHemisphere({ skyColor: v })}
          />
          <EnvColorRow
            name="地色"
            value={zoneLighting.hemisphere.groundColor}
            disabled={!zoneLighting.hemisphere.enabled}
            testId="st3-fill-ground-color"
            fieldPath={`env.lighting.zones.${lightingZone}.hemisphere.groundColor`}
            onChange={v => patchHemisphere({ groundColor: v })}
          />
        </EnvCard>

        {/* 阴影（按视口档取值；四开关语义独立）；山影为独立管线单独成卡 */}
        <EnvCard
          title="阴影"
          hint="环境太阳影图参数面（四开关语义各自独立）；远卡山体遮挡（山影）是独立管线，在下一张卡单独配置"
          enabled
          noToggle
          envSection="shadow"
          sectionHidden={sectionHidden('shadow')}
        >
          {zoneSegmented('阴影视口档', 'st3-lighting-zone-shadow')}
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.shadow.canvasEnabled`}
            tabIndex={-1}
          >
            <span className="st3-field-label">实时阴影贴图</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="实时阴影贴图"
                checked={zoneLighting.shadow.canvasEnabled}
                onChange={v => patchShadow({ canvasEnabled: v })}
              />
            </div>
          </div>
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.shadow.castEnabled`}
            tabIndex={-1}
          >
            <span className="st3-field-label">太阳投射</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="太阳投射"
                checked={zoneLighting.shadow.castEnabled}
                onChange={v => patchShadow({ castEnabled: v })}
              />
            </div>
          </div>
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.shadow.modelReceiveShadow`}
            tabIndex={-1}
          >
            <span className="st3-field-label">模型接收</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="模型接收阴影"
                checked={zoneLighting.shadow.modelReceiveShadow}
                onChange={v => patchShadow({ modelReceiveShadow: v })}
              />
            </div>
          </div>
          <EnvNumberRow
            name="接收强度（0-1）"
            min={0}
            max={1}
            step={0.05}
            value={zoneLighting.shadow.modelShadowStrength}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.modelShadowStrength`}
            onChange={v => patchShadow({ modelShadowStrength: v })}
          />
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.shadow.mapSize`}
            tabIndex={-1}
          >
            <span className="st3-field-label">贴图大小</span>
            <div className="st3-env-row-controls">
              <Segmented
                size="small"
                name="st3-shadow-mapsize"
                value={zoneLighting.shadow.mapSize}
                aria-label="贴图大小"
                data-testid="st3-shadow-mapsize"
                options={LIGHTING_MAP_SIZES.map(size => ({ label: String(size), value: size }))}
                onChange={v => patchShadow({ mapSize: Number(v) })}
              />
            </div>
          </div>
          <EnvNumberRow
            name="偏移 bias"
            min={SHADOW_BIAS_MIN}
            max={SHADOW_BIAS_MAX}
            step={0.0005}
            value={zoneLighting.shadow.bias}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.bias`}
            onChange={v => patchShadow({ bias: v })}
          />
          <EnvNumberRow
            name="法线偏置 normalBias"
            min={0}
            max={SHADOW_NORMAL_BIAS_MAX}
            step={0.1}
            value={zoneLighting.shadow.normalBias}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.normalBias`}
            onChange={v => patchShadow({ normalBias: v })}
          />
          <EnvNumberRow
            name="柔和半径 radius"
            min={0}
            max={SHADOW_RADIUS_MAX}
            step={0.5}
            value={zoneLighting.shadow.radius}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.radius`}
            onChange={v => patchShadow({ radius: v })}
          />
          <EnvNumberRow
            name="阴影近面（m）"
            min={1}
            max={SHADOW_NEAR_MAX}
            step={1}
            value={zoneLighting.shadow.near}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.near`}
            onChange={v => patchShadow({ near: v })}
          />
          <EnvNumberRow
            name="阴影远面（m）"
            min={1}
            max={SHADOW_FAR_MAX}
            step={10}
            value={zoneLighting.shadow.far}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.far`}
            onChange={v => patchShadow({ far: v })}
          />
          <EnvNumberRow
            name="正交盒左（m）"
            min={SHADOW_ORTHO_MIN}
            max={SHADOW_ORTHO_MAX}
            step={10}
            value={zoneLighting.shadow.left}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.left`}
            onChange={v => patchShadow({ left: v })}
          />
          <EnvNumberRow
            name="正交盒右（m）"
            min={SHADOW_ORTHO_MIN}
            max={SHADOW_ORTHO_MAX}
            step={10}
            value={zoneLighting.shadow.right}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.right`}
            onChange={v => patchShadow({ right: v })}
          />
          <EnvNumberRow
            name="正交盒上（m）"
            min={SHADOW_ORTHO_MIN}
            max={SHADOW_ORTHO_MAX}
            step={10}
            value={zoneLighting.shadow.top}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.top`}
            onChange={v => patchShadow({ top: v })}
          />
          <EnvNumberRow
            name="正交盒下（m）"
            min={SHADOW_ORTHO_MIN}
            max={SHADOW_ORTHO_MAX}
            step={10}
            value={zoneLighting.shadow.bottom}
            fieldPath={`env.lighting.zones.${lightingZone}.shadow.bottom`}
            onChange={v => patchShadow({ bottom: v })}
          />
          <p className="st3-hint st3-env-hint">
            近/远面与正交盒为成组校验（保存时整体判定：远面须大于近面、左右/上下须成盒），
            面板内可先分别修改两值再一起保存。
          </p>
        </EnvCard>

        {/* 远卡山体遮挡（山影）：树卡太阳直射项的独立视觉管线 */}
        <EnvCard
          title="远卡山体遮挡（山影）"
          hint="山影只作用于树卡太阳直射项，与阴影卡的影图是两条独立管线（当前视口仅保存参数，暂未接入实时渲染）"
          enabled={zoneLighting.terrainSunOcclusion.enabled}
          toggleLabel="山影启用"
          onToggle={v => patchTerrainSunOcclusion({ enabled: v })}
          envSection="shadow"
          sectionHidden={sectionHidden('shadow')}
          fieldPath={`env.lighting.zones.${lightingZone}.terrainSunOcclusion.enabled`}
        >
          {zoneSegmented('山影视口档', 'st3-lighting-zone-sunvis')}
          <EnvNumberRow
            name="保底下限"
            min={0}
            max={1}
            step={0.05}
            value={zoneLighting.terrainSunOcclusion.floor}
            testId="st3-sunvis-floor"
            fieldPath={`env.lighting.zones.${lightingZone}.terrainSunOcclusion.floor`}
            onChange={v => patchTerrainSunOcclusion({ floor: v })}
          />
          <EnvNumberRow
            name="软影带宽"
            min={0.001}
            max={0.05}
            step={0.001}
            value={zoneLighting.terrainSunOcclusion.softness}
            testId="st3-sunvis-softness"
            fieldPath={`env.lighting.zones.${lightingZone}.terrainSunOcclusion.softness`}
            onChange={v => patchTerrainSunOcclusion({ softness: v })}
          />
          <div
            className="st3-env-row"
            data-st3-field={`env.lighting.zones.${lightingZone}.terrainSunOcclusion.filterRadius`}
            tabIndex={-1}
          >
            <span className="st3-field-label">滤波半径</span>
            <div className="st3-env-row-controls">
              <Segmented
                size="small"
                name="st3-sunvis-filter"
                value={zoneLighting.terrainSunOcclusion.filterRadius}
                aria-label="滤波半径"
                data-testid="st3-sunvis-filter"
                options={[1, 3, 5].map(radius => ({ label: String(radius), value: radius }))}
                onChange={v => patchTerrainSunOcclusion({ filterRadius: Number(v) })}
              />
            </div>
          </div>
        </EnvCard>

        {/* 雾 / 霾（线性/山地两模式参数完整保存，切模式不清另一模式参数） */}
        <EnvCard
          title="雾 / 霾"
          hint="距离雾 / 山地密度雾（全局唯一雾源）；模式与参数保存即生效，两种模式参数完整保存"
          enabled={fog.enabled}
          toggleLabel="启用雾"
          onToggle={v => patchAtmosphere({ fog: { ...fog, enabled: v } })}
          envSection="fog"
          sectionHidden={sectionHidden('fog')}
          fieldPath="env.atmosphere.fog.enabled"
        >
          <div className="st3-env-row" data-st3-field="env.atmosphere.fog.mode" tabIndex={-1}>
            <span className="st3-field-label">雾模式</span>
            <div className="st3-env-row-controls">
              <Segmented
                size="small"
                name="st3-fog-mode"
                value={fog.mode}
                disabled={!atmoEnabled || !fog.enabled}
                aria-label="雾模式"
                data-testid="st3-fog-mode"
                options={[
                  { label: '线性（距离）', value: 'linear' },
                  { label: '山地（密度）', value: 'mountain' },
                ]}
                onChange={v =>
                  patchAtmosphere({ fog: { ...fog, mode: v as SeedthreeFogConfig['mode'] } })
                }
              />
            </div>
          </div>
          <EnvNumberRow
            name="距离（m）"
            min={1}
            max={20000}
            step={10}
            value={fog.distance}
            disabled={!atmoEnabled || !fog.enabled || fog.mode !== 'linear'}
            fieldPath="env.atmosphere.fog.distance"
            onChange={v => patchAtmosphere({ fog: { ...fog, distance: v } })}
          />
          <EnvColorRow
            name="雾色"
            value={fog.mountain.color}
            disabled={fogMountainDisabled}
            testId="st3-fog-mountain-color"
            fieldPath="env.atmosphere.fog.mountain.color"
            allowClear
            onChange={v =>
              patchAtmosphere({
                fog: { ...fog, mountain: { ...fog.mountain, color: v } },
              })
            }
            onClear={() =>
              patchAtmosphere({
                fog: { ...fog, mountain: { ...fog.mountain, color: null } },
              })
            }
          />
          <p className="st3-hint st3-env-hint">
            颜色留空（清空按钮）= 跟随生境地平线色（null，不是黑色）；密度为物理值（1/m，
            长度倒数）——滑杆为对数刻度便于小值精调，数值框直存物理值、不经滑杆量化。
          </p>
          <EnvNumberRow
            name="起点（m）"
            min={0}
            max={FOG_MOUNTAIN_START_MAX}
            step={1}
            value={fog.mountain.start}
            disabled={fogMountainDisabled}
            fieldPath="env.atmosphere.fog.mountain.start"
            onChange={v =>
              patchAtmosphere({ fog: { ...fog, mountain: { ...fog.mountain, start: v } } })
            }
          />
          <EnvDensityRow
            name="密度（1/m）"
            value={fog.mountain.density}
            disabled={fogMountainDisabled}
            fieldPath="env.atmosphere.fog.mountain.density"
            onChange={v =>
              patchAtmosphere({ fog: { ...fog, mountain: { ...fog.mountain, density: v } } })
            }
          />
          <EnvNumberRow
            name="最大不透明度（0-1）"
            min={0}
            max={1}
            step={0.01}
            value={fog.mountain.maxOpacity}
            disabled={fogMountainDisabled}
            fieldPath="env.atmosphere.fog.mountain.maxOpacity"
            onChange={v =>
              patchAtmosphere({
                fog: { ...fog, mountain: { ...fog.mountain, maxOpacity: v } },
              })
            }
          />
          <div
            className="st3-env-row"
            data-st3-field="env.atmosphere.fog.mountain.height.enabled"
            tabIndex={-1}
          >
            <span className="st3-field-label">高度衰减</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="启用高度衰减"
                checked={fog.mountain.height.enabled}
                disabled={fogMountainDisabled}
                onChange={v =>
                  patchAtmosphere({
                    fog: {
                      ...fog,
                      mountain: {
                        ...fog.mountain,
                        height: { ...fog.mountain.height, enabled: v },
                      },
                    },
                  })
                }
              />
            </div>
          </div>
          <EnvNumberRow
            name="基准高度（m）"
            min={FOG_MOUNTAIN_BASE_MIN}
            max={FOG_MOUNTAIN_BASE_MAX}
            step={1}
            value={fog.mountain.height.base}
            disabled={fogMountainDisabled || !fog.mountain.height.enabled}
            fieldPath="env.atmosphere.fog.mountain.height.base"
            onChange={v =>
              patchAtmosphere({
                fog: {
                  ...fog,
                  mountain: {
                    ...fog.mountain,
                    height: { ...fog.mountain.height, base: v },
                  },
                },
              })
            }
          />
          <EnvNumberRow
            name="衰减高度（m）"
            min={FOG_MOUNTAIN_FALLOFF_MIN}
            max={FOG_MOUNTAIN_FALLOFF_MAX}
            step={1}
            value={fog.mountain.height.falloff}
            disabled={fogMountainDisabled || !fog.mountain.height.enabled}
            fieldPath="env.atmosphere.fog.mountain.height.falloff"
            onChange={v =>
              patchAtmosphere({
                fog: {
                  ...fog,
                  mountain: {
                    ...fog.mountain,
                    height: { ...fog.mountain.height, falloff: v },
                  },
                },
              })
            }
          />
          <div
            className="st3-env-row"
            data-st3-field="env.atmosphere.fog.mountain.sunTint.enabled"
            tabIndex={-1}
          >
            <span className="st3-field-label">向光染色</span>
            <div className="st3-env-row-controls">
              <Switch
                size="small"
                aria-label="启用向光染色"
                checked={fog.mountain.sunTint.enabled}
                disabled={fogMountainDisabled}
                onChange={v =>
                  patchAtmosphere({
                    fog: {
                      ...fog,
                      mountain: {
                        ...fog.mountain,
                        sunTint: { ...fog.mountain.sunTint, enabled: v },
                      },
                    },
                  })
                }
              />
            </div>
          </div>
          <EnvNumberRow
            name="染色强度（0-1）"
            min={0}
            max={1}
            step={0.01}
            value={fog.mountain.sunTint.strength}
            disabled={fogMountainDisabled || !fog.mountain.sunTint.enabled}
            fieldPath="env.atmosphere.fog.mountain.sunTint.strength"
            onChange={v =>
              patchAtmosphere({
                fog: {
                  ...fog,
                  mountain: {
                    ...fog.mountain,
                    sunTint: { ...fog.mountain.sunTint, strength: v },
                  },
                },
              })
            }
          />
          <EnvNumberRow
            name="染色幂次（1-64）"
            min={FOG_MOUNTAIN_POWER_MIN}
            max={FOG_MOUNTAIN_POWER_MAX}
            step={1}
            value={fog.mountain.sunTint.power}
            disabled={fogMountainDisabled || !fog.mountain.sunTint.enabled}
            fieldPath="env.atmosphere.fog.mountain.sunTint.power"
            onChange={v =>
              patchAtmosphere({
                fog: {
                  ...fog,
                  mountain: {
                    ...fog.mountain,
                    sunTint: { ...fog.mountain.sunTint, power: v },
                  },
                },
              })
            }
          />
        </EnvCard>

        <EnvCard
          title="云"
          hint="类体积云（数量 × 高度，已在当前 WebGL 视口按配置渲染）"
          enabled={env.atmosphere.cloud.enabled}
          toggleLabel="启用云"
          onToggle={v => patchAtmosphere({ cloud: { ...env.atmosphere.cloud, enabled: v } })}
          envSection="fog"
          sectionHidden={sectionHidden('fog')}
          fieldPath="env.atmosphere.cloud.enabled"
        >
          <EnvNumberRow
            name="数量"
            min={0}
            max={200}
            step={1}
            value={env.atmosphere.cloud.count}
            disabled={!atmoEnabled || !env.atmosphere.cloud.enabled}
            fieldPath="env.atmosphere.cloud.count"
            onChange={v =>
              patchAtmosphere({ cloud: { ...env.atmosphere.cloud, count: Math.round(v) } })
            }
          />
          <EnvNumberRow
            name="高度（m）"
            min={0}
            max={1000}
            step={10}
            value={env.atmosphere.cloud.altitude}
            disabled={!atmoEnabled || !env.atmosphere.cloud.enabled}
            fieldPath="env.atmosphere.cloud.altitude"
            onChange={v => patchAtmosphere({ cloud: { ...env.atmosphere.cloud, altitude: v } })}
          />
        </EnvCard>

        <EnvCard
          title="全局风"
          hint="词表范围：强度 0-1 / 速度 0.2-2.5；正式大屏植被消费当前视口风场配置，参数随预设保存"
          enabled={env.atmosphere.wind.enabled}
          toggleLabel="启用风"
          onToggle={v => patchAtmosphere({ wind: { ...env.atmosphere.wind, enabled: v } })}
          envSection="motion"
          sectionHidden={sectionHidden('motion')}
          fieldPath="env.atmosphere.wind.enabled"
        >
          <EnvNumberRow
            name="强度 0-1"
            min={0}
            max={1}
            step={0.05}
            value={env.atmosphere.wind.strength}
            disabled={!atmoEnabled || !env.atmosphere.wind.enabled}
            fieldPath="env.atmosphere.wind.strength"
            onChange={v => patchAtmosphere({ wind: { ...env.atmosphere.wind, strength: v } })}
          />
          <EnvNumberRow
            name="速度 0.2-2.5"
            min={0.2}
            max={2.5}
            step={0.1}
            value={env.atmosphere.wind.speed}
            disabled={!atmoEnabled || !env.atmosphere.wind.enabled}
            fieldPath="env.atmosphere.wind.speed"
            onChange={v => patchAtmosphere({ wind: { ...env.atmosphere.wind, speed: v } })}
          />
        </EnvCard>

        <EnvCard
          title="环境音效"
          hint="风声 / 鸟鸣；Web Audio 需用户手势解锁"
          enabled={env.atmosphere.ambience.enabled}
          toggleLabel="启用音效"
          onToggle={v => patchAtmosphere({ ambience: { ...env.atmosphere.ambience, enabled: v } })}
          envSection="motion"
          sectionHidden={sectionHidden('motion')}
          fieldPath="env.atmosphere.ambience.enabled"
          extra={
            <div
              className="st3-env-biome"
              data-st3-field="env.atmosphere.ambience.biome"
              tabIndex={-1}
            >
              <span className="st3-field-label">生境（词表）</span>
              {biomes.length === 0 ? (
                <p className="st3-hint st3-env-biome-empty" data-testid="st3-env-biome-empty">
                  生境词表为空（物种词表尚未加载或加载失败）——此处不冒充可选集合。
                </p>
              ) : (
                <select
                  className="st3-env-select"
                  aria-label="生境（词表）"
                  disabled={!atmoEnabled || !env.atmosphere.ambience.enabled}
                  value={env.atmosphere.ambience.biome}
                  onChange={e =>
                    patchAtmosphere({
                      ambience: { ...env.atmosphere.ambience, biome: e.target.value },
                    })
                  }
                >
                  {/* 生境集合由物种词表派生；当前值不在词表中时原样保留（不静默改写） */}
                  {!biomes.includes(env.atmosphere.ambience.biome) &&
                  env.atmosphere.ambience.biome ? (
                    <option value={env.atmosphere.ambience.biome}>
                      {env.atmosphere.ambience.biome}（不在当前词表）
                    </option>
                  ) : null}
                  {biomes.map(b => (
                    <option key={b} value={b}>
                      {biomeLabel(b)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          }
        >
          <EnvNumberRow
            name="音量 0-1"
            min={0}
            max={1}
            step={0.05}
            value={env.atmosphere.ambience.volume}
            disabled={!atmoEnabled || !env.atmosphere.ambience.enabled}
            fieldPath="env.atmosphere.ambience.volume"
            onChange={v => patchAtmosphere({ ambience: { ...env.atmosphere.ambience, volume: v } })}
          />
        </EnvCard>

        <EnvCard
          title="渲染效果"
          hint="逐项控制（AO / MSAA / SPOM 三个独立开关；当前 WebGL2 未实际交付的能力保持数据与保存）"
          enabled
          wide
          noToggle
          envSection="effects"
          sectionHidden={sectionHidden('effects')}
        >
          <div className="st3-env-inline">
            {(
              [
                ['ao', 'AO（环境光遮蔽）'],
                ['msaa', 'MSAA（多重采样抗锯齿）'],
                ['spom', 'SPOM（视差遮蔽地形）'],
              ] as const
            ).map(([key, label]) => (
              <label
                key={key}
                className="st3-env-effect"
                data-st3-field={`env.atmosphere.effects.${key}.enabled`}
                tabIndex={-1}
              >
                <span className="st3-env-effect-label">{label}</span>
                <Switch
                  size="small"
                  checked={env.atmosphere.effects[key].enabled}
                  disabled={!atmoEnabled}
                  aria-label={`启用 ${label}`}
                  onChange={v =>
                    patchAtmosphere({
                      effects: {
                        ...env.atmosphere.effects,
                        [key]: { enabled: v },
                      },
                    })
                  }
                />
              </label>
            ))}
          </div>
        </EnvCard>
      </div>
    </div>
  )
})

export default EnvPanel
