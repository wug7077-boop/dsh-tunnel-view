/**
 * 元模型模块契约（t38 / F3）—— 纯函数。
 *
 * 依据：Assembly 域设计 §4.2「ModuleDefinition 归属 metaModelId，包含稳定 moduleKey、name、
 * mesh 映射、可选 pivot/axis 和配置修订号；moduleKey 在元模型内唯一，改显示名称不改变 key」
 * 与「设备及土建构件共用模块机制；**静态模块不要求动画或轴心**，启用绕轴旋转时才要求有效
 * pivot/axis；pivot 与 axis 均以**元模型局部坐标**表达」。
 *
 * 身份口径：模块身份 = `metaModelId + moduleKey`（实例侧为 `instanceId + moduleKey`，见 G1 契约）；
 * 显示名**不构成身份**——改名不改 moduleKey。
 */
import type { ModuleSelectionRuleV1 } from '@shared/types/meta-model'

/** 元模型模块定义（模板面） */
export interface MetaModelModule {
  metaModelId: number
  moduleKey: string
  name: string
  /** 模块 mesh 映射（模型级 MeshNode id） */
  meshNodeIds: number[]
  /** 局部轴心（元模型局部坐标；静态模块可空） */
  pivot: [number, number, number] | null
  /** 局部轴向（绕该轴旋转；静态模块可空） */
  axis: [number, number, number] | null
  /** 配置修订号（模板变更后用于刷新相关实例） */
  revision: number
  /**
   * 关键词辅助配置创作意图（SelectionRule v1；2026-10-03 升级批，冻结契约 §2.5-5/§2.10-6）。
   * 形状权威 = 服务端 selection-preview 面；读侧原样透传，消费前经 `readModuleSelectionRule` 守卫。
   */
  selectionRule?: unknown
  /** 上次解析依据的模板形状指纹（可空 = 未记录；与服务端指纹同形态，换版判定据此提示重解析） */
  selectionSourceFingerprint?: string | null
}

export interface ModuleValidationIssue {
  at: string
  reason: string
}

export type ModuleValidationResult =
  | { ok: true; module: Omit<MetaModelModule, 'revision'> & { revision?: number } }
  | { ok: false; issues: ModuleValidationIssue[] }

/** 稳定 moduleKey：字母数字开头，允许 `-`/`_`，≤64 字符（与成员契约同判据，禁显示名语义） */
export const MODULE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export const MODULE_VALIDATION_REASONS = {
  KEY_FORMAT: 'module-key-format',
  NAME_REQUIRED: 'module-name-required',
  MESH_IDS_REQUIRED: 'module-mesh-node-ids-required',
  MESH_IDS_DUPLICATE: 'module-mesh-node-ids-duplicate',
  MESH_ID_INVALID: 'module-mesh-node-id-invalid',
  PIVOT_INVALID: 'module-pivot-invalid',
  AXIS_INVALID: 'module-axis-invalid',
  /** 模块之间禁止 mesh 重叠（设计 §4.3） */
  MESH_OVERLAP: 'module-mesh-overlap',
} as const

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

function isFiniteTriple(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n))
  )
}

function isNonZeroAxis(v: unknown): v is [number, number, number] {
  return isFiniteTriple(v) && v.some(n => n !== 0)
}

/**
 * 表单三元组归一化：空表单（antd 嵌套项会产出 `[undefined, undefined, undefined]`）必须归为 `null`，
 * 否则「未填写轴心」会被误判为非法值（静态模块本就不要求轴心）。
 */
export function toTripleOrNull(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 3) return null
  const nums = v.map(n => (typeof n === 'number' ? n : null))
  if (nums.some(n => n === null || !Number.isFinite(n))) return null
  return [nums[0] as number, nums[1] as number, nums[2] as number]
}

/** 模块输入（模板编辑表单；revision 由服务端维护） */
export interface MetaModelModuleInput {
  moduleKey: string
  name: string
  meshNodeIds: number[]
  pivot?: [number, number, number] | null
  axis?: [number, number, number] | null
  /** 关键词辅助配置（可选显式提供；省略时 provider 保存层继承该模块既有值——人工编辑不清除规则） */
  selectionRule?: unknown
  /** 上次解析依据的模板形状指纹（可选显式提供；省略时同上继承） */
  selectionSourceFingerprint?: string | null
}

/**
 * 从模块记录读取已保存 SelectionRule（轻守卫：形状非法 ⇒ null，不抛错——
 * 与服务端 `readModuleSelectionRule` 同口径；原样透传字段不经此函数不做形状假设）。
 */
export function readModuleSelectionRule(
  module: Pick<MetaModelModule, 'selectionRule'>,
): ModuleSelectionRuleV1 | null {
  const raw: unknown = module.selectionRule
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    (raw as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    typeof (raw as { keyword?: unknown }).keyword !== 'object' ||
    (raw as { keyword?: unknown }).keyword === null
  ) {
    return null
  }
  return raw as ModuleSelectionRuleV1
}

