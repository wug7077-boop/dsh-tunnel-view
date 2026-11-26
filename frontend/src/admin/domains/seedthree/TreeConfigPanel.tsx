/**
 * SeedThree 植被页 · 树木配置面板（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.1 #9 / §9 SLOT-07，
 * 产出卡 t3；设计稿 `.st-config-view#st-tree-config` + `.st-species-row` + `.st-config-groups`
 * + `.st-group-panel[data-group-panel=…]`；2026-10-12 工作台改版 I-03：分组受控 + 参数锚点）。
 *
 * 名 : 语义（逐字对齐 SLOT-07，I-03 增补见 ⭐ 标记）：
 * - `trees: SeedthreeTreeConfig`：草稿中的树配置（受控）；
 * - `schema: SeedthreeSchemaResponse | null`：**激活行**的词表（单物种 = 主物种，混交 = 激活行）；
 * - `speciesList: SeedthreeSpeciesItem[]`：物种词表（下拉来源，禁止硬编码）；
 * - `isMix` / `activeIndex`：混交模式与激活行（组标题带「第 N 行」标注，CAP-34）；
 * - `onTreePatch` / `onControlsPatch(patch)` / `onLodPatch(key,value)`：受控 patch 回调；
 * - `mixSlot`：混交编辑槽位（混交模式注入 `TreeMixEditor`；单物种模式可注入「进入混交」入口，
 *   对应设计稿 `.st-species-row` 内的「添加物种」按钮，CAP-29/CAP-33）；
 * - `placementSlot`：放置与显示范围槽位（注入 `PlacementPanel`，CAP-40..CAP-51）；
 * - ⭐ `activeGroup` / `onGroupChange`：受控分组（工作台导航；未传时保留原内部默认行为——
 *   默认展开「放置与显示范围」，既有消费兼容）。受控值优先；页签点击先落内部态再上抛，
 *   生产装配由容器经索引 treeGroup 决定（迁移键见 `TREE_CONTROL_GROUP_OVERRIDES`）；
 * - ⭐ `ref`（`SeedthreePanelFocusHandle`）：`focusField(fieldPath)` 命令式定位——按稳定叶路径
 *   （与 `seedthreeWorkbenchModel` 差异 path 同口径）滚入可视区并聚焦控件；条件禁用字段聚焦
 *   所在行（不定位假行，原因由参数搜索层就地展示）。用法：
 *   ```tsx
 *   const panelRef = useRef<SeedthreePanelFocusHandle>(null)
 *   <TreeConfigPanel ref={panelRef} ... activeGroup={group} onGroupChange={setGroup} ... />
 *   panelRef.current?.focusField('trees.controls.trunkHeight')
 *   ```
 *   锚点 = 行容器上的 `data-st3-field="<fieldPath>"`（含 `tabIndex={-1}`），路径随混交激活行
 *   变化（`trees.speciesMix.<i>.controls.<key>`）；锚点存在但当前分组隐藏时返回 'not-found'，
 *   调用方应先用 `activeGroup` 切组再调用（I-01 索引 treeGroup 即分组依据，迁移键例外）。
 *
 * 词表权威（C-052 / 方案 §11.1）：五组控件的**键、名称、min/max/step、下拉选项**全部取自
 * `schema` 描述符（经 `seedthreeViewModel` 的取值/形态/格式化纯函数）；本文件**不硬编码**
 * 物种清单、参数范围与选项；`global` 组沿用既有过滤口径（剔除 `seed`、按 `temperateOnly`
 * 过滤），LOD 组同样按 `temperateOnly` 过滤 —— 过滤规则与重构前逐条一致。
 *
 * ⭐ P-01 确认点①（方案 §3 目标落位）：词表 `global` 组的 `showLeaves` / `tileWorldSize`
 * 两键自「树叶与材质」组迁入「优化 / LOD」组渲染——仅渲染分组迁移，控件语义、patch 字典
 * （仍走 `onControlPatch` 写 `controls`）与条件过滤完全不变；分组归属登记在
 * `TREE_CONTROL_GROUP_OVERRIDES` 供导航接线消费。
 */
