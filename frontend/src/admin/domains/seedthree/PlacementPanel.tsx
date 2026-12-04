/**
 * SeedThree 植被页 · 放置与显示范围面板（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.1 #12 / §9 SLOT-08，
 * 产出卡 t3；设计稿 `.st-group-panel[data-group-panel="placement"]` + `.st-lod-block`）。
 *
 * 名 : 语义（逐字对齐 SLOT-08）：
 * - `placement` / `rings` / `farCard` / `showHorizontalCard`：草稿中的放置、流送环、远卡与水平树卡（受控）；
 * - `enabled: boolean`：树开关；**关闭时 LOD 区块整体禁用**（分层方式 + 近/中/远景 + 远卡画质 + 水平树卡），
 *   放置参数仍可编辑（VAL-01 展示侧：校验与禁用只针对显示范围）；
 * - 四个回调：`onPlacementChange` / `onRingsChange` / `onFarCardChange` / `onShowHorizontalCardChange`。
 *
 * 既有能力逐条保留（CAP-40..CAP-51）：密度规划说明、最大放置半径、最小/最大距离（`maxDist` 跟随
 * `minDist`）、覆盖范围跟随绑定 mesh 包围盒、贴地偏移、`SeedThreeLodControls`（校验与「不限」语义在
 * 该组件内，本组件只接线）、远环树卡画质三档与逐档说明、「显示远环水平树卡」及「仅兼容档生效」提示。
 *
 * 样式口径（t9 收口）：静态视觉（网格/间距/字号/边框/禁用配色/说明文案样式）由
 * `seedthreeWorkspace.css` 的 `.st3-placement-panel` / `.st3-control*` / `.st3-lod-block` /
 * `.st3-farcard-*` / `.st3-switch-row` 承载；组件内无 `style={{}}`。
 *
 * ⭐ 2026-10-12 工作台改版 I-03（方案 §2.1 `.placement-tabs` / §4.2 受控接口）：
 * - 内容划四个有语义标识的 section：`data-section="coverage|distance|far|outer"`
 *   （覆盖与疏密 / 距离与精度 / 远景树卡 / 更远林冠，`SEEDTHREE_PLACEMENT_TOPIC_META`），
 *   **显式 data-section + 受控 hidden**，不通过 CSS 第几个子节点或类名猜测分组；
 * - `activeTopic` / `onTopicChange`：受控任务（生产固定受控，默认 `coverage` 由容器持有）。
 *   **未传时兼容完整旧面板**（四 section 全部可见、不渲染任务导航，既有消费零改动）；
 * - 原输入、条件、patch、校验、实时状态（BroadcastChannel 运行状态行随所属 section）、
 *   外环环境快捷编辑完整保留；
 * - `ref`（`SeedthreePanelFocusHandle`）：`focusField(fieldPath)` 命令式定位——锚点 =
 *   行容器 `data-st3-field="<fieldPath>"`（与 `seedthreeWorkbenchModel` 差异 path 同口径）。
 *   `SeedThreeLodControls` 不在 I-03 写面（无法落锚点），其字段（`trees.farCard.lodMetric` /
 *   `trees.rings.*`）经 `data-st3-field-host` 宿主 + 既有 aria-label 选择器降级定位
 *   （标签由 SeedThreeLodControls 既有测试钉住）；条件禁用字段聚焦宿主区块（不定位假行）。
 */
import { forwardRef, useImperativeHandle, useEffect, useRef, useState } from 'react'
import { Button, InputNumber, Segmented, Select, Slider, Switch } from 'antd'
import {
  subscribeSeedthreeOuterRingStatus,
  type SeedthreeOuterRingStatus,
} from '@shared/ws/seedthree-outer-ring-status'
import {
  subscribeSeedthreeFarCardStatus,
  seedthreeFarCardRowKey,
  type SeedthreeFarCardStatus,
} from '@shared/ws/seedthree-far-card-status'
import type {
  SeedthreeFarCardConfig,
  SeedthreeFarCardFadeConfig,
  SeedthreeLightingZone,
  SeedthreeShadowLightingConfig,
  SeedthreeTerrainSunOcclusionConfig,
  SeedthreeOuterRingConfig,
  SeedthreePlacementConfig,
  SeedthreeRingsConfig,
} from '@shared/types/seedthree-config'
import {
  DEFAULT_SEEDTHREE_FAR_CARD_COLOR_ADJUST,
  DEFAULT_SEEDTHREE_FAR_CARD_FADE,
  DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING,
} from '@shared/types/seedthree-config'
import type {
  SceneEnvironmentConfig,
  SceneEnvironmentLightingZoneConfig,
} from '@shared/types/scene-environment'
import { DEFAULT_SCENE_ENVIRONMENT_CONFIG } from '@shared/types/scene-environment'
import {
  SEEDTHREE_PLACEMENT_TOPIC_META,
  type SeedthreePlacementTopic,
} from './seedthreeWorkbenchModel'
import { SeedThreeLodControls } from './SeedThreeLodControls'
import { DraftNumberInput, draftNumberLabel } from './DraftNumberInput'
import { findVisibleSeedthreeAnchor, focusSeedthreeAnchor } from './seedthreePanelFocus'

/**
 * 命令式定位句柄（与 TreeConfigPanel / EnvPanel 同构；文件内各自声明，I-03 不新增共享文件）。
 */
export interface SeedthreePanelFocusHandle {
  /**
   * 按 fieldPath（稳定叶路径，与 `seedthreeWorkbenchModel` 差异 path 同口径）定位字段：
   * 滚入可视区（scrollIntoView）并优先聚焦行内可用控件；控件被条件禁用时聚焦所在行容器
   * （不聚焦假行；不可用原因由参数搜索层就地展示）。
   * @returns `'focused'` 已定位；`'not-found'` 当前可见面板内无该锚点——调用方应先经
   *   `activeTopic` 切任务再调用（分组依据 = I-01 索引 `placementTopic`）。
   */
  focusField(path: string): 'focused' | 'not-found'
}

/**
 * ⭐ `SeedThreeLodControls` 字段的降级定位选择器（该组件不在 I-03 写面，无 data-st3-field
 * 锚点）：键 = fieldPath，值 = 宿主区块内 `querySelector` 选择器（aria-label 来自该组件
 * 既有合同，由 SeedThreeLodControls.test 钉住）。聚焦时先在**可见**宿主内精确命中控件；
 * 控件禁用（如 screen 模式的近/中景）时聚焦宿主区块本身，不聚焦假行。
 */
const LOD_CONTROL_SELECTORS: Record<string, string> = {
  'trees.farCard.lodMetric': 'input[role="combobox"]',
  'trees.rings.nearRadius': 'input[aria-label="近景高精度距离（m）"]',
  'trees.rings.middleRadius': 'input[aria-label="中景显示距离（m）"]',
  'trees.rings.farRadius': 'input[aria-label="远景水平覆盖范围（m）"]',
}

export interface PlacementPanelProps {
  placement: SeedthreePlacementConfig
  rings: SeedthreeRingsConfig
  farCard: SeedthreeFarCardConfig
  /** ★ M3：更远环树卡配置（默认关闭；旧卡值原样保留） */
  outerRing: SeedthreeOuterRingConfig
  showHorizontalCard: boolean
  /** 树开关；false = LOD 区块整体禁用（放置参数仍可编辑） */
  enabled: boolean
  onPlacementChange: (patch: Partial<SeedthreePlacementConfig>) => void
  onRingsChange: (patch: Partial<SeedthreeRingsConfig>) => void
  onFarCardChange: (patch: Partial<SeedthreeFarCardConfig>) => void
  /** ★ M3：更远环 patch（顶层字段 / appearance / farFade 分层合并） */
  onOuterRingChange: (
    patch:
      | Partial<SeedthreeOuterRingConfig>
      | { appearance: Partial<SeedthreeOuterRingConfig['appearance']> }
      | { farFade: Partial<SeedthreeOuterRingConfig['farFade']> },
  ) => void
  onShowHorizontalCardChange: (v: boolean) => void
  /** 快捷编辑当前**环境预设**草稿，与「环境预设」屏共享保存入口（同一份草稿，不复制参数面）。 */
  referenceEnvironment?: {
    value: SceneEnvironmentConfig
    failed: boolean
    saving: boolean
    dirty: boolean
    onPatch: (patch: Partial<SceneEnvironmentConfig>) => void
    onSave: () => void
    onOpen: () => void
  }
  grassEnabled?: boolean
  onGrassEnabledChange?: (v: boolean) => void
  /** ⭐ 受控任务（coverage|distance|far|outer）；未传 = 兼容完整旧面板（全部可见、无任务导航） */
  activeTopic?: SeedthreePlacementTopic
  /** ⭐ 任务切换上抛（与 activeTopic 成对使用；默认 coverage 由容器持有并回传） */
  onTopicChange?: (topic: SeedthreePlacementTopic) => void
}

