/**
 * t149 / D6-F1·F4：资产范围**预览**与内容转 Assembly 的**旧范围预览**（管理端消费面）。
 *
 * 口径纪律：
 *  - 范围事实只取自 G4 `resolveSceneContentScope()`；
 *  - F1「资源已加载 与 几何已纳入 的区别」：两者**分开**计算，加载成功 ≠ 范围正确；
 *    几何已纳入 = **内容侧**精确几何（`sceneContents[].meshNodeIds`）；业务对象（Assembly）
 *    的几何归属在**装配轴**、G4 scope 输出不携带其 meshNodeIds ⇒ 本层不展开其几何
 *    （否则即为自造第二套判定）；
 *  - F1 编辑面**三形态**（整模型 / mesh 子集 / 实例来源）= G4 `refKind` 的**展示投影**
 *    （`viewEditableRangeForms`）：桶内 targetKeys / meshNodeIds 逐条来自 G4 输出，未知 kind
 *    进 `unclassified` 而非被静默丢弃（禁止「数字无来源 / 数字静默消失」）；
 *  - F4「禁止无提示扩大整模型显示」：转装配预览必须**显式列出新增 mesh**并给出 warning。
 */
import type { SceneContentScope } from '../../../scene-runtime/container/sceneContentScope'

export interface AssetRangePreview {
  /** 范围内目标总数（= 业务 + 内容，按 G4 输出计数） */
  total: number
  businessCount: number
  contentCount: number
  /** 按引用形态分项（业务对象统一计入 `assembly` 桶） */
  byRefKind: Record<string, number>
  /** 几何已纳入：内容侧精确 mesh（去重、保序） */
  includedMeshNodeIds: number[]
  /** 范围内目标键（业务 + 内容） */
  includedTargetKeys: string[]
}

export function previewAssetRange(scope: SceneContentScope): AssetRangePreview {
  const byRefKind: Record<string, number> = {}
  const includedMeshNodeIds: number[] = []
  const includedTargetKeys: string[] = []

  for (const o of scope.businessObjects) {
    byRefKind.assembly = (byRefKind.assembly ?? 0) + 1
    includedTargetKeys.push(o.targetKey)
  }
  for (const c of scope.sceneContents) {
    byRefKind[c.refKind] = (byRefKind[c.refKind] ?? 0) + 1
    includedTargetKeys.push(c.targetKey)
    for (const id of c.meshNodeIds) {
      if (!includedMeshNodeIds.includes(id)) includedMeshNodeIds.push(id)
    }
  }

  return {
    total: scope.businessObjects.length + scope.sceneContents.length,
    businessCount: scope.businessObjects.length,
    contentCount: scope.sceneContents.length,
    byRefKind,
    includedMeshNodeIds,
    includedTargetKeys,
  }
}

/* =====================================================================
 * F1 编辑面「三类形态」（AC-06）：整模型 / mesh 子集 / 实例来源
 *
 * 性质 = **投影**：把 G4 `resolveSceneContentScope()` 已给出的 `sceneContents[].refKind`
 * 换个展示分组；桶内事实（targetKeys / meshNodeIds）逐条来自 G4 输出 ⇒ **不构成第二套判定**
 * （不重新解析引用、不按名称或结构推断、不升级 tagRefs）。
 * 业务对象（Assembly）属**业务轴**，在三形态之外单列（其精确几何在装配轴，G4 不携带）。
 * ===================================================================== */

/** 编辑面三形态（顺序即 UI 展示顺序；缺席形态恒出现且为 0） */
export type EditableRangeForm = 'whole-model' | 'mesh-subset' | 'instance-source'

export const EDITABLE_RANGE_FORM_ORDER: readonly EditableRangeForm[] = [
  'whole-model',
  'mesh-subset',
  'instance-source',
]

export const EDITABLE_RANGE_FORM_LABEL: Record<EditableRangeForm, string> = {
  'whole-model': '整模型',
  'mesh-subset': 'mesh 子集',
  'instance-source': '实例来源',
}

/** G1 `refKind` → 三形态的**总映射**（未知 kind 不静默丢弃，进 `unclassified`） */
const FORM_OF_REF_KIND: Record<string, EditableRangeForm | undefined> = {
  model: 'whole-model',
  modelMeshes: 'mesh-subset',
  instance: 'instance-source',
  instanceMeshes: 'instance-source',
  instanceModule: 'instance-source',
}

export interface EditableRangeFormBucket {
  form: EditableRangeForm
  label: string
  /** 该形态目标数（G4 内容侧条目计数；缺席形态为 0 —— 该 0 来自 G4 事实，不是占位数字） */
  count: number
  /** 该形态目标键（保序，与 G4 `sceneContents` 同序） */
  targetKeys: string[]
  /** 该形态**已纳入几何**（内容侧精确 mesh；业务对象不展开几何） */
  meshNodeIds: number[]
}

export interface EditableRangeFormsView {
  /** 恒含三形态（顺序 = EDITABLE_RANGE_FORM_ORDER） */
  forms: EditableRangeFormBucket[]
  /** 未映射到三形态的 refKind（防「数字静默消失」；当前 G1 产出恒为空数组） */
  unclassified: { kind: string; count: number }[]
  /** 不变式锚点：三形态之和 + 未归类之和 === 本值 === G4 内容侧条目数（业务对象在此之外） */
  contentItemCount: number
}