import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, ColorPicker, InputNumber, Select, Slider, Switch, Tooltip } from 'antd'
import { ThunderboltOutlined } from '@ant-design/icons'
import type {
  SeedthreeControlDescriptor,
  SeedthreeControlsDict,
  SeedthreeKnobValue,
  SeedthreeSchemaResponse,
  SeedthreeSpeciesItem,
  SeedthreeTreeConfig,
} from '@shared/types/seedthree-config'
import { ELEMENT_META } from './element-meta'
import { findVisibleSeedthreeAnchor, focusSeedthreeAnchor } from './seedthreePanelFocus'
import { SEEDTHREE_TREE_GROUP_META, type SeedthreeTreeGroup } from './seedthreeWorkbenchModel'
import {
  biomeLabel,
  descriptorKey,
  descriptorKind,
  foliageLabel,
  formatNumber,
  resolveControlValue,
  stepDigits,
} from './seedthreeViewModel'

/**
 * 命令式定位句柄（与 PlacementPanel / EnvPanel 同构；文件内各自声明，I-03 不新增共享文件）。
 */
export interface SeedthreePanelFocusHandle {
  /**
   * 按 fieldPath（稳定叶路径，与 `seedthreeWorkbenchModel` 差异 path 同口径）定位字段：
   * 滚入可视区（scrollIntoView）并优先聚焦行内可用控件；控件被条件禁用时聚焦所在行容器
   * （不聚焦假行；不可用原因由参数搜索层就地展示）。
   * @returns `'focused'` 已定位；`'not-found'` 当前可见面板内无该锚点——调用方应先经
   *   `activeGroup` 切组再调用（分组依据 = I-01 索引 `treeGroup`，迁移键先查
   *   `TREE_CONTROL_GROUP_OVERRIDES`）。
   */
  focusField(path: string): 'focused' | 'not-found'
}

export interface TreeConfigPanelProps {
  /** 草稿中的树配置 */
  trees: SeedthreeTreeConfig
  /** 激活行词表（单物种 = 主物种；混交 = 激活行） */
  schema: SeedthreeSchemaResponse | null
  /** 物种词表（下拉来源） */
  speciesList: SeedthreeSpeciesItem[]
  /** 是否多物种混交模式（`speciesMix` 非空） */
  isMix: boolean
  /** 激活行下标（混交模式） */
  activeIndex: number
  /** 树配置 patch */
  onTreePatch: (patch: Partial<SeedthreeTreeConfig>) => void
  /** 形态/材质键 patch（激活行） */
  onControlsPatch: (patch: Record<string, SeedthreeKnobValue>) => void
  /** LOD 词表键 patch（激活行） */
  onLodPatch: (key: string, value: SeedthreeKnobValue) => void
  /** 混交编辑槽位 */
  mixSlot: ReactNode
  /** 放置与显示范围槽位 */
  placementSlot: ReactNode
  /** ⭐ 受控分组（工作台导航）；未传时使用内部默认（展开「放置与显示范围」，既有消费兼容） */
  activeGroup?: SeedthreeTreeGroup
  /** ⭐ 分组切换上抛（与 activeGroup 成对使用；受控方负责落 state 回传） */
  onGroupChange?: (group: SeedthreeTreeGroup) => void
}

/** ⭐ 迁移到 lod 组渲染的 global 词表键（与 TREE_CONTROL_GROUP_OVERRIDES 一致） */
const LOD_GROUP_MIGRATED_KEYS = new Set(['showLeaves', 'tileWorldSize'])

/** 五组（设计稿页签顺序：形态与树叶 / 高级分枝 / 树叶与材质 / 优化 LOD / 放置与显示范围） */

/** 组内单字段：词表描述符 + 读写字典 + patch 通道 + 稳定锚点路径（混交激活行感知） */
interface GroupField {
  desc: SeedthreeControlDescriptor
  dict: SeedthreeControlsDict
  onPatch: (key: string, value: SeedthreeKnobValue) => void
  fieldPath: string
}

interface GroupDef {
  key: SeedthreeTreeGroup
  label: string
  fields: GroupField[]
  /** 自定义槽位（放置与显示范围） */
  slot?: ReactNode
}

const RANDOM_INT = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min

/** 随机种子钳制到 1–9999（既有语义为「1-9999」；越界输入不落库，只收敛不静默改写合法值） */
const clampSeed = (v: number | null | undefined) => Math.min(9999, Math.max(1, Math.round(v ?? 1)))

/** 颜色 int ↔ hex（词表 color 控件值 = 0xRRGGBB int，如 16777215 = #ffffff） */
const intToHex = (v: number) => `#${(Number(v) & 0xffffff).toString(16).padStart(6, '0')}`
const hexToInt = (hex: string) => parseInt(hex.replace('#', ''), 16) || 0