/**
 * 校验模块输入。
 * `siblings` 为同元模型的其他模块（moduleKey 与 mesh 映射唯一性/不重叠判定）。
 */
export function validateModuleInput(
  input: MetaModelModuleInput,
  siblings: MetaModelModule[] = [],
  selfKey?: string,
): ModuleValidationResult {
  const issues: ModuleValidationIssue[] = []

  if (!MODULE_KEY_PATTERN.test(input.moduleKey ?? '')) {
    issues.push({ at: 'moduleKey', reason: MODULE_VALIDATION_REASONS.KEY_FORMAT })
  }
  if (!input.name || input.name.trim() === '') {
    issues.push({ at: 'name', reason: MODULE_VALIDATION_REASONS.NAME_REQUIRED })
  }

  const ids = input.meshNodeIds
  if (!Array.isArray(ids) || ids.length === 0) {
    issues.push({ at: 'meshNodeIds', reason: MODULE_VALIDATION_REASONS.MESH_IDS_REQUIRED })
  } else {
    ids.forEach((id, i) => {
      if (!isPositiveInt(id)) {
        issues.push({ at: `meshNodeIds[${i}]`, reason: MODULE_VALIDATION_REASONS.MESH_ID_INVALID })
      }
    })
    if (new Set(ids).size !== ids.length) {
      issues.push({ at: 'meshNodeIds', reason: MODULE_VALIDATION_REASONS.MESH_IDS_DUPLICATE })
    }
  }

  if (input.pivot !== undefined && input.pivot !== null && !isFiniteTriple(input.pivot)) {
    issues.push({ at: 'pivot', reason: MODULE_VALIDATION_REASONS.PIVOT_INVALID })
  }
  if (input.axis !== undefined && input.axis !== null && !isNonZeroAxis(input.axis)) {
    issues.push({ at: 'axis', reason: MODULE_VALIDATION_REASONS.AXIS_INVALID })
  }

  // moduleKey 唯一（改显示名不改 key；同 key 视为重名）
  if (siblings.some(s => s.moduleKey === input.moduleKey && s.moduleKey !== selfKey)) {
    issues.push({ at: 'moduleKey', reason: MODULE_VALIDATION_REASONS.KEY_FORMAT })
  }
  // 模块之间禁止 mesh 重叠（避免多个动画争用同一变换）
  if (Array.isArray(ids) && ids.length > 0) {
    const mine = new Set(ids)
    for (const sib of siblings) {
      if (sib.moduleKey === selfKey || sib.moduleKey === input.moduleKey) continue
      const hit = sib.meshNodeIds.filter(id => mine.has(id))
      if (hit.length > 0) {
        issues.push({ at: 'meshNodeIds', reason: MODULE_VALIDATION_REASONS.MESH_OVERLAP })
        break
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    module: {
      metaModelId: 0,
      moduleKey: input.moduleKey,
      name: input.name,
      meshNodeIds: [...input.meshNodeIds],
      pivot: input.pivot ?? null,
      axis: input.axis ?? null,
    },
  }
}

/** 模块能力状态：`static` 合法；`rotation-ready` 需**有效元组** pivot + axis */
export type ModuleCapability = 'static' | 'rotation-ready' | 'rotation-incomplete'

/**
 * 模块能力状态：静态模块合法；要求绕轴旋转时才需要有效 pivot + axis。
 *
 * ⚠️ **形态敏感**：判定以「**有效元组**」为准，而非「字段非空」——
 * 若上游给了**对象形态** `{x,y,z}`（历史/未归一化的出参）或含非有限数，**一律按缺失处理**，
 * **不得**判为 `rotation-ready`（那是把不可用渲染成可用）。域侧出参归一化落地前，这条是管理端的防线。
 */
export function moduleCapability(
  module: Pick<MetaModelModule, 'pivot' | 'axis'>,
): ModuleCapability {
  const hasPivot = isFiniteTriple(module.pivot)
  const hasAxis = isNonZeroAxis(module.axis)
  if (!hasPivot && !hasAxis) return 'static'
  return hasPivot && hasAxis ? 'rotation-ready' : 'rotation-incomplete'
}

export const MODULE_CAPABILITY_LABEL: Record<ModuleCapability, string> = {
  static: '静态模块（无需轴心，可保存）',
  'rotation-ready': '可绕轴旋转（轴心/轴向有效）',
  'rotation-incomplete': '轴心或轴向缺失：不能启用绕轴旋转',
}

/** 能力标签配色（列表与预览共用） */
export const MODULE_CAPABILITY_COLOR: Record<ModuleCapability, string> = {
  static: 'default',
  'rotation-ready': 'green',
  'rotation-incomplete': 'orange',
}

/** 作用范围（F3「明确模板与当前实例范围」） */
export type ModuleScope = 'template' | 'instance'

export const MODULE_SCOPE_LABEL: Record<ModuleScope, string> = {
  template: '元模型模板默认配置（影响该元模型全部实例的默认行为）',
  instance: '当前实例覆盖（仅影响该实例，可恢复默认）',
}

/**
 * 局部轴心预览数据（2D 俯视/侧视投影；**纯几何**，不依赖 WebGL）。
 * 轴心与轴向量都以元模型局部坐标表达，因此预览框取「模块 mesh 映射的包围盒」，
 * 缺包围盒时退化为单位框并显式标注（不伪造尺寸）。
 */
export interface PivotPreview {
  /** 预览所用包围盒尺寸（单位：与元模型局部坐标一致） */
  size: [number, number, number]
  /** 是否使用真实包围盒（false = 单位框占位） */
  fromBounds: boolean
  /** 轴心在包围盒内的归一化位置 [0,1]³ */
  pivotNormalized: [number, number, number] | null
  /** 轴向（单位化；无效时为 null） */
  axisUnit: [number, number, number] | null
  /** 预览画布内的轴心点（像素坐标，便于 SVG 直接使用） */
  pivotPixel: [number, number] | null
  /** 预览画布内的轴向端点（像素） */
  axisPixel: [number, number] | null
  capability: ModuleCapability
  /** 上游给的 pivot/axis **形态非法**（非 3 元组）⇒ 按缺失处理，须显式告知而非静默 */
  malformedShape: boolean
  note: string
}

const PREVIEW_SIZE = 160

function length3(v: [number, number, number]): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
}

export function unit3(v: [number, number, number]): [number, number, number] | null {
  const len = length3(v)
  if (!Number.isFinite(len) || len === 0) return null
  return [v[0] / len, v[1] / len, v[2] / len]
}

/**
 * 计算轴心预览。`bboxMin/bboxMax` 为该模块 mesh 映射的模型局部包围盒（可选）。
 * 投影：X 向右、Y 向上、Z 忽略（正视图），并把包围盒中心平移到画布中心。
 */
export function buildPivotPreview(
  module: Pick<MetaModelModule, 'pivot' | 'axis' | 'meshNodeIds'>,
  bboxMin?: [number, number, number] | null,
  bboxMax?: [number, number, number] | null,
): PivotPreview {
  const fromBounds = isFiniteTriple(bboxMin) && isFiniteTriple(bboxMax)
  const min: [number, number, number] = fromBounds
    ? (bboxMin as [number, number, number])
    : [-0.5, -0.5, -0.5]
  const max: [number, number, number] = fromBounds
    ? (bboxMax as [number, number, number])
    : [0.5, 0.5, 0.5]
  const size: [number, number, number] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
  const capability = moduleCapability(module)

  // **形态防御**：只有**有效元组**才参与几何计算 —— 上游若给对象形态 `{x,y,z}`（未归一化的出参），
  // 旧的 `module.pivot ? …` 取值会得到 `undefined` ⇒ **静默产出 NaN**（预览空白但看不出原因）。
  const pivot = isFiniteTriple(module.pivot) ? module.pivot : null
  const axis = isFiniteTriple(module.axis) ? module.axis : null
  const malformedShape =
    (module.pivot != null && pivot === null) || (module.axis != null && axis === null)

  const pivotNormalized: [number, number, number] | null = pivot
    ? [
        size[0] === 0 ? 0.5 : (pivot[0] - min[0]) / size[0],
        size[1] === 0 ? 0.5 : (pivot[1] - min[1]) / size[1],
        size[2] === 0 ? 0.5 : (pivot[2] - min[2]) / size[2],
      ]
    : null

  const axisUnit = axis ? unit3(axis) : null

  const toPixel = (p: [number, number, number]): [number, number] => [
    PREVIEW_SIZE / 2 + (p[0] - min[0] - size[0] / 2) * (PREVIEW_SIZE / (size[0] || 1)) * 0.6,
    PREVIEW_SIZE / 2 - (p[1] - min[1] - size[1] / 2) * (PREVIEW_SIZE / (size[1] || 1)) * 0.6,
  ]

  const pivotPixel = pivot ? toPixel(pivot) : null
  const axisPixel =
    pivot && axisUnit
      ? toPixel([
          pivot[0] + axisUnit[0] * (size[0] || 1) * 0.5,
          pivot[1] + axisUnit[1] * (size[1] || 1) * 0.5,
          pivot[2] + axisUnit[2] * (size[2] || 1) * 0.5,
        ])
      : null

  const note = malformedShape
    ? '轴心/轴向形态非法（收到非元组；期望 [x,y,z]）⇒ 预览按缺失处理；上游出参待归一化'
    : !fromBounds
      ? '未取得 mesh 包围盒，按单位框预览（尺寸仅示意）'
      : capability === 'rotation-incomplete'
        ? '轴心或轴向缺失：该模块暂不能启用绕轴旋转'
        : '预览为模板面局部坐标（正视图投影），不代表现场摆放位置'

  return {
    size,
    fromBounds,
    pivotNormalized,
    axisUnit,
    pivotPixel,
    axisPixel,
    capability,
    malformedShape,
    note,
  }
}
