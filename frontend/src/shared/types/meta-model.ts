/** 元模型列表项 */
export interface MetaModelItem {
  id: number
  name: string
  codePrefix?: string | null
  /** 装配业务编码前缀（批量建装配自动编号；可选 —— 列表接口不返回，详情接口返回；AC-12） */
  /** @deprecated 历史只读字段，不参与装配发号。 */
  readonly assemblyCodePrefix?: string | null
  /** 装配编码序号位数（可选；AC-12） */
  /** @deprecated 历史只读字段。 */
  readonly assemblyCodePadding?: number
  /** 纯装饰构件：大屏用 InstancedMesh 合并渲染，无单实例交互 */
  isDecorative: boolean
  currentVersion: { id: number; version: string } | null
  instanceCount: number
  createdAt: string
}

/** 元模型版本 */
export interface MetaModelVersion {
  id: number
  metaModelId: number
  version: string
  filePath: string
  fileSize: number | null
  isCurrent: boolean
  createdAt: string
  /** ⚠️ 内部 ModelVersion id：**不是** mesh 列表入参（列表按**模型 id**取）；详情/列表接口当前不返回它 */
  modelVersionId: number | null
  /** 内部**模型 id**（`MetaModelVersion.modelVersionId → ModelVersion.modelId`；详情 `currentVersion` 由后端解析暴露，列表版本项不含 ⇒ 可选）；无内部模型时 null */
  modelId?: number | null
}

/** 元模型实例（带关联的 Tag） */
export interface MetaModelInstance {
  id: number
  metaModelId: number
  tagId: number
  tag: {
    id: number
    name: string
    tagAncestors?: { id: number; name: string }[]
    referencePoint?: {
      offsetX: number
      offsetY: number
      offsetZ: number
      axis: string | null
    } | null
    /** 实例标签绑定的内部模型（展示用；空数组 = 未绑定） */
    models?: Array<{ id: number; name: string; enabled: boolean }>
  } | null
}

/** 元模型详情 */
export interface MetaModelDetail {
  id: number
  name: string
  codePrefix?: string | null
  /** 装配业务编码前缀（批量建装配自动编号；空 = 未配置 ⇒ 不生成码，不猜码）——AC-12 */
  /** @deprecated 历史只读字段，不参与装配发号。 */
  readonly assemblyCodePrefix?: string | null
  /** 装配编码序号位数（`LND-001` ⇒ 3）——AC-12 */
  /** @deprecated 历史只读字段。 */
  readonly assemblyCodePadding?: number
  /** 纯装饰构件：大屏用 InstancedMesh 合并渲染，无单实例交互 */
  isDecorative: boolean
  createdAt: string
  currentVersion: MetaModelVersion | null
  versions: MetaModelVersion[]
  instances: MetaModelInstance[]
}

/** 单个创建实例请求 */
export interface CreateInstanceDto {
  tagName: string
}

/** 单个创建实例结果 */
export interface CreateInstanceResult {
  instanceId: number
  tagId: number
  tagName: string
}

/** 批量创建实例请求 */
export interface BatchCreateInstanceDto {
  prefix: string
  startNum: number
  count: number
}

/** 批量创建实例结果 */
export interface BatchCreateInstanceResult {
  created: Array<{ code: string; tagId: number; tagName: string }>
  count: number
}

/** presign 上传请求 */
export interface PresignUploadDto {
  fileName: string
  fileSize: number
  version?: string
}

/** presign 上传结果 */
export interface PresignUploadResult {
  id: number
  version: string
  uploadUrl: string
  objectKey: string
}

/**
 * 线性弯曲逐段曲线采样（服务端下发，方案 §4.1/§3.4；(b) 顶点弯曲的输入通道）。
 * 服务端同名声明见 `dsh-plugin/src/features/meta-model/provider.ts`（同形状）。
 * 口径（客户端不得重算，C-052 单一权威）：
 * - `samples` / `tangents` 为**世界坐标**，直接用于顶点映射（不再叠段位姿）；
 * - `length` 已含全局拉伸 k（段长 × k），客户端**不再乘 k**；k 只经 `stretchK` 单独暴露，
 *   供「先拉伸再映射」的段内轴缩放；
 * - `stretchK` = 服务端 `BendRuntimeResult.stretchK`（= 曲线弧长 / 段链总长），
 *   与段长诊断量 `SegmentLengthInfo.stretch`（= 段长 / 构件几何跨度）不是一回事。
 */
export interface LinearBendCurveDto {
  /** 该实例所属段标签 id */
  segTagId: number
  /** 该段沿曲线的弧长（已含 k） */
  length: number
  /** 段头端沿曲线的累计弧长 */
  s0: number
  /** 曲线采样点（首点 = 段头端，末点 = 段尾端），世界坐标 */
  samples: Array<[number, number, number]>
  /** 采样点处单位切线（端面法向），世界坐标 */
  tangents: Array<[number, number, number]>
  /** 全局拉伸系数 k（仅开启 stretchCompensation 且 |k−1| > 1e-6 时给出） */
  stretchK?: number
}

