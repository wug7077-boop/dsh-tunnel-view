/**
 * scene-layout 共享类型 + 保存校验 + 兼容转换（P0-2，2026-09-04）。
 * 权威方案：docs/归档/plans/2026-09-04-scene-container-template-layout-linkage-remediation-plan.md
 *
 * 职责边界（本域只描述「屏幕位置 + 实例编排」）：
 *  - 布局引用 templateId/subject/viewId/slotId（SceneContainerInstanceSpec），
 *    **不复制**容器模板记录、资产选择、能力配置（单一权威，C-052）；
 *  - 容器模板字段仍属 scene-container definition（见 shared/types/scene-container.ts）。
 *
 * slot 语义（硬性）：
 *  - slot.id 是稳定、可配置、用户可读的任意名称（screen-a / screen-b / screen-c）；
 *  - **禁止**在本域出现或写入 overview / detail / l0 / l1 / left / right 等固定业务槽位语义；
 *  - 分页 = 单 slot 布局下将该 slot 替换为另一个实例规格；分屏 = 多 slot 同时各跑独立实例。
 *
 * 校验语义（保存前必做，失败返回字段级明确错误，不回退到「第一个可用容器」）：
 *  - slots 至少一个；slot.id 在布局内唯一；
 *  - templateId 对应模板存在且启用；
 *  - viewId 存在于该模板的 views；旧模板无 views 时用「空 viewId = 显式容器默认视角」作明确兼容，
 *    不静默猜测视角名（提供非空 viewId → 报错）；
 *  - templateAcceptsSubject(template, subject) 为 true；
 *  - 同一布局内 instanceSpecKey 不可重复（同模板+主体，即使 viewId 不同也不能占两个 slot）。
 */
import {
  instanceSpecKey,
  migrateLegacyContainerToTemplate,
  templateAcceptsSubject,
  type SceneContainerInstanceSpec,
  type SceneContainerRecord,
} from './scene-container'

/**
 * slot 在布局容器内的**归一化区域**（分数，0~1；原点 = 容器左上角）。
 *
 * 语义（2026-09-23 两页三格样式）：
 *  - **全部** slot 都带 `rect` ⇒ 渲染按区域绝对定位（可表达「左 2/3 + 右侧上下各 1/3」）；
 *  - **全部** slot 都不带 ⇒ 沿用等宽响应式网格（既有行为，逐值不变）；
 *  - **混用**（部分带部分不带）⇒ 校验错误，不做静默回退。
 * 单位是分数而非像素：屏幕尺寸/浏览器窗口变化时比例保持（大屏与调试窗口一致）。
 */
export interface SceneLayoutSlotRect {
  /** 左边界（≥0） */
  x: number
  /** 上边界（≥0） */
  y: number
  /** 宽（>0） */
  w: number
  /** 高（>0） */
  h: number
}

/** 布局中的命名 slot（稳定、可配置、用户可读；禁止 overview/detail/l0/l1 等固定槽位语义） */
export interface SceneLayoutSlot {
  /** 稳定、可配置、用户可读的 slot id（如 screen-a） */
  id: string
  /** 展示名称（用户可读） */
  name: string
  /** 排序（升序；分屏渲染按此排列） */
  sortOrder: number
  /** 初始实例规格：本 slot 挂载的运行时实例描述（templateId + subject + viewId + slotId） */
  initial: SceneContainerInstanceSpec
  /** 可选几何：容器内归一化区域（缺省 = 无几何，走等宽网格；见 {@link SceneLayoutSlotRect}） */
  rect?: SceneLayoutSlotRect
}

/** 场景布局：只描述「屏幕位置 + 实例编排」，不描述场景类型 */
export interface SceneLayout {
  id: string
  name: string
  enabled: boolean
  slots: SceneLayoutSlot[]
}

/** 持久化后的布局记录（对应后端 SceneLayout 模型） */
export interface SceneLayoutRecord extends SceneLayout {
  revision: number
  createdAt: string
  updatedAt: string
}

/** 字段级校验错误（field 如 slots[0].initial.viewId；消息为人类可读） */
export interface SceneLayoutValidationError {
  field: string
  message: string
}

/** 校验依赖上下文：容器（= 模板候选）列表来自 scene-container 域（frontend 只需传入 enable 的候选） */
export interface SceneLayoutValidationContext {
  /** 容器记录（scene-container 域返回；其中 enabled=true 才可作为模板候选） */
  containers: SceneContainerRecord[]
}

