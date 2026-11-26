/**
 * SeedThree 植被页 · 多物种混交行编辑器（方案
 * `docs/归档/plans/2026-09-24-seedthree-vegetation-redesign-plan.md` §8.1 #10 / §9 SLOT-06，
 * 产出卡 t3；设计稿 `.st-species-row` + `.st-species-note`，缺口项见方案 §3）。
 *
 * 名 : 语义（逐字对齐 SLOT-06）：
 * - `rows: SeedthreeTreeSpeciesConfig[]`：混交行（受控）；
 * - `speciesOptions`：**词表来源**的下拉项（由调用方用物种词表派生，本组件不硬编码物种）；
 * - `activeIndex` / `onActivate(i)`：激活行（形态/材质/LOD 控件绑定该行，CAP-34）；
 * - `onPatchRow(i, patch)`：逐行维护物种/权重/种子，以及该行 `controls` / `lod`（形态、材质、LOD）；
 * - `onAdd()` / `onRemove(i)` / `onExitMix()`：添加物种 / 删除行 / 恢复单物种（缺口动作 §3）。
 *
 * 设计稿缺口（§3，处置 = 保留现有能力 + 复用设计样式）：
 * - 设计稿只有「添加物种」，无退出入口 ⇒ 本组件保留「恢复单物种」；
 * - 设计稿行内只有单个物种下拉 ⇒ 本组件保留行内「随机化 / 删除」；
 * - 设计稿无行号 ⇒ 本组件保留「· 第 N 行」标注（行首标记 + 行内说明）。
 *
 * 受控组件：不持有行数据、不保存；权重/种子的钳制沿用既有语义（权重 ≥ 0、种子 1–9999）。
 * 样式口径（t9 收口）：行的边框/底色/悬停与激活态、行内排布、说明文字全部由
 * `seedthreeWorkspace.css` 的 `.st3-mix-*` / `.st3-species-*` / `.st3-inline-actions` 承载
 * （激活态以 `is-active` + `data-active` 双键控匹配），组件内无静态视觉行内样式。
 */