/** 更远环画质档（standard/fine 为新层自有枚举，不进旧卡三档） */
const OUTER_RING_QUALITY_OPTIONS: Array<{
  value: SeedthreeOuterRingConfig['quality']
  label: string
}> = [
  { value: 'standard', label: '标准（示例同款：24 视图 × 256px）' },
  { value: 'fine', label: '精细（24 视图 × 384px）' },
]

/** 远环树卡画质档（保留三档枚举与默认值；均衡档采用近环同源树卡） */
const FAR_CARD_QUALITY_OPTIONS: Array<{ value: SeedthreeFarCardConfig['quality']; label: string }> =
  [
    { value: 'legacy', label: '兼容（当前含光贴图，行为不变）' },
    { value: 'low', label: '节能（三方向捕获 + 烘焙遮蔽）' },
    { value: 'balanced', label: '均衡（近环同源，32 视图）' },
  ]

const stepDigits = (step?: number) => {
  const s = (step ?? 1).toString()
  return s.includes('.') ? s.split('.')[1].length : 0
}

/** 数值行（名称 + 实时值 + 滑条 + 数值框；min/max 缺省时退化为纯数值框） */
function NumberRow({
  name,
  min,
  max,
  step,
  value,
  disabled,
  fieldPath,
  validateOnSave,
  onChange,
}: {
  name: string
  min?: number
  max?: number
  step?: number
  value: number
  disabled?: boolean
  /** ⭐ 稳定锚点（data-st3-field）；行容器 tabIndex=-1 供 focusField 聚焦 */
  fieldPath?: string
  validateOnSave?: boolean
  onChange: (v: number) => void
}) {
  const digits = stepDigits(step)
  const safe = Number.isFinite(Number(value)) ? Number(value) : 0
  const hasRange = typeof min === 'number' && typeof max === 'number'
  return (
    <div
      className="st3-control"
      data-control={name}
      data-st3-field={fieldPath}
      tabIndex={fieldPath ? -1 : undefined}
    >
      <div className="st3-control-head">
        <span className="st3-control-name">{name}</span>
        <output className="st3-control-value">
          {validateOnSave ? draftNumberLabel(value) : safe.toFixed(Math.max(0, Math.min(20, Math.trunc(digits))))}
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
        {validateOnSave ? (
          <DraftNumberInput label={name} className="st3-control-input" min={min} max={max}
            step={step} value={value} disabled={disabled} onChange={onChange} />
        ) : (
          <InputNumber size="small" className="st3-control-input" min={min} max={max}
            step={step} precision={digits} value={safe} aria-label={name} disabled={disabled}
            onChange={v => onChange(v ?? safe)} />
        )}
      </div>
    </div>
  )
}