/** 三形态视图（只读投影；调用方不得据此另做范围判定） */
export function viewEditableRangeForms(scope: SceneContentScope): EditableRangeFormsView {
  const buckets = new Map<EditableRangeForm, EditableRangeFormBucket>()
  for (const form of EDITABLE_RANGE_FORM_ORDER) {
    buckets.set(form, {
      form,
      label: EDITABLE_RANGE_FORM_LABEL[form],
      count: 0,
      targetKeys: [],
      meshNodeIds: [],
    })
  }
  const unclassified: { kind: string; count: number }[] = []

  for (const c of scope.sceneContents) {
    const form = FORM_OF_REF_KIND[c.refKind]
    if (!form) {
      const hit = unclassified.find(u => u.kind === c.refKind)
      if (hit) hit.count += 1
      else unclassified.push({ kind: c.refKind, count: 1 })
      continue
    }
    const bucket = buckets.get(form)
    if (!bucket) continue
    bucket.count += 1
    bucket.targetKeys.push(c.targetKey)
    for (const id of c.meshNodeIds) {
      if (!bucket.meshNodeIds.includes(id)) bucket.meshNodeIds.push(id)
    }
  }

  return {
    forms: EDITABLE_RANGE_FORM_ORDER.map(f => buckets.get(f)).filter(
      (b): b is EditableRangeFormBucket => b !== undefined,
    ),
    unclassified,
    contentItemCount: scope.sceneContents.length,
  }
}

export interface LoadedVsIncludedDiff {
  /** 既已加载又在范围内 */
  both: number[]
  /** 范围内但资源未加载（范围缺口 ⇒ 不可宣称范围正确） */
  includedOnly: number[]
  /** 已加载但**不在**范围内（越界加载，需在 UI 上暴露） */
  loadedOnly: number[]
  /** 已加载 ⊇ 已纳入 且无越界 ⇒ true（否则 false） */
  rangeComplete: boolean
}

/**
 * F1 的核心比较：**资源已加载**（调用方提供的 `loadedMeshNodeIds`，如渲染器/资产工厂实际装载项）
 * 与**几何已纳入**（G4 scope 的内容侧精确几何）。
 * 注：调用方不得用「模型加载成功」直接充当 loaded 集合（那正是 D6-F2「不能用加载成功代替范围正确」所禁）。
 */
export function compareLoadedVsIncluded(
  scope: SceneContentScope,
  loadedMeshNodeIds: readonly number[],
): LoadedVsIncludedDiff {
  const included = previewAssetRange(scope).includedMeshNodeIds
  const includedSet = new Set(included)
  const loadedSet = new Set(loadedMeshNodeIds)

  const both: number[] = []
  const includedOnly: number[] = []
  const loadedOnly: number[] = []

  for (const id of included) {
    if (loadedSet.has(id)) both.push(id)
    else includedOnly.push(id)
  }
  for (const id of loadedSet) {
    if (!includedSet.has(id)) loadedOnly.push(id)
  }

  return {
    both,
    includedOnly,
    loadedOnly,
    rangeComplete: includedOnly.length === 0 && loadedOnly.length === 0,
  }
}

export interface AssemblyConversionPreview {
  /** 被转换装配的既有目标键（引用键，不含几何载荷） */
  assemblyTargetKeys: string[]
  /** 当前已纳入几何（内容侧） */
  currentIncludedMeshNodeIds: number[]
  /** 装配声明范围内、**当前未纳入**的 mesh（转换会新增这些） */
  addedMeshNodeIds: number[]
  /** 转换是否会导致范围扩大（需显式提示；禁止无提示扩大整模型） */
  wouldExpand: boolean
  /** 扩大时的告警文案；不扩大为 null */
  warning: string | null
}

/**
 * F4：内容转 Assembly 前的**旧范围预览** —— 显式回答「转换会把多少几何纳入进来」。
 * `assemblyMeshNodeIds` 由调用方提供（装配声明范围），本层不猜、不从名称推断。
 */
export function previewAssemblyConversion(
  scope: SceneContentScope,
  input: { assemblyId: number; assemblyMeshNodeIds: readonly number[] },
): AssemblyConversionPreview {
  const assemblyTargetKeys = scope.businessObjects
    .filter(o => o.assemblyId === input.assemblyId)
    .map(o => o.targetKey)

  const currentIncludedMeshNodeIds = previewAssetRange(scope).includedMeshNodeIds
  const includedSet = new Set(currentIncludedMeshNodeIds)
  const addedMeshNodeIds = [...new Set(input.assemblyMeshNodeIds)].filter(
    id => !includedSet.has(id),
  )
  const wouldExpand = addedMeshNodeIds.length > 0

  return {
    assemblyTargetKeys,
    currentIncludedMeshNodeIds,
    addedMeshNodeIds,
    wouldExpand,
    warning: wouldExpand
      ? `转换将扩大显示范围：新增 ${addedMeshNodeIds.length} 个 mesh（${addedMeshNodeIds.join('、')}）——禁止无提示扩大整模型，请确认后再转换`
      : null,
  }
}