import { Button, InputNumber, Select, Tooltip } from 'antd'
import {
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import type { SeedthreeTreeSpeciesConfig } from '@shared/types/seedthree-config'

export interface TreeMixEditorProps {
  /** 混交行（受控） */
  rows: SeedthreeTreeSpeciesConfig[]
  /** 物种下拉项（词表派生：值 = 物种 key，标签 = 物种名） */
  speciesOptions: Array<{ value: string; label: string }>
  /** 激活行下标（形态/材质/LOD 控件绑定该行） */
  activeIndex: number
  /** 激活行切换 */
  onActivate: (i: number) => void
  /** 逐行维护（物种 / 权重 / 种子 / controls / lod） */
  onPatchRow: (i: number, patch: Partial<SeedthreeTreeSpeciesConfig>) => void
  /** 添加物种（取词表首个未用物种；权重 1 = 均等） */
  onAdd: () => void
  /** 删除该行 */
  onRemove: (i: number) => void
  /** 恢复单物种（多 → 单：第 1 行回填 trees.*） */
  onExitMix: () => void
  /** ★ 多物种分布方式（2026-09-28 随机混交方案 §3.4）：patch = 成片；random = 随机 */
  mixMode: 'patch' | 'random'
  /** 分布方式切换（调用方写 trees.mixMode 草稿） */
  onMixModeChange: (m: 'patch' | 'random') => void
}

const RANDOM_INT = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min

/** 随机种子钳制到 1–9999（既有语义「1-9999」；越界输入不落库） */
const clampSeed = (v: number | null | undefined) => Math.min(9999, Math.max(1, Math.round(v ?? 1)))

export function TreeMixEditor({
  rows,
  speciesOptions,
  activeIndex,
  onActivate,
  onPatchRow,
  onAdd,
  onRemove,
  onExitMix,
  mixMode,
  onMixModeChange,
}: TreeMixEditorProps) {
  const list = Array.isArray(rows) ? rows : []
  const options = Array.isArray(speciesOptions) ? speciesOptions : []
  /** 词表派生标签：词表未收录的键原样回退（不隐藏成空白） */
  const labelOf = (key: string) => options.find(o => o.value === key)?.label ?? key
  /** 该行已覆盖的词表键数量（形态/材质 controls + LOD lod；只读读数，便于逐行判断是否调过参） */
  const overrideCountOf = (row: SeedthreeTreeSpeciesConfig) =>
    Object.keys(row?.controls ?? {}).length + Object.keys(row?.lod ?? {}).length

  return (
    <div className="st3-mix-editor" data-active-index={activeIndex}>
      {list.map((row, i) => {
        const active = i === activeIndex
        const overrides = overrideCountOf(row)
        return (
          <div
            key={`${i}:${row?.species ?? ''}`}
            className={`st3-species-row st3-mix-row${active ? ' is-active' : ''}`}
            data-row={i}
            data-active={active ? 'true' : 'false'}
            onClick={() => onActivate(i)}
          >
            <div className="st3-mix-row-fields">
              <span className="st3-mix-index" data-testid={`st3-mix-row-marker-${i}`}>
                · 第 {i + 1} 行
              </span>
              <Select
                className="st3-mix-species-select"
                value={row?.species}
                placeholder="物种"
                aria-label={`第 ${i + 1} 行物种`}
                onClick={e => e.stopPropagation()}
                onChange={v => onPatchRow(i, { species: v })}
                options={options}
              />
              <span className="st3-hint">权重</span>
              <InputNumber
                size="small"
                className="st3-mix-weight-input"
                min={0}
                max={100}
                step={1}
                value={row?.weight}
                aria-label={`第 ${i + 1} 行权重（%）`}
                onClick={e => e.stopPropagation()}
                onChange={v => onPatchRow(i, { weight: Math.max(0, v ?? 1) })}
              />
              <span className="st3-hint">%</span>
              <span className="st3-hint">种子</span>
              <InputNumber
                size="small"
                className="st3-mix-seed-input"
                min={1}
                max={9999}
                step={1}
                value={row?.seed}
                aria-label={`第 ${i + 1} 行种子`}
                onClick={e => e.stopPropagation()}
                onChange={v => onPatchRow(i, { seed: clampSeed(v) })}
              />
              <Tooltip title="随机种子 1-9999（该物种形态种子；同物种+种子 = 同树形）">
                <Button
                  icon={<ThunderboltOutlined />}
                  size="small"
                  aria-label={`第 ${i + 1} 行随机化`}
                  onClick={e => {
                    e.stopPropagation()
                    onPatchRow(i, { seed: RANDOM_INT(1, 9999) })
                  }}
                />
              </Tooltip>
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                aria-label={`删除第 ${i + 1} 行`}
                onClick={e => {
                  e.stopPropagation()
                  onRemove(i)
                }}
              />
            </div>
            <div className="st3-mix-row-note">
              {i + 1}. {labelOf(row?.species ?? '')} · 权重 {row?.weight}
              %（
              {mixMode === 'random'
                ? '随机混交：逐棵按权重抽取、株间交错'
                : '成片混交：块内单一物种、相邻块不同'}
              ）— 点击选中，下方编辑该行形态/材质/LOD
              {overrides > 0
                ? ` · 已覆盖 ${overrides} 项词表参数`
                : ' · 未覆盖词表参数（用物种默认）'}
            </div>
          </div>
        )
      })}

      <div className="st3-inline-actions is-top">
        <Button size="small" icon={<PlusOutlined />} onClick={onAdd}>
          添加物种
        </Button>
        <Button size="small" icon={<ReloadOutlined />} onClick={onExitMix}>
          恢复单物种
        </Button>
        {/* ★ 分布方式两态控件（2026-09-28 随机混交方案 §3.4）：复用 .st3-btn +
            is-primary 高亮（同 ElementWorkspace 步骤切换既有模式），零新增视觉 */}
        <span className="st3-mix-mode-toggle" role="group" aria-label="分布方式">
          <button
            type="button"
            className={`st3-btn${mixMode === 'patch' ? ' is-primary' : ''}`}
            aria-pressed={mixMode === 'patch'}
            onClick={() => onMixModeChange('patch')}
          >
            成片
          </button>
          <button
            type="button"
            className={`st3-btn${mixMode === 'random' ? ' is-primary' : ''}`}
            aria-pressed={mixMode === 'random'}
            onClick={() => onMixModeChange('random')}
          >
            随机
          </button>
        </span>
        <span className="st3-species-note">
          混交模式下每个物种独立维护权重、种子、形态、材质与 LOD；每行独立种子/形态词表；
          {mixMode === 'random'
            ? '随机混交：逐棵按权重抽取、株间交错，权重 = 株数占比'
            : '成片混交：块内单一物种、相邻块不同，权重 = 块数量占比'}
        </span>
      </div>
    </div>
  )
}

export default TreeMixEditor