/** 数值行（词表驱动：名称 + 实时值 + 滑条 + 数值框；min/max 缺省时退化为纯数值框） */
function NumberRow({
  name,
  min,
  max,
  step,
  value,
  disabled,
  fieldPath,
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
  onChange: (v: number) => void
}) {
  const digits = stepDigits(step)
  const hasRange = typeof min === 'number' && typeof max === 'number' && Number.isFinite(value)
  return (
    <div
      className="st3-control"
      data-control={name}
      data-st3-field={fieldPath}
      tabIndex={fieldPath ? -1 : undefined}
    >
      <div className="st3-control-head">
        <span className="st3-control-name">{name}</span>
        <output className="st3-control-value">{formatNumber(value, digits)}</output>
      </div>
      <div className="st3-control-row">
        {hasRange ? (
          <Slider
            className="st3-control-slider"
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            aria-label={`${name}（滑条）`}
            onChange={v => onChange(Number(v))}
          />
        ) : null}
        <InputNumber
          size="small"
          className="st3-control-input"
          min={min}
          max={max}
          step={step}
          precision={digits}
          value={value}
          aria-label={name}
          disabled={disabled}
          onChange={v => onChange(v ?? value)}
        />
      </div>
    </div>
  )
}

/** 单个词表控件（四形态：bool / dropdown / color / number；min/max/step/选项一律取描述符） */
function ControlField({
  desc,
  dict,
  disabled,
  fieldPath,
  onPatch,
}: {
  desc: SeedthreeControlDescriptor
  dict: SeedthreeControlsDict
  disabled?: boolean
  /** ⭐ 稳定锚点（data-st3-field） */
  fieldPath: string
  onPatch: (key: string, value: SeedthreeKnobValue) => void
}) {
  const key = descriptorKey(desc)
  const value = resolveControlValue(dict, desc)
  const kind = descriptorKind(desc)

  if (kind === 'bool') {
    return (
      <label className="st3-switch-row" data-st3-field={fieldPath} tabIndex={-1}>
        <span className="st3-field-label">{desc.name}</span>
        <Switch
          checked={Boolean(value)}
          aria-label={desc.name}
          disabled={disabled}
          onChange={v => onPatch(key, v)}
        />
      </label>
    )
  }

  if (kind === 'dropdown') {
    return (
      <div className="st3-control" data-control={key} data-st3-field={fieldPath} tabIndex={-1}>
        <span className="st3-field-label">{desc.name}</span>
        <Select
          size="small"
          className="st3-control-select"
          value={value as number}
          aria-label={desc.name}
          disabled={disabled}
          onChange={v => onPatch(key, v)}
          options={Object.entries(desc.options ?? {}).map(([label, v]) => ({ label, value: v }))}
        />
      </div>
    )
  }

  if (kind === 'color') {
    return (
      <div
        className="st3-control st3-control-color"
        data-control={key}
        data-st3-field={fieldPath}
        tabIndex={-1}
      >
        <span className="st3-field-label">{desc.name}</span>
        <ColorPicker
          format="hex"
          value={intToHex(Number(value))}
          disabled={disabled}
          onChange={c => onPatch(key, hexToInt(c.toHexString()))}
        />
      </div>
    )
  }

  return (
    <NumberRow
      name={desc.name}
      min={desc.min}
      max={desc.max}
      step={desc.step}
      value={Number(value)}
      disabled={disabled}
      fieldPath={fieldPath}
      onChange={v => onPatch(key, v)}
    />
  )
}