export const PlacementPanel = forwardRef<SeedthreePanelFocusHandle, PlacementPanelProps>(
  function PlacementPanel(
    {
      placement,
      rings,
      farCard,
      outerRing,
      showHorizontalCard,
      enabled,
      onPlacementChange,
      onRingsChange,
      onFarCardChange,
      onOuterRingChange,
      onShowHorizontalCardChange,
      referenceEnvironment,
      grassEnabled,
      onGrassEnabledChange,
      activeTopic,
      onTopicChange,
    },
    ref,
  ) {
    const minDist = Number(placement?.minDist ?? 0)
    // ⭐ 受控任务：activeTopic 未传 = 兼容完整旧面板（全部可见、无任务导航）
    const isTopicControlled = activeTopic !== undefined
    const rootRef = useRef<HTMLDivElement>(null)
    // ⭐ 命令式定位（JSDoc 见 SeedthreePanelFocusHandle）：先查 data-st3-field 锚点；
    //    SeedThreeLodControls 字段降级为「可见宿主内既有 aria-label 选择器」定位。
    useImperativeHandle(ref, () => ({
      focusField(path: string) {
        const root = rootRef.current
        if (!root) return 'not-found'
        const anchor = findVisibleSeedthreeAnchor(root, path)
        if (anchor) {
          focusSeedthreeAnchor(anchor)
          return 'focused'
        }
        const controlSelector = LOD_CONTROL_SELECTORS[path]
        if (!controlSelector) return 'not-found'
        const host = Array.from<HTMLElement>(root.querySelectorAll('[data-st3-field-host]')).find(
          el => el.closest('[hidden]') === null && el.querySelector(controlSelector) !== null,
        )
        if (!host) return 'not-found'
        const control = host.querySelector<HTMLElement>(controlSelector)
        if (control && !control.hasAttribute('disabled')) {
          control.focus()
        } else {
          host.focus()
        }
        if (typeof host.scrollIntoView === 'function') {
          host.scrollIntoView({ block: 'center' })
        }
        return 'focused'
      },
    }))
    const quality = farCard?.quality ?? 'legacy'
    // ★ 旧远环光照三旋钮（2026-09-30 配置化）；草稿未含 lighting 时回退共享默认
    const lighting = farCard?.lighting ?? DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING
    const colorAdjust = farCard?.colorAdjust ?? DEFAULT_SEEDTHREE_FAR_CARD_COLOR_ADJUST
    const lodDisabled = !enabled
    const [referenceShadowZone, setReferenceShadowZone] =
      useState<SeedthreeLightingZone>('overview')
    // 当前档基值（新合同：zones[zone] 即完整档配方；旧 byContainerId 差值已迁容器绑定 override）
    const zoneLightingOf = (
      value: SceneEnvironmentConfig,
      zone: SeedthreeLightingZone,
    ): SceneEnvironmentLightingZoneConfig =>
      value.lighting.zones?.[zone] ?? DEFAULT_SCENE_ENVIRONMENT_CONFIG.lighting.zones[zone]
    const referenceZoneLighting = referenceEnvironment
      ? zoneLightingOf(referenceEnvironment.value, referenceShadowZone)
      : null
    const referenceShadow = referenceZoneLighting ? referenceZoneLighting.shadow : null
    // 山影独立节（与 shadow 平级）：参考树卡「远卡山体遮挡」开关读写走本节，不进 shadow 载荷
    const referenceTerrainSunOcclusion = referenceZoneLighting
      ? referenceZoneLighting.terrainSunOcclusion
      : null
    const referenceDirectional = referenceZoneLighting ? referenceZoneLighting.directional : null
    /** 当前档 zone 子树不可变更新（patch 部分覆盖；整棵 lighting 上抛） */
    const patchReferenceZone = (part: Partial<SceneEnvironmentLightingZoneConfig>) => {
      if (!referenceEnvironment) return
      const lighting = referenceEnvironment.value.lighting
      const zoneBase = zoneLightingOf(referenceEnvironment.value, referenceShadowZone)
      referenceEnvironment.onPatch({
        lighting: {
          zones: {
            ...lighting.zones,
            [referenceShadowZone]: { ...zoneBase, ...part },
          },
        },
      })
    }
    const patchReferenceShadow = (patch: Partial<SeedthreeShadowLightingConfig>) => {
      if (!referenceShadow) return
      patchReferenceZone({ shadow: { ...referenceShadow, ...patch } })
    }
    const patchReferenceTerrainSunOcclusion = (
      patch: Partial<SeedthreeTerrainSunOcclusionConfig>,
    ) => {
      if (!referenceTerrainSunOcclusion) return
      patchReferenceZone({
        terrainSunOcclusion: { ...referenceTerrainSunOcclusion, ...patch },
      })
    }
    // ★ M3：实际交接 B = min(意向起点, 旧 farRadius>0 ? 旧 farRadius : ∞)——与运行时
    // resolveSeedthreeOuterRingBoundary 同式；旧终点更近时提前交接（不留空带）
    const farRadius = Number(rings?.farRadius ?? 0)
    const effectiveBoundary = Math.min(
      outerRing?.startRadius ?? 0,
      farRadius > 0 ? farRadius : Infinity,
    )
    // ★ P1-4：外环运行状态经正式通道（BroadcastChannel）订阅——大屏运行时发布，
    // 此处按 Mesh×物种保留最新一条并聚合展示（通道不可用/无广播 = 状态未知）
    const [runtime, setRuntime] = useState<SeedthreeOuterRingStatus[]>([])
    useEffect(() => {
      const latest = new Map<string, SeedthreeOuterRingStatus>()
      const unsub = subscribeSeedthreeOuterRingStatus(st => {
        latest.set(`${st.mesh}\u0000${st.species}`, st)
        const next = [...latest.values()].sort((x, y) => x.mesh.localeCompare(y.mesh))
        setRuntime(next)
      })
      return unsub
    }, [])
    const STATE_TEXT: Record<SeedthreeOuterRingStatus['state'], string> = {
      off: '关闭',
      pending: '准备中',
      ready: '已生效',
      fallback: '回退（旧档代位）',
      failed: '失败',
    }
    // ★ D（2026-09-29 现有远环受光修复）：旧远环运行状态独立订阅/独立展示
    //（不与新更远环混记）——面板刷新/晚打开经快照回放同样可解释当前档位。
    // ★ FC-01（§11.2）：行键改结构化元组（runtime/viewport/container/mesh/species），
    // v1 旧消息落独立兼容行并标注视口未知。
    const [farRuntime, setFarRuntime] = useState<SeedthreeFarCardStatus[]>([])
    useEffect(() => {
      const latest = new Map<string, SeedthreeFarCardStatus>()
      const unsub = subscribeSeedthreeFarCardStatus(st => {
        latest.set(seedthreeFarCardRowKey(st), st)
        const next = [...latest.values()].sort(
          (x, y) =>
            x.mesh.localeCompare(y.mesh) ||
            (x.viewportId ?? '').localeCompare(y.viewportId ?? '') ||
            (x.species ?? '').localeCompare(y.species ?? ''),
        )
        setFarRuntime(next)
      })
      return unsub
    }, [])
    const FAR_STATE_TEXT: Record<SeedthreeFarCardStatus['state'], string> = {
      off: '关闭',
      pending: '构建中',
      ready: '已生效',
      fallback: '已回退',
      failed: '失败',
    }
    // ★ 均衡远环树卡距离淡出（2026-10-09 方案 §2.3，trees.farCard.farFade）：
    // 草稿缺组回退共享默认（保存链归一化补全，草稿编辑不吞错）；可编辑 = 树开启且请求
    // 均衡（树关闭或兼容/节能整组禁用、参数保留）；「实际回退」复用远环运行状态订阅
    // （requested=balanced 且 state=fallback）——运行消费以 material.userData.nearSource
    // === true 为准，此处只做提示，不用请求值假装实际生效。
    const farFade = farCard?.farFade ?? DEFAULT_SEEDTHREE_FAR_CARD_FADE
    const fadeEditable = enabled && quality === 'balanced'
    const fadeFallbackNotified = farRuntime.some(
      st => st.requested === 'balanced' && st.state === 'fallback',
    )

    return (
      <div
        ref={rootRef}
        className="st3-placement-panel"
        data-lod-disabled={lodDisabled ? 'true' : 'false'}
        data-topic={activeTopic}
      >
        {/* ⭐ 放置任务导航（§2.1 `.placement-tabs`；受控时渲染，兼容模式不渲染保持旧面板）。
          类名复用既有 `.st3-config-groups`/`.st3-group-tab`（视觉语言一致，无新增类名）；
          任务语义由 data-topic 承载，供协调者样式提案/后续改名挂钩。 */}
        {isTopicControlled ? (
          <div
            className="st3-config-groups"
            role="group"
            aria-label="放置任务"
            data-st3-nav="placement-topics"
          >
            {SEEDTHREE_PLACEMENT_TOPIC_META.map(m => {
              const active = m.key === activeTopic
              return (
                <button
                  key={m.key}
                  type="button"
                  aria-pressed={active}
                  aria-controls={`st3-placement-section-${m.key}`}
                  className={`st3-group-tab${active ? ' is-active' : ''}`}
                  data-topic={m.key}
                  onClick={() => onTopicChange?.(m.key)}
                >
                  <span className="st3-group-tab-label">{m.label}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        {/* ⭐ 任务一：覆盖与疏密（显式 data-section + 受控 hidden；面板常驻 DOM） */}
        <section
          data-section="coverage"
          id="st3-placement-section-coverage"
          aria-label="覆盖与疏密"
          hidden={isTopicControlled && activeTopic !== 'coverage'}
        >
          {/* 密度规划说明（既有口径：棵树数不再是输入项）；上限 2026-09-29 由 20000 提至 200000 */}
          <p className="st3-hint st3-placement-note">
            树数量由「最小距离 ~ 最大距离」密度区间按泊松盘自动规划（防爆上限 200000，
            超密参数自动改为均匀稀疏覆盖全区域，不会卡死或聚角）
          </p>

          <div className="st3-control-grid">
            <NumberRow
              name="最大放置半径（m）"
              min={0}
              max={10000}
              step={100}
              value={placement?.radius ?? 0}
              fieldPath="trees.placement.radius"
              onChange={v => onPlacementChange({ radius: Math.max(0, v) })}
            />
            <NumberRow
              name="最小距离（m）"
              min={0.5}
              max={500}
              step={0.5}
              value={minDist}
              fieldPath="trees.placement.minDist"
              onChange={v => onPlacementChange({ minDist: Math.max(0.5, v) })}
            />
            <NumberRow
              name="最大距离（m）"
              min={1}
              max={1000}
              step={1}
              value={placement?.maxDist ?? 1}
              fieldPath="trees.placement.maxDist"
              onChange={v => onPlacementChange({ maxDist: Math.max(minDist + 0.5, v) })}
            />
            <label
              className="st3-switch-row"
              data-st3-field="trees.placement.useMeshBounds"
              tabIndex={-1}
            >
              <span className="st3-field-label">覆盖范围跟随绑定 mesh 包围盒</span>
              <Switch
                checked={!!placement?.useMeshBounds}
                aria-label="覆盖范围跟随绑定 mesh 包围盒"
                onChange={v => onPlacementChange({ useMeshBounds: v })}
              />
            </label>
            <NumberRow
              name="贴地偏移（m）"
              min={-5}
              max={5}
              step={0.1}
              value={placement?.heightOffset ?? 0}
              fieldPath="trees.placement.heightOffset"
              onChange={v => onPlacementChange({ heightOffset: v })}
            />
          </div>
        </section>

        {/* ⭐ 任务二：距离与精度（SeedThreeLodControls 原样接线；宿主 div 供 focusField 降级定位） */}
        <section
          data-section="distance"
          id="st3-placement-section-distance"
          aria-label="距离与精度"
          hidden={isTopicControlled && activeTopic !== 'distance'}
        >
          <div className="st3-control-grid">
            <div data-st3-field-host="trees.lodControls" tabIndex={-1}>
              {/* 树木显示精度与范围（既有组件；校验规则与「不限」语义在其内部，导出语义不变） */}
              <SeedThreeLodControls
                lodMetric={farCard?.lodMetric ?? 'distance'}
                rings={rings}
                onMetricChange={m => onFarCardChange({ lodMetric: m })}
                onRingsChange={onRingsChange}
                disabled={lodDisabled}
              />
            </div>
          </div>
        </section>

        {/* ⭐ 任务三：远景树卡（画质/淡出/旧光照/增强调色/水平树卡/旧远环运行状态） */}
        <section
          data-section="far"
          id="st3-placement-section-far"
          aria-label="远景树卡"
          hidden={isTopicControlled && activeTopic !== 'far'}
        >
          <div className="st3-control-grid">
            {/* 远环树卡画质（方案 §7.1：只暴露档位，不暴露 alpha/法线权重等调试参数） */}
            <div className="st3-lod-block is-farcard">
              <label
                className="st3-farcard-field"
                data-st3-field="trees.farCard.quality"
                tabIndex={-1}
              >
                <span className="st3-field-label">远环树卡画质</span>
                <Select
                  size="small"
                  className="st3-farcard-select"
                  value={quality}
                  aria-label="远环树卡画质"
                  disabled={lodDisabled}
                  onChange={v => onFarCardChange({ quality: v })}
                  options={FAR_CARD_QUALITY_OPTIONS}
                />
              </label>
              <div className="st3-hint st3-farcard-note">
                {quality === 'legacy' && <>兼容档：保持现有 512² 含光贴图与三交叉卡。</>}
                {quality === 'low' && (
                  <>
                    节能档：三个方向各自捕获（256²）、中性底色（不含方向光）+
                    离线烘焙遮蔽；不生成旧的贴地正面图水平片。适合远环中远距
                    水平/浅俯视角；高俯视与近距离环绕请选均衡档。
                  </>
                )}
                {quality === 'balanced' && (
                  <>
                    均衡档：参考近环真树的形态、底色与冠体法线，提供 32 个观察方向。
                    随场景灯光变化，环绕和俯视时自动选择树冠视图。资源不足时会回退画质。
                  </>
                )}
              </div>
              {/* ★ 均衡远环树卡距离淡出（2026-10-09 方案 §2.3，trees.farCard.farFade）：
              与 trees.outerRing.farFade 分别控制各自表示，互不接管；控件 aria-label
              加「远环」前缀与外环既有「淡出起点/终点（m）」「碎化颗粒密度」唯一区分。
              只暴露开关、两个数值框（步长 10m）与颗粒密度滑条/数值框（步长 1，8～500）；
              不暴露噪声种子、shader 参数或曲线类型。距离按每树树根到相机的三维世界
              距离（米制），与 farRadius 的 XZ 覆盖半径不同轴，不互相改名或自动改写。 */}
              <div
                className="st3-lod-block is-farcard-fade"
                data-farcard-fade="true"
                data-surface="group"
                data-farcard-fade-editable={fadeEditable ? 'true' : 'false'}
              >
                <label
                  className="st3-switch-row"
                  data-st3-field="trees.farCard.farFade.enabled"
                  tabIndex={-1}
                >
                  <span className="st3-field-label">启用距离淡出</span>
                  <Switch
                    checked={!!farFade.enabled}
                    aria-label="启用距离淡出"
                    disabled={!fadeEditable}
                    onChange={v =>
                      onFarCardChange({
                        // 完整新 farFade 对象（关开关保留区间与颗粒，§2.2 第 5 条）
                        farFade: { ...farFade, enabled: v, distance: { ...farFade.distance } },
                      })
                    }
                  />
                </label>
                {/* ★ 2026-10-12 多模式方案 §2.4：距离口径（perTree=现状逐树；unified=整层
                统一，层距离=池树根距离中位数）+ 自适应窗口（按 farRadius 推导 0.75×/1.15×，
                推导值不落 JSON）。草稿可能为旧形状（无 mode/autoDistance）——防御缺字段。 */}
                <div
                  className="st3-switch-row"
                  data-farcard-fade-mode="true"
                  data-st3-field="trees.farCard.farFade.mode"
                  tabIndex={-1}
                >
                  <span className="st3-field-label">淡出距离口径</span>
                  <Segmented
                    aria-label="淡出距离口径"
                    value={farFade.mode ?? 'perTree'}
                    disabled={!fadeEditable}
                    options={[
                      { label: '逐树距离', value: 'perTree' },
                      { label: '整层统一', value: 'unified' },
                    ]}
                    onChange={v =>
                      onFarCardChange({
                        farFade: {
                          ...farFade,
                          mode: (v === 'unified'
                            ? 'unified'
                            : 'perTree') as SeedthreeFarCardFadeConfig['mode'],
                          distance: { ...farFade.distance },
                        },
                      })
                    }
                  />
                </div>
                <label
                  className="st3-switch-row"
                  data-st3-field="trees.farCard.farFade.autoDistance"
                  tabIndex={-1}
                >
                  <span className="st3-field-label">按覆盖范围自动推导区间</span>
                  <Switch
                    checked={farFade.autoDistance === true}
                    aria-label="按覆盖范围自动推导区间"
                    disabled={!fadeEditable || !(farRadius > 0)}
                    onChange={v =>
                      onFarCardChange({
                        farFade: { ...farFade, autoDistance: v, distance: { ...farFade.distance } },
                      })
                    }
                  />
                </label>
                {!(farRadius > 0) && (
                  <p className="st3-hint st3-farcard-note">
                    当前远环覆盖为无限范围，无法自动推导区间；可手动填写起点与终点。
                  </p>
                )}
                {(farFade.mode ?? 'perTree') === 'unified' && (
                  <p className="st3-hint st3-farcard-note">
                    整层统一：按远卡树根距离中位数同步碎化，远近树一起退场。
                  </p>
                )}
                {/* 树关闭或请求兼容/节能：整组禁用 +「仅均衡档生效，参数保留」（切档不清空；
                数值控件仍渲染只是禁用——参数保留可视化） */}
                {!fadeEditable && (
                  <p className="st3-hint st3-farcard-note">
                    仅均衡档生效，参数保留；树开关与画质切档均不清空已填参数。
                  </p>
                )}
                {/* 淡出关闭（可编辑态）：数值折叠、保留草稿 */}
                {fadeEditable && !farFade.enabled && (
                  <p className="st3-hint st3-farcard-note">
                    距离淡出已关闭：关闭时保留参数，重新开启后按原起点、终点与颗粒生效。
                  </p>
                )}
                {!!farFade.enabled && (
                  <>
                    <div className="st3-control-grid">
                      <NumberRow
                        name="远环淡出起点（m）"
                        validateOnSave
                        min={0}
                        max={100000}
                        step={10}
                        value={farFade.distance.start}
                        disabled={!fadeEditable || farFade.autoDistance === true}
                        fieldPath="trees.farCard.farFade.distance.start"
                        onChange={v =>
                          onFarCardChange({
                            farFade: {
                              ...farFade,
                              distance: { ...farFade.distance, start: v },
                            },
                          })
                        }
                      />
                      <NumberRow
                        name="远环淡出终点（m）"
                        validateOnSave
                        min={1}
                        max={100000}
                        step={10}
                        value={farFade.distance.end}
                        disabled={!fadeEditable || farFade.autoDistance === true}
                        fieldPath="trees.farCard.farFade.distance.end"
                        onChange={v =>
                          onFarCardChange({
                            farFade: {
                              ...farFade,
                              distance: { ...farFade.distance, end: v },
                            },
                          })
                        }
                      />
                      {/* ★ 2026-10-12 多模式方案 §2.3：自适应开启时手动区间不消费，显
                      示推导预览（与 renderer resolveFarCardFadeWindow 同系数 0.75/1.15） */}
                      {farFade.autoDistance === true && farRadius > 0 && (
                        <p className="st3-hint st3-farcard-note">
                          ≈ {Math.round(farRadius * 0.75)}~{Math.round(farRadius * 1.15)} m
                          （按覆盖半径 {farRadius} m 推导，改覆盖半径即自动跟随）
                        </p>
                      )}
                      <NumberRow
                        name="远环碎化颗粒密度"
                        validateOnSave
                        min={8}
                        max={500}
                        step={1}
                        value={farFade.grain}
                        disabled={!fadeEditable}
                        fieldPath="trees.farCard.farFade.grain"
                        onChange={v =>
                          onFarCardChange({
                            farFade: {
                              ...farFade,
                              grain: v,
                            },
                          })
                        }
                      />
                    </div>
                    <p className="st3-hint st3-farcard-note">
                      淡出按每棵树根到相机的三维距离计算：超过起点开始碎化，到达终点整树裁切；
                      颗粒越大碎点越细。保存后已打开的大屏按新值生效。
                    </p>
                    {/* 有限 farRadius 且终点超出覆盖：非阻塞提示（半径按 XZ、淡出按三维，
                    二者不同轴——不自动改写半径或终点） */}
                    {farRadius > 0 &&
                      Number.isFinite(farRadius) &&
                      farFade.distance.end > farRadius && (
                        <p className="st3-hint st3-farcard-note">
                          <span className="st3-warn">
                            当前远环覆盖范围可能提前截断淡出，可将终点设在覆盖范围内。
                          </span>
                        </p>
                      )}
                  </>
                )}
                {/* 更远环开启且有有效接管边界：淡出只管均衡远卡（该层 ready 前沿用旧层
                保留逻辑，ready 后按原归属切换，不新增两层交叉渐隐）。
                措辞用「接管边界」——「实际交接 N m」是外环提示的既有文案，避免撞车。 */}
                {!!outerRing?.enabled &&
                  Number.isFinite(effectiveBoundary) &&
                  effectiveBoundary > 0 && (
                    <p className="st3-hint st3-farcard-note">
                      淡出只作用于均衡远卡，更远环接管后按自己的配置显示（接管边界
                      {` ${effectiveBoundary} m`}）。
                    </p>
                  )}
                {/* 请求均衡但实际回退：仍可编辑目标参数（运行消费以 material.userData.
                nearSource === true 为准，此处只提示、不用请求值假装生效） */}
                {fadeEditable && fadeFallbackNotified && (
                  <p className="st3-hint st3-farcard-note">
                    <span className="st3-warn">
                      回退材质暂不应用距离淡出；资源恢复后按保存值自动生效。
                    </span>
                  </p>
                )}
              </div>
              {/* ★ 旧远环光照旋钮（2026-09-30 配置化，trees.farCard.lighting）：
              环境补光=整体亮度底座（linear RGB 加法）、向上偏置=冠体明暗分布、
              太阳上限=阳面峰值封顶、色调=整体乘法色调（tint，保纹理对比调色）。
              保存后已打开的大屏经材质运行时覆盖即时生效，不重挂覆盖、不重烘焙。 */}
              <div className="st3-control-grid" data-farcard-lighting="true">
                <NumberRow
                  name="环境补光 R"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={lighting.ambient[0]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.ambient.0"
                  onChange={v =>
                    onFarCardChange({
                      lighting: {
                        ...lighting,
                        ambient: [v, lighting.ambient[1], lighting.ambient[2]],
                      },
                    })
                  }
                />
                <NumberRow
                  name="环境补光 G"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={lighting.ambient[1]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.ambient.1"
                  onChange={v =>
                    onFarCardChange({
                      lighting: {
                        ...lighting,
                        ambient: [lighting.ambient[0], v, lighting.ambient[2]],
                      },
                    })
                  }
                />
                <NumberRow
                  name="环境补光 B"
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={lighting.ambient[2]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.ambient.2"
                  onChange={v =>
                    onFarCardChange({
                      lighting: {
                        ...lighting,
                        ambient: [lighting.ambient[0], lighting.ambient[1], v],
                      },
                    })
                  }
                />
                <NumberRow
                  name="体积法线向上偏置"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={lighting.upBias}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.upBias"
                  onChange={v => onFarCardChange({ lighting: { ...lighting, upBias: v } })}
                />
                <NumberRow
                  name="太阳强度压缩上限"
                  min={0}
                  max={2}
                  step={0.05}
                  value={lighting.sunCap}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.sunCap"
                  onChange={v => onFarCardChange({ lighting: { ...lighting, sunCap: v } })}
                />
                <NumberRow
                  name="色调 R"
                  min={0}
                  max={2}
                  step={0.01}
                  value={lighting.tint[0]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.tint.0"
                  onChange={v =>
                    onFarCardChange({
                      lighting: { ...lighting, tint: [v, lighting.tint[1], lighting.tint[2]] },
                    })
                  }
                />
                <NumberRow
                  name="色调 G"
                  min={0}
                  max={2}
                  step={0.01}
                  value={lighting.tint[1]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.tint.1"
                  onChange={v =>
                    onFarCardChange({
                      lighting: { ...lighting, tint: [lighting.tint[0], v, lighting.tint[2]] },
                    })
                  }
                />
                <NumberRow
                  name="色调 B"
                  min={0}
                  max={2}
                  step={0.01}
                  value={lighting.tint[2]}
                  disabled={lodDisabled || quality === 'balanced'}
                  fieldPath="trees.farCard.lighting.tint.2"
                  onChange={v =>
                    onFarCardChange({
                      lighting: { ...lighting, tint: [lighting.tint[0], lighting.tint[1], v] },
                    })
                  }
                />
              </div>
              <div className="st3-hint st3-farcard-note">
                {quality === 'balanced' ? (
                  <>均衡档跟随场景灯光与近环树的材质颜色。以下旧补光和调色值仅在回退画质时使用。</>
                ) : (
                  <>
                    兼容与节能档：环境补光调整体亮度，向上偏置调树冠明暗，太阳上限调阳面峰值，色调调整体颜色。保存后即时生效。
                  </>
                )}
              </div>
              {/* ★ 增强档调色（2026-10-02 用户要求）：仅均衡档（近环同源）消费——亮度/色调
              乘在捕获底色上（直射与环境同比例），AO 强度调冠内阴影深浅；热 uniform
              保存即生效（不重烘、不换资产）。legacy/low 不消费该组（沿用上方旧补光）。 */}
              {quality === 'balanced' && (
                <>
                  <div className="st3-control-grid" data-farcard-color-adjust="true">
                    <NumberRow
                      name="增强档亮度"
                      min={0.2}
                      max={2}
                      step={0.05}
                      value={colorAdjust.brightness}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.brightness"
                      onChange={v =>
                        onFarCardChange({ colorAdjust: { ...colorAdjust, brightness: v } })
                      }
                    />
                    <NumberRow
                      name="增强档色调 R"
                      min={0.2}
                      max={2}
                      step={0.05}
                      value={colorAdjust.tint[0]}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.tint.0"
                      onChange={v =>
                        onFarCardChange({
                          colorAdjust: {
                            ...colorAdjust,
                            tint: [v, colorAdjust.tint[1], colorAdjust.tint[2]],
                          },
                        })
                      }
                    />
                    <NumberRow
                      name="增强档色调 G"
                      min={0.2}
                      max={2}
                      step={0.05}
                      value={colorAdjust.tint[1]}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.tint.1"
                      onChange={v =>
                        onFarCardChange({
                          colorAdjust: {
                            ...colorAdjust,
                            tint: [colorAdjust.tint[0], v, colorAdjust.tint[2]],
                          },
                        })
                      }
                    />
                    <NumberRow
                      name="增强档色调 B"
                      min={0.2}
                      max={2}
                      step={0.05}
                      value={colorAdjust.tint[2]}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.tint.2"
                      onChange={v =>
                        onFarCardChange({
                          colorAdjust: {
                            ...colorAdjust,
                            tint: [colorAdjust.tint[0], colorAdjust.tint[1], v],
                          },
                        })
                      }
                    />
                    <NumberRow
                      name="增强档 AO 强度"
                      min={0}
                      max={1}
                      step={0.05}
                      value={colorAdjust.aoStrength}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.aoStrength"
                      onChange={v =>
                        onFarCardChange({ colorAdjust: { ...colorAdjust, aoStrength: v } })
                      }
                    />
                    <NumberRow
                      name="增强档透光强度"
                      min={0}
                      max={1}
                      step={0.05}
                      value={colorAdjust.transmission}
                      disabled={lodDisabled}
                      fieldPath="trees.farCard.colorAdjust.transmission"
                      onChange={v =>
                        onFarCardChange({ colorAdjust: { ...colorAdjust, transmission: v } })
                      }
                    />
                  </div>
                  <p className="st3-hint st3-farcard-note">
                    增强档调色：亮度/色调为乘法（保持明暗对比），AO 强度调小可提亮树冠内部
                    阴影，透光强度调大可增强逆光/背光时的叶面透亮；保存后已打开的大屏即时
                    生效，不重烘焙。
                  </p>
                </>
              )}
              <div
                className="st3-switch-row is-top"
                data-st3-field="trees.showHorizontalCard"
                tabIndex={-1}
              >
                <span className="st3-hint">
                  显示远环水平树卡（默认隐藏，避免白边被 Bloom 提亮）
                  {quality !== 'legacy' ? (
                    <span className="st3-warn">
                      {' '}
                      ——仅兼容档生效，节能档不参与该开关（存储值保留以便回退）
                    </span>
                  ) : null}
                </span>
                <Switch
                  checked={!!showHorizontalCard}
                  aria-label="显示远环水平树卡"
                  disabled={lodDisabled}
                  onChange={v => onShowHorizontalCardChange(v)}
                />
              </div>
              {/* ★ D：旧远环运行状态（正式通道 + 快照回放；与新更远环状态分列不混记）。
              兼容档 = 固定烘焙明暗（不随太阳变化）；节能/均衡档跟随当前太阳受光。
              ★ FC-01：v2 行带视口/容器/源合同；v1 旧消息标注视口未知。 */}
              <div className="st3-hint st3-farcard-note" data-far-runtime-count={farRuntime.length}>
                {farRuntime.length === 0 ? (
                  <>旧远环运行状态：未知（大屏未广播；打开绑定该预设的大屏后此处实时显示）</>
                ) : (
                  <>
                    旧远环运行状态：
                    {farRuntime.slice(0, 4).map(st => (
                      <span
                        key={seedthreeFarCardRowKey(st)}
                        className={
                          st.state === 'failed' || st.state === 'fallback' ? 'st3-warn' : undefined
                        }
                      >
                        {st.mesh}/{st.species}：
                        {st.identityVersion === 2
                          ? `（视口 ${st.viewportId}${st.containerId ? `·容器 ${st.containerId}` : ''}）`
                          : '（视口／源信息未知）'}
                        {FAR_STATE_TEXT[st.state]}
                        {st.state !== 'off'
                          ? `（请求 ${st.requested}，实际 ${st.effective ?? '—'}`
                          : '('}
                        {st.identityVersion === 2 && st.pipeline && st.state === 'ready'
                          ? `·${st.pipeline}`
                          : ''}
                        {st.state !== 'off' ? '）' : ')'}
                        {st.reason ? `——${st.reason}` : null}
                        {'; '}
                      </span>
                    ))}
                    {farRuntime.length > 4 ? `等 ${farRuntime.length} 条` : null}
                  </>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* ⭐ 任务四：更远林冠（外环开关/交接/画质/外观/超远淡出/运行状态 + 环境快捷编辑） */}
        <section
          data-section="outer"
          id="st3-placement-section-outer"
          aria-label="更远林冠"
          hidden={isTopicControlled && activeTopic !== 'outer'}
        >
          <div className="st3-control-grid">
            {/* ★ M3 更远环立体林冠树卡（交接文档 §三.E 最小入口）：开关/交接/画质/外观。
            旧卡画质与距离值原样保留；外环关闭时旧 farRadius 恢复原义。 */}
            <div
              className="st3-lod-block is-outerring"
              data-outer-enabled={outerRing?.enabled ? 'true' : 'false'}
            >
              <label
                className="st3-switch-row"
                data-st3-field="trees.outerRing.enabled"
                tabIndex={-1}
              >
                <span className="st3-field-label">更远环立体林冠树卡</span>
                <Switch
                  checked={!!outerRing?.enabled}
                  aria-label="启用更远环立体林冠树卡"
                  disabled={lodDisabled}
                  onChange={v => onOuterRingChange({ enabled: v })}
                />
              </label>
              {!!outerRing?.enabled && (
                <>
                  <p className="st3-hint st3-farcard-note">
                    参考团簇阔叶林：短细树干、宽厚不规则树冠，外形与参考页一致。以下密度、树冠大小、
                    自然色差与树下阴影对应参考 HTML。
                  </p>
                  <div className="st3-control-grid">
                    <NumberRow
                      name="意向交接起点（m）"
                      // 与共享归一化下界同式（middleRadius+1，保存时同式夹取）——草稿态与运行值不跳变
                      min={Math.max(1, Math.floor(Number(rings?.middleRadius ?? 0)) + 1)}
                      max={100000}
                      step={10}
                      value={outerRing?.startRadius ?? 300}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.startRadius"
                      onChange={v => onOuterRingChange({ startRadius: Math.max(1, v) })}
                    />
                    <NumberRow
                      name="新层终点（m，0=不限）"
                      min={0}
                      max={100000}
                      step={10}
                      value={outerRing?.endRadius ?? 0}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.endRadius"
                      onChange={v => onOuterRingChange({ endRadius: Math.max(0, v) })}
                    />
                  </div>
                  <div className="st3-hint st3-farcard-note">
                    实际交接 {Number.isFinite(effectiveBoundary) ? `${effectiveBoundary} m` : '—'}
                    {farRadius > 0 && farRadius < (outerRing?.startRadius ?? 0) ? (
                      <span className="st3-warn">
                        （旧远环终点 {farRadius} m 更近，已提前交接，原值保留）
                      </span>
                    ) : null}
                    ；起点以内地形走旧近/中/远链，起点至终点只由新卡绘制，同一树位不叠画。
                  </div>
                  <label
                    className="st3-farcard-field"
                    data-st3-field="trees.outerRing.quality"
                    tabIndex={-1}
                  >
                    <span className="st3-field-label">更远环画质</span>
                    <Select
                      size="small"
                      className="st3-farcard-select"
                      value={outerRing?.quality ?? 'standard'}
                      aria-label="更远环画质"
                      disabled={lodDisabled}
                      onChange={v => onOuterRingChange({ quality: v })}
                      options={OUTER_RING_QUALITY_OPTIONS}
                    />
                  </label>
                  <div className="st3-control-grid">
                    <NumberRow
                      name="自然色差"
                      min={0}
                      max={60}
                      step={1}
                      value={(outerRing?.appearance?.variation ?? 0.38) * 100}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.variation"
                      onChange={v => onOuterRingChange({ appearance: { variation: v / 100 } })}
                    />
                    <NumberRow
                      name="树卡密度（%）"
                      min={10}
                      max={100}
                      step={1}
                      value={(outerRing?.appearance?.density ?? 1) * 100}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.density"
                      onChange={v => onOuterRingChange({ appearance: { density: v / 100 } })}
                    />
                    <NumberRow
                      name="树冠大小"
                      min={50}
                      max={120}
                      step={1}
                      value={(outerRing?.appearance?.crownScale ?? 1) * 80}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.crownScale"
                      onChange={v => onOuterRingChange({ appearance: { crownScale: v / 80 } })}
                    />
                  </div>
                  <div className="st3-hint st3-farcard-note">
                    自然色差以百分比显示；树冠大小 80 为参考大小。密度只筛选最远环的既有树位。
                  </div>
                  <label
                    className="st3-switch-row"
                    data-st3-field="trees.outerRing.appearance.shadows"
                    tabIndex={-1}
                  >
                    <span className="st3-field-label">树下阴影与地形遮蔽</span>
                    <Switch
                      checked={outerRing?.appearance?.shadows ?? true}
                      aria-label="树下阴影与地形遮蔽"
                      disabled={lodDisabled}
                      onChange={v => onOuterRingChange({ appearance: { shadows: v } })}
                    />
                  </label>
                  {onGrassEnabledChange ? (
                    <label className="st3-switch-row">
                      <span className="st3-field-label">显示立体草叶</span>
                      <Switch
                        checked={!!grassEnabled}
                        aria-label="显示立体草叶"
                        onChange={v => onGrassEnabledChange(v)}
                      />
                    </label>
                  ) : null}
                  {referenceEnvironment ? (
                    <div className="st3-lod-block" data-testid="st3-reference-environment">
                      <p className="st3-hint st3-farcard-note">
                        太阳与雾随当前环境预设保存，影响引用该预设的全部容器；在此修改后需单独保存。
                        {referenceEnvironment.failed ? ' 环境读取失败，请到环境预设页重试。' : ''}
                      </p>
                      <label className="st3-switch-row">
                        <span className="st3-field-label">启用统一环境</span>
                        <Switch
                          checked={referenceEnvironment.value.enabled}
                          aria-label="参考树卡启用统一环境"
                          disabled={referenceEnvironment.failed}
                          onChange={v => referenceEnvironment.onPatch({ enabled: v })}
                        />
                      </label>
                      <label className="st3-switch-row">
                        <span className="st3-field-label">启用统一太阳</span>
                        <Switch
                          checked={referenceDirectional?.enabled ?? false}
                          aria-label="参考树卡启用统一太阳"
                          disabled={
                            referenceEnvironment.failed ||
                            !referenceEnvironment.value.enabled ||
                            !referenceDirectional
                          }
                          onChange={v =>
                            referenceDirectional &&
                            patchReferenceZone({
                              directional: { ...referenceDirectional, enabled: v },
                            })
                          }
                        />
                      </label>
                      <div className="st3-control-grid">
                        <NumberRow
                          name="太阳方位（°）"
                          min={0}
                          max={360}
                          step={1}
                          value={
                            referenceDirectional?.direction.mode === 'angles'
                              ? referenceDirectional.direction.azimuth
                              : 0
                          }
                          disabled={
                            referenceEnvironment.failed ||
                            !referenceEnvironment.value.enabled ||
                            !referenceDirectional?.enabled ||
                            referenceDirectional.direction.mode !== 'angles'
                          }
                          onChange={v =>
                            referenceDirectional &&
                            patchReferenceZone({
                              directional: {
                                ...referenceDirectional,
                                direction: {
                                  mode: 'angles',
                                  azimuth: v,
                                  elevation:
                                    referenceDirectional.direction.mode === 'angles'
                                      ? referenceDirectional.direction.elevation
                                      : 38,
                                },
                              },
                            })
                          }
                        />
                        <NumberRow
                          name="太阳高度（°）"
                          min={15}
                          max={75}
                          step={1}
                          value={
                            referenceDirectional?.direction.mode === 'angles'
                              ? referenceDirectional.direction.elevation
                              : 38
                          }
                          disabled={
                            referenceEnvironment.failed ||
                            !referenceEnvironment.value.enabled ||
                            !referenceDirectional?.enabled ||
                            referenceDirectional.direction.mode !== 'angles'
                          }
                          onChange={v =>
                            referenceDirectional &&
                            patchReferenceZone({
                              directional: {
                                ...referenceDirectional,
                                direction: {
                                  mode: 'angles',
                                  azimuth:
                                    referenceDirectional.direction.mode === 'angles'
                                      ? referenceDirectional.direction.azimuth
                                      : 285,
                                  elevation: v,
                                },
                              },
                            })
                          }
                        />
                        <NumberRow
                          name="远近雾感（%）"
                          min={0}
                          max={100}
                          step={1}
                          value={
                            referenceEnvironment.value.atmosphere.fog.enabled &&
                            referenceEnvironment.value.atmosphere.fog.mode === 'mountain'
                              ? (referenceEnvironment.value.atmosphere.fog.mountain.density /
                                  0.0038) *
                                100
                              : 0
                          }
                          disabled={
                            referenceEnvironment.failed || !referenceEnvironment.value.enabled
                          }
                          onChange={v =>
                            referenceEnvironment.onPatch({
                              atmosphere: {
                                ...referenceEnvironment.value.atmosphere,
                                fog: {
                                  ...referenceEnvironment.value.atmosphere.fog,
                                  enabled: v > 0,
                                  mode: 'mountain',
                                  mountain: {
                                    ...referenceEnvironment.value.atmosphere.fog.mountain,
                                    density: (v / 100) * 0.0038,
                                  },
                                },
                              },
                            })
                          }
                        />
                      </div>
                      {referenceDirectional && referenceDirectional.direction.mode !== 'angles' ? (
                        <div className="st3-hint st3-farcard-note">
                          太阳方向为偏移向量模式：方位/高度仅在角度模式下可编辑（切换到环境预设页修改）。
                        </div>
                      ) : null}
                      <div className="st3-hint st3-farcard-note">
                        雾感切换为山地雾，保留已有雾起点、颜色和高度设置。
                      </div>
                      {referenceShadow && referenceTerrainSunOcclusion ? (
                        <>
                          <label className="st3-farcard-field">
                            <span className="st3-field-label">统一阴影配置视口</span>
                            <Select
                              size="small"
                              className="st3-farcard-select"
                              aria-label="参考树卡阴影配置视口"
                              value={referenceShadowZone}
                              options={[
                                { value: 'overview', label: '全景视口基值' },
                                { value: 'detail', label: '详情视口基值' },
                              ]}
                              onChange={setReferenceShadowZone}
                            />
                          </label>
                          <p
                            className="st3-hint st3-farcard-note"
                            data-testid="st3-reference-shadow-state"
                          >
                            当前{referenceShadowZone === 'overview' ? '全景' : '详情'}基值：
                            {!referenceEnvironment.value.enabled
                              ? '环境总开关已关闭，本环境无贡献。'
                              : !referenceDirectional?.enabled
                                ? '统一太阳已关闭。'
                                : !referenceShadow.canvasEnabled
                                  ? '实时阴影贴图已关闭。'
                                  : !referenceShadow.castEnabled
                                    ? '太阳投射已关闭。'
                                    : !referenceShadow.modelReceiveShadow
                                      ? '模型接收阴影已关闭。'
                                      : '太阳投射与模型接收已开启，树下阴影仍受更远环开关及投射范围控制。'}
                          </p>
                          {(
                            [
                              ['canvasEnabled', '实时阴影贴图'],
                              ['castEnabled', '太阳投射'],
                              ['modelReceiveShadow', '模型接收阴影'],
                            ] as const
                          ).map(([key, label]) => (
                            <label className="st3-switch-row" key={key}>
                              <span className="st3-field-label">统一{label}</span>
                              <Switch
                                checked={referenceShadow[key]}
                                aria-label={`参考树卡统一${label}`}
                                disabled={referenceEnvironment.failed}
                                onChange={v => patchReferenceShadow({ [key]: v })}
                              />
                            </label>
                          ))}
                          {/* 远卡山体遮挡走独立 terrainSunOcclusion 节（与原生影图两条独立管线），
                          不进上方 shadow 开关清单的载荷 */}
                          <label className="st3-switch-row">
                            <span className="st3-field-label">统一远卡山体遮挡</span>
                            <Switch
                              checked={referenceTerrainSunOcclusion.enabled}
                              aria-label="参考树卡统一远卡山体遮挡"
                              disabled={referenceEnvironment.failed}
                              onChange={v => patchReferenceTerrainSunOcclusion({ enabled: v })}
                            />
                          </label>
                          <div className="st3-control-grid">
                            {(
                              [
                                ['left', '投射正交盒左（m）'],
                                ['right', '投射正交盒右（m）'],
                                ['top', '投射正交盒上（m）'],
                                ['bottom', '投射正交盒下（m）'],
                                ['near', '投射近面（m）'],
                                ['far', '投射远面（m）'],
                              ] as const
                            ).map(([key, label]) => (
                              <NumberRow
                                key={key}
                                name={label}
                                min={key === 'near' || key === 'far' ? 1 : -2000}
                                max={key === 'near' ? 1000 : key === 'far' ? 20000 : 2000}
                                step={10}
                                value={referenceShadow[key]}
                                disabled={referenceEnvironment.failed}
                                onChange={v => patchReferenceShadow({ [key]: v })}
                              />
                            ))}
                          </div>
                          <p className="st3-hint st3-farcard-note">
                            更远树影受统一方向光投射范围限制。当前正交盒宽
                            {referenceShadow.right - referenceShadow.left} m、高
                            {referenceShadow.top - referenceShadow.bottom} m，本环交接半径
                            {effectiveBoundary} m；树位须在光照视锥内才有地面投影。扩大范围后，
                            同一贴图的阴影精度会降低；贴图大小、偏置等在环境预设页调整。
                          </p>
                          <p className="st3-hint st3-farcard-note">
                            容器局部差值在「容器能力绑定 → 环境」以显式覆盖维护，不再按容器 id
                            隐式混入基值。
                          </p>
                        </>
                      ) : null}
                      <div className="st3-switch-row">
                        <Button
                          size="small"
                          disabled={lodDisabled || referenceEnvironment.failed}
                          onClick={() => {
                            onOuterRingChange({
                              enabled: true,
                              appearance: {
                                variation: 0.38,
                                density: 1,
                                crownScale: 1,
                                shadows: true,
                                volume: 1,
                                occlusion: 0.4,
                                transmission: 0.15,
                              },
                            })
                            onGrassEnabledChange?.(true)
                            const env = referenceEnvironment.value
                            const zoneBase = zoneLightingOf(env, referenceShadowZone)
                            referenceEnvironment.onPatch({
                              enabled: true,
                              atmosphere: {
                                ...env.atmosphere,
                                fog: {
                                  ...env.atmosphere.fog,
                                  enabled: true,
                                  mode: 'mountain',
                                  mountain: {
                                    ...env.atmosphere.fog.mountain,
                                    start: 85,
                                    density: 0.23 * 0.0038,
                                    color: '#425b58',
                                    maxOpacity: 1,
                                    height: {
                                      ...env.atmosphere.fog.mountain.height,
                                      enabled: false,
                                    },
                                    sunTint: {
                                      ...env.atmosphere.fog.mountain.sunTint,
                                      enabled: false,
                                    },
                                  },
                                },
                              },
                              lighting: {
                                zones: {
                                  ...env.lighting.zones,
                                  [referenceShadowZone]: {
                                    ...zoneBase,
                                    directional: {
                                      ...zoneBase.directional,
                                      enabled: true,
                                      intensity: 1.5,
                                      color: '#ffffff',
                                      direction: { mode: 'angles', azimuth: 285, elevation: 38 },
                                    },
                                    shadow: {
                                      ...zoneBase.shadow,
                                      canvasEnabled: true,
                                      castEnabled: true,
                                      modelReceiveShadow: true,
                                    },
                                    terrainSunOcclusion: {
                                      ...zoneBase.terrainSunOcclusion,
                                      enabled: true,
                                    },
                                  },
                                },
                              },
                            })
                          }}
                        >
                          对齐示例参数
                        </Button>
                        <Button size="small" onClick={referenceEnvironment.onOpen}>
                          打开环境预设
                        </Button>
                        <Button
                          size="small"
                          loading={referenceEnvironment.saving}
                          disabled={referenceEnvironment.failed || !referenceEnvironment.dirty}
                          onClick={referenceEnvironment.onSave}
                        >
                          保存参考树卡环境
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  <div className="st3-hint st3-farcard-note">树冠受光细调</div>
                  <div className="st3-control-grid">
                    <NumberRow
                      name="树冠体积感"
                      min={0}
                      max={1.5}
                      step={0.05}
                      value={outerRing?.appearance?.volume ?? 1}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.volume"
                      onChange={v => onOuterRingChange({ appearance: { volume: v } })}
                    />
                    <NumberRow
                      name="冠内遮蔽"
                      min={0}
                      max={1}
                      step={0.05}
                      value={outerRing?.appearance?.occlusion ?? 0.4}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.occlusion"
                      onChange={v => onOuterRingChange({ appearance: { occlusion: v } })}
                    />
                    <NumberRow
                      name="叶片透光"
                      min={0}
                      max={1}
                      step={0.05}
                      value={outerRing?.appearance?.transmission ?? 0.15}
                      disabled={lodDisabled}
                      fieldPath="trees.outerRing.appearance.transmission"
                      onChange={v => onOuterRingChange({ appearance: { transmission: v } })}
                    />
                  </div>
                  {/* ★ P2-4：新层自身超远淡出（与交接半径/终点分别控制；关闭时原参数保留） */}
                  <label
                    className="st3-switch-row"
                    data-st3-field="trees.outerRing.farFade.enabled"
                    tabIndex={-1}
                  >
                    <span className="st3-field-label">超远淡出（新层单独）</span>
                    <Switch
                      checked={!!outerRing?.farFade?.enabled}
                      aria-label="启用新层超远淡出"
                      disabled={lodDisabled}
                      onChange={v => onOuterRingChange({ farFade: { enabled: v } })}
                    />
                  </label>
                  {!!outerRing?.farFade?.enabled && (
                    <div className="st3-control-grid">
                      <NumberRow
                        name="淡出起点（m）"
                        min={0}
                        max={100000}
                        step={50}
                        value={outerRing?.farFade?.distance?.start ?? 800}
                        disabled={lodDisabled}
                        fieldPath="trees.outerRing.farFade.distance.start"
                        onChange={v =>
                          onOuterRingChange({
                            farFade: {
                              distance: { ...outerRing.farFade.distance, start: Math.max(0, v) },
                            },
                          })
                        }
                      />
                      <NumberRow
                        name="淡出终点（m）"
                        min={1}
                        max={100000}
                        step={50}
                        value={outerRing?.farFade?.distance?.end ?? 1400}
                        disabled={lodDisabled}
                        fieldPath="trees.outerRing.farFade.distance.end"
                        onChange={v =>
                          onOuterRingChange({
                            farFade: {
                              distance: { ...outerRing.farFade.distance, end: Math.max(1, v) },
                            },
                          })
                        }
                      />
                      <NumberRow
                        name="碎化颗粒密度"
                        min={8}
                        max={500}
                        step={1}
                        value={outerRing?.farFade?.grain ?? 148}
                        disabled={lodDisabled}
                        fieldPath="trees.outerRing.farFade.grain"
                        onChange={v =>
                          onOuterRingChange({
                            farFade: { grain: Math.min(500, Math.max(8, Math.round(v))) },
                          })
                        }
                      />
                    </div>
                  )}
                  {/* ★ P1-4：运行状态（正式通道；大屏打开时实时可见） */}
                  <div className="st3-hint st3-farcard-note" data-runtime-count={runtime.length}>
                    {runtime.length === 0 ? (
                      <>运行状态：未知（大屏未广播；打开包含该预设绑定的大屏后此处实时显示）</>
                    ) : (
                      <>
                        运行状态：
                        {runtime.slice(0, 4).map(st => (
                          <span
                            key={`${st.mesh}\u0000${st.species}`}
                            className={
                              st.state === 'failed' || st.state === 'fallback' ? 'st3-warn' : undefined
                            }
                          >
                            {st.mesh}/{st.species}：{STATE_TEXT[st.state]}
                            {st.effective && st.effective !== st.requested
                              ? `（请求 ${st.requested}，实际 ${st.effective}）`
                              : null}
                            {st.reason ? `——${st.reason}` : null}
                            {'; '}
                          </span>
                        ))}
                        {runtime.length > 4 ? `等 ${runtime.length} 条` : null}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      </div>
    )
  },
)

export default PlacementPanel