/* =====================================================================
 * 保存校验（纯函数；失败返回字段级错误，统一不回退首容器）
 * ===================================================================== */

/** 校验一个 slot 上的实例规格（template/view/subject）；返回该 slot 的错误列表（field 已带 slots[i] 前缀） */
function validateSlotSpec(
  slot: SceneLayoutSlot,
  index: number,
  ctx: SceneLayoutValidationContext,
): SceneLayoutValidationError[] {
  const errors: SceneLayoutValidationError[] = []
  const base = `slots[${index}].initial`
  const init = slot.initial
  if (!init) {
    errors.push({ field: base, message: `slot ${slot.id || index} 缺少初始实例规格` })
    return errors
  }

  const container = ctx.containers.find(c => c.id === init.templateId)
  if (!container) {
    errors.push({ field: `${base}.templateId`, message: `模板 ${init.templateId} 不存在` })
    return errors
  }
  if (!container.enabled) {
    errors.push({ field: `${base}.templateId`, message: `模板 ${init.templateId} 已禁用` })
    return errors
  }

  const template = migrateLegacyContainerToTemplate(container)
  const views = template.views ?? []
  const viewId = init.viewId?.trim() ?? ''
  if (views.length === 0) {
    // 明确兼容策略：旧模板无命名视角 → 仅允许空 viewId（显式容器默认视角），不静默猜测视角名
    if (viewId !== '') {
      errors.push({
        field: `${base}.viewId`,
        message: `模板 ${init.templateId} 未配置命名视角，无法解析视角 ${viewId}`,
      })
    }
  } else if (!views.some(v => v.id === viewId)) {
    errors.push({
      field: `${base}.viewId`,
      message: `模板 ${init.templateId} 不存在视角 ${viewId || '(空)'}`,
    })
  }

  const subject = init.subject ?? null
  if (
    !templateAcceptsSubject({ kind: template.kind, subjectScope: template.subjectScope }, subject)
  ) {
    errors.push({
      field: `${base}.subject`,
      message: `模板 ${init.templateId} 不接受该主体（kind=${subject?.kind ?? 'null'}）`,
    })
  }

  return errors
}

/* =====================================================================
 * slot 几何校验（2026-09-23 两页三格样式；与后端 validate.ts 同语义）
 * ===================================================================== */

/** 浮点比较容差（分数坐标的边界/重叠判定；避免 1/3 + 2/3 = 0.9999999 之类误报） */
const RECT_EPS = 1e-6

/** 单个区域是否合法（数值有限、边界在 [0,1] 内、宽高为正）；返回人类可读原因（合法 = null） */
function rectProblem(rect: SceneLayoutSlotRect): string | null {
  const values = [rect.x, rect.y, rect.w, rect.h]
  if (!values.every(v => typeof v === 'number' && Number.isFinite(v))) {
    return '区域数值必须为有限数（x/y/w/h）'
  }
  if (rect.x < 0 || rect.y < 0) return '区域左上角不能为负（x/y ≥ 0）'
  if (rect.w <= 0 || rect.h <= 0) return '区域宽高必须为正（w/h > 0）'
  if (rect.x + rect.w > 1 + RECT_EPS || rect.y + rect.h > 1 + RECT_EPS) {
    return '区域超出布局容器（x+w ≤ 1 且 y+h ≤ 1）'
  }
  return null
}

/** 两区域是否相交（相交面积 > 容差；仅接触边不算重叠） */
function rectsOverlap(a: SceneLayoutSlotRect, b: SceneLayoutSlotRect): boolean {
  const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return overlapW > RECT_EPS && overlapH > RECT_EPS
}

/**
 * 校验 slot 几何（纯函数）：
 *  - 混用即错误：要么全部 slot 带 `rect`（按区域渲染），要么全部不带（等宽网格）；
 *  - 每个 `rect` 数值合法且在容器内；
 *  - 区域之间不得重叠（重叠 ⇒ 画面互相遮挡，语义不明；仅共边不算重叠）。
 * 无 `rect` 的布局返回空数组（既有行为）。
 */