/** 实例标签渲染信息（大屏用） */
export interface InstanceTagRenderInfo {
  instanceId: number
  tagId: number
  tagName: string
  /** 实例身份 = 内部**模型 id**（实例标签绑定 `Model.id`；2026-10-12 P3 契约改名，旧键 modelVersionId 退役） */
  modelId: number | null
  metaModelId: number // 用于分组，同组实例共享 GLB 文件
  metaModelName: string
  /** 纯装饰构件：大屏用 InstancedMesh 合并渲染 */
  isDecorative: boolean
  version: string // 元模型当前版本号
  referencePoint: {
    offsetX: number
    offsetY: number
    offsetZ: number
    axis: string
    rotation: [number, number, number]
  } | null
  /**
   * 线性弯曲层：仅「非装饰实例 + 属于启用中的弯曲组 + 该段被 curve 接管」时下发；
   * 缺失 = 保持刚体摆放（D5 降级）。装饰实例不下发（§4.6 本轮不做装饰顶点弯曲）。
   */
  bend?: LinearBendCurveDto
}

/* =====================================================================
 * G1 统一身份与最小目标解析契约（2026-09-14 冻结，t6）——实例与模块身份面
 * 权威记录：docs/归档/plans/2026-09-14-g1-01-identity-target-contract.md
 * 实例身份 = instanceId：标签 id、MetaModelVersion.id、内部模型 id（modelId）、合批槽位都不是实例身份；
 * 模块身份 = instanceId + moduleKey：moduleKey 在元模型内唯一，改显示名不变。
 * ===================================================================== */

/** 实例身份引用 */
export interface MetaModelInstanceRef {
  instanceId: number
}

/** mesh 引用（实例来源）：持久身份 = instanceId + meshNodeId */
export interface InstanceMeshRef {
  instanceId: number
  meshNodeIds: number[]
}

/** 模块引用：持久身份 = instanceId + moduleKey */
export interface InstanceModuleRef {
  instanceId: number
  moduleKey: string
}

/* =====================================================================
 * U6（2026-10-03 升级批）：模块「按名称选择 Mesh」只读提议
 * （`POST /meta-models/:id/modules/selection-preview`；方案 §5.1/§7.2 路由 #8）。
 * 服务端同名声明见 `dsh-plugin/src/features/meta-model/selectionPreview.ts`（同形纪律）；
 * 词条件语义权威 = 装配域聚合规则 v1（冻结契约 §2.1）：字面匹配（`%`/`_`/`*`/括号按普通字符）、
 * 大小写折叠 = toLowerCase（缺省 false）、excludeAny 排除优先、includeAll AND、includeAny OR。
 * ===================================================================== */

/** 词条件区（与装配域 `AggregationKeywordCondition` 同形） */
export interface ModuleSelectionKeywordCondition {
  operator: 'contains' | 'startsWith' | 'equals'
  /** 至少命中一个词；空数组 = 不附加该正向限制 */
  includeAny: string[]
  /** 同一被匹配名称必须包含全部词；空数组 = 不附加 */
  includeAll: string[]
  /** 命中任一词即排除，优先于正向命中 */
  excludeAny: string[]
  /** 缺省 false */
  caseSensitive?: boolean
}

/** SelectionRule v1（模块 `selectionRule` 字段的版本化 JSON 形状；保存走既有模块写面） */
export interface ModuleSelectionRuleV1 {
  schemaVersion: 1
  keyword: ModuleSelectionKeywordCondition
}

/** selection-preview 请求（rule 省略 ⇒ 用 moduleKey 指向模块已保存 selectionRule 做重解析检查）；
 *  rule 形状 = SelectionRule v1 完整体（服务端严形校验 schemaVersion + keyword） */
export interface ModuleSelectionPreviewRequest {
  rule?: ModuleSelectionRuleV1
  moduleKey?: string
}

/** 候选行（含命中明细与重叠提示） */
export interface ModuleSelectionCandidate {
  meshNodeId: number
  name: string
  matched: boolean
  /** 命中词（初版字段恒为 meshName——单条件区语义） */
  hits: Array<{ field: 'meshName' | 'meshPath'; terms: string[] }>
  /** 该 mesh 已被其他模块声明 ⇒ 提示（不阻止预览；保存时服务端仍强制拒绝重叠） */
  overlapWith?: { moduleKey: string; name: string }
}

/** 模板换版重解析差异（确认后才更新既有映射与 revision；人工项默认保留——不被后台规则覆盖） */
export interface ModuleSelectionReparseDiff {
  /** true ⇒ 建议重新解析：当前模板指纹 ≠ 保存的 selectionSourceFingerprint（或未记录指纹） */
  stale: boolean
  savedFingerprint: string | null
  currentFingerprint: string
  savedMeshNodeIds: number[]
  /** 重新解析仍命中的已保存项 */
  kept: number[]
  /** 规则新命中但未保存（确认后采纳） */
  added: number[]
  /** 已保存、模板中仍在、但不再命中（人工添加/模板改名混杂；确认界面默认保留） */
  removed: number[]
  /** 已保存但当前模板已无此 mesh id（失效映射；建议移除，决定权在用户） */
  missing: number[]
}

/** selection-preview 响应（只读提议；零写入） */
export interface ModuleSelectionPreview {
  readOnly: true
  metaModelId: number
  /** 解析到的内部模型 id；null ⇒ 空候选 + 诊断（不是关键词零命中） */
  templateModelId: number | null
  /** 本次生效的关键词条件（回显，含词条规范化结果） */
  keyword: ModuleSelectionKeywordCondition
  ruleSource: 'request' | 'saved'
  candidates: ModuleSelectionCandidate[]
  matchedMeshNodeIds: number[]
  matchedCount: number
  totalMeshCount: number
  /** 当前模板形状指纹（确认保存时应写入模块 selectionSourceFingerprint） */
  currentFingerprint: string
  reparse: ModuleSelectionReparseDiff | null
  diagnostics: Array<{ code: string; detail: string }>
}