export const TreeConfigPanel = forwardRef<SeedthreePanelFocusHandle, TreeConfigPanelProps>(
  function TreeConfigPanel(
    {
      trees,
      schema,
      speciesList,
      isMix,
      activeIndex,
      onTreePatch,
      onControlsPatch,
      onLodPatch,
      mixSlot,
      placementSlot,
      activeGroup,
      onGroupChange,
    },
    ref,
  ) {
    // 设计稿默认展开「放置与显示范围」（CAP-40）；受控 activeGroup 优先（未传 = 既有行为）
    const [internalGroup, setInternalGroup] = useState<SeedthreeTreeGroup>('placement')
    const group = activeGroup ?? internalGroup
    const rootRef = useRef<HTMLDivElement>(null)
    const onControlPatch = (key: string, value: SeedthreeKnobValue) => onControlsPatch({ [key]: value })

    // ⭐ 命令式定位（JSDoc 见 SeedthreePanelFocusHandle）：只定位当前可见锚点
    useImperativeHandle(ref, () => ({
      focusField(path: string) {
        const root = rootRef.current
        if (!root) return 'not-found'
        const anchor = findVisibleSeedthreeAnchor(root, path)
        if (!anchor) return 'not-found'
        focusSeedthreeAnchor(anchor)
        return 'focused'
      },
    }))

    const meta = ELEMENT_META.trees
    const enabled = !!trees?.enabled
    const species = Array.isArray(speciesList) ? speciesList : []
    const temperate = schema?.biome === 'temperate'
    const mixRows = Array.isArray(trees?.speciesMix) ? (trees?.speciesMix ?? []) : []
    // ★ 2026-09-30 混交字典错位修复：显示端必须与写入端同一份字典——混交模式下
    // onControlPatch/onLodPatch 由页面路由到激活行 speciesMix[i]（SeedThreeConfig
    // .patchMixControls/patchMixLod），此处若仍读顶层 trees.controls/lod，滑条拖动
    // 写激活行、显示回读顶层旧值 ⇒ 受控值回弹（参数「调不动」）。单物种保持顶层
    // 语义；行缺失（删行瞬态）给空字典——显示词表默认值，不冒充顶层旧值。
    const activeRowIdx = Math.min(activeIndex, Math.max(mixRows.length - 1, 0))
    const activeRow = isMix ? (mixRows[activeRowIdx] ?? null) : null
    const controls = (isMix ? activeRow?.controls : trees?.controls) ?? {}
    const lod = (isMix ? activeRow?.lod : trees?.lod) ?? {}

    // ⭐ 锚点前缀与写入字典同源（混交激活行路径 = I-01 索引 controlsPrefix 口径）
    const controlsPrefix = isMix ? `trees.speciesMix.${activeRowIdx}.controls` : 'trees.controls'
    const lodPrefix = isMix ? `trees.speciesMix.${activeRowIdx}.lod` : 'trees.lod'

    // 分组过滤：global 剔除 seed（种子为树级字段）+ temperateOnly；lod 按 temperateOnly（与既有实现逐条一致）。
    // 另：**无稳定键**（key/path 皆空）的描述符无法写入 `controls`/`lod` 字典 ⇒ 不渲染也不计入组标题计数
    // （与 `seedthreeViewModel.schemaGroupCounts` 的「只计有稳定键的条目」同口径）。
    // ⭐ P-01 确认点①：showLeaves / tileWorldSize 两键迁出 material 组、入 lod 组（下方迁移字段）。
    const editable = (descs: SeedthreeControlDescriptor[]) =>
      descs.filter(d => descriptorKey(d) !== '')
    const shapeDescs = editable(Array.isArray(schema?.shape) ? (schema?.shape ?? []) : [])
    const advancedDescs = editable(Array.isArray(schema?.advanced) ? (schema?.advanced ?? []) : [])
    const materialDescs = editable(
      (Array.isArray(schema?.global) ? (schema?.global ?? []) : []).filter(
        d =>
          descriptorKey(d) !== 'seed' &&
          !LOD_GROUP_MIGRATED_KEYS.has(descriptorKey(d)) &&
          (!d.temperateOnly || temperate),
      ),
    )
    const lodDescs = editable(
      (Array.isArray(schema?.lod) ? (schema?.lod ?? []) : []).filter(
        d => !d.temperateOnly || temperate,
      ),
    )
    const hasLeafTint = ['leafColorize', 'leafTintAmount'].every(key =>
      materialDescs.some(descriptor => descriptorKey(descriptor) === key),
    )
    // ⭐ 迁移字段：词表组仍为 global，读写仍走 controls 字典 + onControlPatch（语义不变）
    const migratedLodFields: GroupField[] = editable(
      (Array.isArray(schema?.global) ? (schema?.global ?? []) : []).filter(
        d => LOD_GROUP_MIGRATED_KEYS.has(descriptorKey(d)) && (!d.temperateOnly || temperate),
      ),
    ).map(desc => ({
      desc,
      dict: controls,
      onPatch: onControlPatch,
      fieldPath: `${controlsPrefix}.${descriptorKey(desc)}`,
    }))

    const toFields = (
      descs: SeedthreeControlDescriptor[],
      dict: SeedthreeControlsDict,
      onPatch: (key: string, value: SeedthreeKnobValue) => void,
      prefix: string,
    ): GroupField[] =>
      descs.map(desc => ({
        desc,
        dict,
        onPatch,
        fieldPath: `${prefix}.${descriptorKey(desc)}`,
      }))

    // 组标签与顺序取 I-01 分类元数据（单一权威；与既有字面量逐字一致）
    const labelOf = (key: SeedthreeTreeGroup) =>
      SEEDTHREE_TREE_GROUP_META.find(m => m.key === key)?.label ?? key

    const groups: GroupDef[] = [
      {
        key: 'shape',
        label: labelOf('shape'),
        fields: toFields(shapeDescs, controls, onControlPatch, controlsPrefix),
      },
      {
        key: 'advanced',
        label: labelOf('advanced'),
        fields: toFields(advancedDescs, controls, onControlPatch, controlsPrefix),
      },
      {
        key: 'material',
        label: labelOf('material'),
        fields: toFields(materialDescs, controls, onControlPatch, controlsPrefix),
      },
      {
        key: 'lod',
        label: labelOf('lod'),
        fields: [...toFields(lodDescs, lod, onLodPatch, lodPrefix), ...migratedLodFields],
      },
      {
        key: 'placement',
        label: labelOf('placement'),
        fields: [],
        slot: placementSlot,
      },
    ]

    return (
      <div
        ref={rootRef}
        className="st3-config-view"
        id="st-tree-config"
        data-tree-enabled={enabled ? 'true' : 'false'}
      >
        {/* 元素级标题与启用开关（CAP-24/CAP-25；与草/灌木/岩石/枯枝元素卡同款） */}
        <div className="st3-config-heading">
          <div className="st3-config-heading-main">
            <h2 id="st-element-heading">{meta.label}</h2>
            <p id="st-element-hint">物种、形态、材质、LOD 与放置策略全部在此维护</p>
          </div>
          <label className="st3-switch-row is-inline" data-st3-field="trees.enabled" tabIndex={-1}>
            <Switch
              checked={enabled}
              aria-label="启用树木"
              onChange={v => onTreePatch({ enabled: v })}
            />
            {/* 文案沿用重构前的字面量（`SeedThreeConfig.tsx` 原「启用树木」），元素图标/标签仍取 element-meta */}
            <span className="st3-switch-label">启用树木</span>
          </label>
        </div>

        {!enabled ? (
          <p className="st3-hint st3-element-disabled-note" data-testid="st3-tree-disabled-note">
            树木已关闭：显示精度与范围区块整体禁用（参数保留，启用后按此配置渲染）。
          </p>
        ) : null}

        {/* 物种与种子（单物种）/ 混交行（多物种） */}
        <div className="st3-species-row">
          {isMix ? (
            mixSlot
          ) : (
            <>
              <div className="st3-species-fields">
                <label className="st3-species-field" data-st3-field="trees.species" tabIndex={-1}>
                  <span className="st3-field-label">物种</span>
                  <Select
                    className="st3-species-select"
                    value={trees?.species}
                    placeholder="物种"
                    aria-label="物种"
                    disabled={!enabled}
                    onChange={v => onTreePatch({ species: v })}
                    options={species.map(s => ({ value: s.key, label: s.name }))}
                  />
                </label>
                <div className="st3-species-field" data-st3-field="trees.seed" tabIndex={-1}>
                  <span className="st3-field-label">随机种子</span>
                  <div className="st3-species-seed">
                    <Slider
                      className="st3-seed-slider"
                      min={1}
                      max={9999}
                      step={1}
                      value={Number(trees?.seed ?? 1)}
                      aria-label="随机种子（滑条）"
                      disabled={!enabled}
                      tooltip={{ placement: 'top' }}
                      onChange={v => onTreePatch({ seed: clampSeed(v) })}
                    />
                    <InputNumber
                      size="small"
                      className="st3-control-input"
                      min={1}
                      max={9999}
                      step={1}
                      value={Number(trees?.seed ?? 1)}
                      aria-label="随机种子"
                      disabled={!enabled}
                      onChange={v => onTreePatch({ seed: clampSeed(v) })}
                    />
                    <Tooltip title="随机种子 1-9999（同一物种+种子 = 同一棵树）">
                      <Button
                        size="small"
                        icon={<ThunderboltOutlined />}
                        disabled={!enabled}
                        onClick={() => onTreePatch({ seed: RANDOM_INT(1, 9999) })}
                      >
                        随机化
                      </Button>
                    </Tooltip>
                  </div>
                </div>
              </div>
              {/* 混交入口（设计稿 `.st-species-row` 的「添加物种」；多物种混交由用户决定） */}
              <div className="st3-species-mix-entry">{mixSlot}</div>
            </>
          )}

          <div className="st3-species-note" data-testid="st3-species-note">
            {schema
              ? `${schema.name}（${schema.latin} · ${biomeLabel(schema.biome)} · ${foliageLabel(
                  schema.foliageType,
                )} · ${schema.generator} 生成器）`
              : '词表未就绪：物种与参数待词表返回后渲染（不硬编码）'}
            {isMix ? ` · 第 ${activeRowIdx + 1} 行 / 共 ${mixRows.length} 行` : ''}
            ；形态/高级分枝/树叶材质/LOD 参数来自 SeedThree 词表实时查询（不硬编码）
          </div>
        </div>

        {/* 五组页签（设计稿 `.st-config-groups`；组标题带词表项数，混交模式带行号标注）。
            ⭐ 受控分组：activeGroup 优先；点击先落内部态（非受控消费兼容）再上抛 onGroupChange */}
        <div className="st3-config-groups" role="tablist" aria-label="树木参数组">
          {groups.map(g => {
            const active = g.key === group
            const count = g.fields.length
            const showRowMarker = isMix && g.key !== 'placement'
            return (
              <button
                key={g.key}
                type="button"
                role="tab"
                id={`st3-group-tab-${g.key}`}
                aria-controls={`st3-group-panel-${g.key}`}
                aria-selected={active}
                className={`st3-group-tab${active ? ' is-active' : ''}`}
                data-group={g.key}
                onClick={() => {
                  setInternalGroup(g.key)
                  onGroupChange?.(g.key)
                }}
              >
                <span className="st3-group-tab-label">
                  {g.label}
                  {count > 0 ? (
                    <>
                      {' · '}
                      <span className="st3-count">{count}</span>
                    </>
                  ) : null}
                </span>
                {showRowMarker ? (
                  <span className="st3-tab-row"> · 第 {activeRowIdx + 1} 行</span>
                ) : null}
              </button>
            )
          })}
        </div>

        {/* 五个分组面板：非当前组 `hidden`（与设计稿一致：面板常驻 DOM，仅显隐切换） */}
        {groups.map(g => {
          const active = g.key === group
          return (
            <div
              key={g.key}
              className="st3-group-panel"
              data-group-panel={g.key}
              id={`st3-group-panel-${g.key}`}
              role="tabpanel"
              aria-labelledby={`st3-group-tab-${g.key}`}
              hidden={!active}
            >
              {g.key === 'material' && hasLeafTint ? (
                /* 秋色快捷染色（既有动作保留）：上游仅 yucca_rosette 提供 dry/dryest 秋色贴图，
                   其余物种无变体；此处以词表现成旋钮 leafColorize/leafTintAmount 模拟落叶色 */
                <div className="st3-inline-actions">
                  <span className="st3-hint st3-inline-actions-note">秋色（枯叶染色）</span>
                  <Button
                    size="small"
                    onClick={() => onControlsPatch({ leafColorize: 0xc98f3e, leafTintAmount: 0.35 })}
                  >
                    一键秋色
                  </Button>
                  <Button
                    size="small"
                    onClick={() => onControlsPatch({ leafColorize: 0xffffff, leafTintAmount: 0 })}
                  >
                    恢复绿色
                  </Button>
                </div>
              ) : null}

              {g.slot != null ? (
                g.slot
              ) : (
                <div className="st3-control-grid is-two-col">
                  {g.fields.length === 0 ? (
                    <p className="st3-hint" data-testid={`st3-group-empty-${g.key}`}>
                      {g.key === 'placement'
                        ? '放置与显示范围面板未注入（由页面提供 PlacementPanel）'
                        : '该分组暂无可调参数（词表未返回或物种不适用）。'}
                    </p>
                  ) : (
                    g.fields.map(f => (
                      <ControlField
                        key={descriptorKey(f.desc) || f.desc.name}
                        desc={f.desc}
                        dict={f.dict}
                        disabled={!enabled}
                        fieldPath={f.fieldPath}
                        onPatch={f.onPatch}
                      />
                    ))
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  },
)

export default TreeConfigPanel