export function validateSlotGeometry(slots: SceneLayoutSlot[]): SceneLayoutValidationError[] {
  const errors: SceneLayoutValidationError[] = []
  const withRect = slots.filter(s => s.rect != null)
  if (withRect.length === 0) return errors

  const firstWithRect = slots.findIndex(s => s.rect != null)
  slots.forEach((slot, i) => {
    if (slot.rect == null) {
      errors.push({
        field: `slots[${i}].rect`,
        message: `布局内 slot 几何必须一致：slots[${firstWithRect}] 已配置区域，本 slot 未配置`,
      })
      return
    }
    const problem = rectProblem(slot.rect)
    if (problem) errors.push({ field: `slots[${i}].rect`, message: problem })
  })

  // 重叠判定只对合法区域做（非法区域已单独报错，再叠加重叠错误只会噪声）
  const valid = slots
    .map((slot, i) => ({ slot, i }))
    .filter(
      (e): e is { slot: SceneLayoutSlot & { rect: SceneLayoutSlotRect }; i: number } =>
        e.slot.rect != null && rectProblem(e.slot.rect) == null,
    )
  for (let a = 0; a < valid.length; a++) {
    for (let b = a + 1; b < valid.length; b++) {
      if (rectsOverlap(valid[a].slot.rect, valid[b].slot.rect)) {
        errors.push({
          field: `slots[${valid[b].i}].rect`,
          message: `区域与 slots[${valid[a].i}] 重叠（布局内区域不得互相覆盖）`,
        })
      }
    }
  }
  return errors
}

/**
 * 分屏样式预设（2026-09-23 两页三格）：管理端一键套用「整屏 / 左右各半 / 左 2/3 + 右侧上下平分」，
 * 不必手算分数。预设**只产出各格区域**，不改变 slot 数量、模板、主体与视角绑定
 * （样式与绑定解耦：换样式不动「哪个格显示什么」）。
 *
 * 套用规则：按 `sortOrder` 升序把 `rects[i]` 依次赋给第 i 个 slot；slot 数少于 `rects.length`
 * 时只套能对齐的前几格（缺格不补、多余的格保持原样）——是否合法仍由 {@link validateSlotGeometry} 判定。
 */
export interface LayoutStylePreset {
  key: string
  /** 展示名（管理端下拉用；含格数，便于对应布局实际格数） */
  name: string
  /** 依次赋给（按 sortOrder 升序）各 slot 的区域 */
  rects: SceneLayoutSlotRect[]
}

export const LAYOUT_STYLE_PRESETS: readonly LayoutStylePreset[] = [
  { key: 'full', name: '整屏（1 格）', rects: [{ x: 0, y: 0, w: 1, h: 1 }] },
  {
    key: 'halves',
    name: '左右各半（2 格）',
    rects: [
      { x: 0, y: 0, w: 0.5, h: 1 },
      { x: 0.5, y: 0, w: 0.5, h: 1 },
    ],
  },
  {
    key: 'main-side-stack',
    name: '左 2/3 + 右侧上下平分（3 格）',
    rects: [
      { x: 0, y: 0, w: 2 / 3, h: 1 },
      { x: 2 / 3, y: 0, w: 1 / 3, h: 0.5 },
      { x: 2 / 3, y: 0.5, w: 1 / 3, h: 0.5 },
    ],
  },
]

/**
 * 把样式预设套到 slot 列表（纯函数，返回新数组；不就地修改）：
 * 按 `sortOrder` 升序对齐 `preset.rects`，`sortOrder` 相同按原数组位次稳定排序。
 * 多于预设格数的 slot 保持原样（不猜、不补）。
 */
export function applyLayoutStylePreset(
  slots: SceneLayoutSlot[],
  preset: LayoutStylePreset,
): SceneLayoutSlot[] {
  const order = slots
    .map((slot, index) => ({ slot, index }))
    .sort((a, b) => a.slot.sortOrder - b.slot.sortOrder || a.index - b.index)
  const rectByIndex = new Map<number, SceneLayoutSlotRect>()
  order.forEach((entry, position) => {
    const rect = preset.rects[position]
    if (rect) rectByIndex.set(entry.index, rect)
  })
  return slots.map((slot, index) => {
    const rect = rectByIndex.get(index)
    return rect ? { ...slot, rect } : slot
  })
}

/** 单个 slot 的解析状态（供渲染器逐 slot 显示错误；仅代表该 slot，不影响其他 slot） */
export interface SceneLayoutSlotStatus {
  valid: boolean
  /** 首个校验错误（field 锚定该 slot；渲染器用 message 显示错误态） */
  error?: SceneLayoutValidationError
}

/** 解析单个 slot 的实例规格是否可解析（模板存在且启用/视角可解析/主体被接受）；不校验布局级唯一性 */
export function resolveLayoutSlotStatus(
  slot: SceneLayoutSlot,
  ctx: SceneLayoutValidationContext,
): SceneLayoutSlotStatus {
  const errors = validateSlotSpec(slot, 0, ctx)
  if (errors.length === 0) return { valid: true }
  return { valid: false, error: errors[0] }
}

/**
 * 保存前校验布局（纯函数）：
 *  - slots 至少一个；slot.id 在布局内唯一；
 *  - 每个 slot 的 templateId 存在且启用、viewId 可解析、主体被模板接受；
 *  - 同一布局内 instanceSpecKey 不可重复（同模板+主体不同视角也不占两个 slot）。
 * 失败返回字段级错误（调用方逐条展示），**不回退到第一个可用容器**（违反即错误）。
 */
export function validateSceneLayout(
  layout: SceneLayout,
  ctx: SceneLayoutValidationContext,
): SceneLayoutValidationError[] {
  const errors: SceneLayoutValidationError[] = []
  const slots = layout.slots ?? []
  if (slots.length === 0) {
    errors.push({ field: 'slots', message: '布局至少需要一个 slot' })
    return errors
  }

  const seenIds = new Set<string>()
  const seenSpecKeys = new Map<string, number>() // instanceSpecKey -> slot index
  slots.forEach((slot, i) => {
    const base = `slots[${i}]`
    if (!slot.id || slot.id.trim() === '') {
      errors.push({ field: `${base}.id`, message: `slot ${i} 的 id 不能为空` })
    } else if (seenIds.has(slot.id)) {
      errors.push({ field: `${base}.id`, message: `slot id ${slot.id} 在布局内重复` })
    } else {
      seenIds.add(slot.id)
    }

    errors.push(...validateSlotSpec(slot, i, ctx))

    const key = instanceSpecKey(slot.initial)
    if (seenSpecKeys.has(key)) {
      errors.push({
        field: base,
        message: `重复绑定实例规格：同模板+主体已用于 slots[${seenSpecKeys.get(key)}]，换视角不解绑`,
      })
    } else {
      seenSpecKeys.set(key, i)
    }
  })
  errors.push(...validateSlotGeometry(slots))
  return errors
}

/**
 * 布局是否按区域（`rect`）渲染：**全部** slot 都带**合法**区域才成立；否则渲染器走等宽网格。
 * 只读派生（不改数据）：混用/非法区域在保存校验里已报错，渲染面不做静默猜测，退回既有网格行为。
 */
export function layoutUsesRects(layout: SceneLayout): boolean {
  const slots = layout.slots ?? []
  return slots.length > 0 && slots.every(s => s.rect != null && rectProblem(s.rect) == null)
}

/* =====================================================================
 * 兼容转换（只读派生，不破坏旧配置）
 * ===================================================================== */

/**
 * 旧单屏入口 → 「只有一个 slot 的布局」兼容（方案 §8 迁移线 3：先让单屏分页经 layout 单 slot 运行）。
 * 旧单屏本无布局语义：生成一个唯一 slot（id = 任一命名，非 overview/detail/l0/l1）挂载该实例规格。
 * slotId 取传入的 slotId（缺省用「screen-1」），保证 slot.id === initial.slotId 一致。
 */
export function singleScreenLayoutFromSpec(
  id: string,
  name: string,
  spec: SceneContainerInstanceSpec,
  slotId = 'screen-1',
): SceneLayout {
  const normalized: SceneContainerInstanceSpec = { ...spec, slotId }
  return {
    id,
    name,
    enabled: true,
    slots: [{ id: slotId, name: slotId, sortOrder: 0, initial: normalized }],
  }
}

/*
 * 2026-09-23 退役（设计 §2.6 / D-8 / E-5，本域 t11）：旧两槽分屏的**布局迁移面已整体删除** ——
 * 旧来源类型 `LegacySplitLayoutSource`（`{overviewContainerId, detailContainerId}` 形态）与
 * 旧两槽 → 两 slot 的 `migrateLegacySplitToLayout` 都不再存在（全仓无生产调用方，仅自带用例命中）。
 *
 * 权威落点（不要在 shared 重新引入旧两槽派生）：
 *  - 旧 split-config Json 的**读面归一** = 插件侧 `normalizeSplitConfig`（域 twin-feature-split，
 *    输出 `{ page2LayoutId }`；独立实现，不依赖本域）；
 *  - 页面编排 = 场景布局（`?layout=<layoutId>`），slot 语义见文件头「slot 语义（硬性）」。
 * 反向守卫：`shared/__tests__/scene-layout.test.ts` 的退役组（运行时导出面 + 源码面双判据）。
 */
