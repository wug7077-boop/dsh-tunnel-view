/** Assembly 主表（对应 GET /assemblies 返回的单条） */
export interface Assembly {
  id: number
  /**
   * **业务身份 = 模型 id**（见 `ModelIdentityRef`），**不是模型版本 id**。
   * 2026-09-26（TD-014 收口）：`Assembly.modelVersionId` 已迁移为 `modelId`（`Int?` +
   * `onDelete: SetNull`）；行内恒为模型 id，版本只作版本级资源定位，不再作装配的绑定键。
   * **G2 起可空**：未绑定型号的业务对象为 `null`（服务端 201 + `modelId: null`）。
   */
  modelId: number | null
  code: string
  name: string
  type: string // 'device' | 'structure'，来自字典 assembly_type
  deviceType?: string | null // 子分类 key，来自字典 device_type
  dataSourceKey?: string | null
  /**
   * 土建构件分类（字典 `structure_type`：梁板/路面/拱圈…）；`deviceType` 仅设备适用。
   * `GET /assemblies` 实际返回该字段（t2 2026-09-16 实测），工作台对象列表的「分类」列取此值。
   */
  structureType?: string | null
  /**
   * @deprecated G7 R5（t233 / t111 T1–T6）：**只读**。`Assembly.spaceNodeId` 写入面已退役
   * （REST/工具携带该字段一律 410 `assembly-spacenode-write-retired`）；列与读面保留，
   * 新的空间归属走标签树（`Tag.nodeKind = space/group/object` + `parentId`）与装配归属（`Tag.assemblyId`）。
   */
  spaceNodeId?: number | null
  sortOrder: number
  /**
   * 业务对象的**稳定修订**来源（`GET /assemblies` 实际返回）。
   * 对象的失效刷新/并发对比用 `updatedAt`（Tag 侧**没有**修订字段——见 `TAG_QUERY_CAPABILITIES.revision`）；
   * ⚠️ 修订不是身份：对象身份是 `AssemblyIdentityRef.assemblyId`；型号级定位用 `Assembly.modelId`，
   * 版本级资源定位（下载 / 兼容校验）才用 `modelVersionId`。
   */
  updatedAt?: string
  createdAt?: string
  /**
   * 聚合规则创建来源（2026-10-04 读面透出；升级批「来源七列」中的组织性三列）。
   * 旧对象与手动创建为 `null`；`ruleId` 供对象管理「规则生成」统计与创建来源页签消费。
   * `runId` 不在 Assembly 表（执行身份在 Run 行的 operationId），按规则查执行记录走
   * `GET /assemblies/aggregation/runs` 的 ruleId 过滤。
   */
  ruleId?: number | null
  /** 聚合分组键（创建来源附带；组身份 = ruleId + groupKey） */
  groupKey?: string | null
  /** 聚合归属父标签（创建来源附带；仅表示该次聚合归属，不构成第二组织权威） */
  parentTagId?: number | null
  /**
   * 待迁移（G1 契约）：成员身份用 AssemblyMemberRef（assemblyId + memberId）；名称不构成身份。
   * `meshNames` 只表达**旧 mesh 成员**，不等于 G2 混合成员；成员数须另行读取
   * （`GET /assemblies/:id/members`，管理端经 `admin/domains/assemblies` 端口消费），
   * **不得**用 `meshNames.length` 冒充成员数、也不得用 0 冒充「未知」。
   *
   * ⚠️ 2026-09-26（TD-014 收口）：旧 `AssemblyMesh` 的写入面与读取面俱已退役 ⇒ 服务端返回该字段
   * **恒为空数组**（`[]` = 旧表已无写入方，**不是**「该装配没有成员」）。
   */
  meshNames: string[]
  /**
   * G2 成员派生的 mesh 名（服务端由 `AssemblyMember` 的 `modelMeshes` / `instanceMeshes`
   * 的 `meshNodeIds` 展开）：**仅用于展示与按名反查**（大屏选中浮窗的装配归属、成员高亮），
   * 成员持久身份仍是 `assemblyId + memberId`。
   *
   * 消费口径见 `@shared/utils/assemblyMeshNames`：**成员优先、`meshNames` 兜底**——后者恒空
   * （旧表退役）⇒ 实际取值只来自本字段。可选字段（旧响应/旁路实例未重建时缺省）。
   */
  memberMeshNames?: string[]
}

/** 新建 Assembly DTO（对应 POST /assemblies） */
export interface CreateAssemblyDto {
  /** 同次创建重试使用同一操作身份。 */
  operationId: string
  /** 可省略，未绑定型号时响应为 null。传入时须为正整数模型 ID。 */
  modelId?: number
  type: string
  structureType?: string | null
  deviceType?: string | null
  name: string
  dataSourceKey?: string | null
  sortOrder?: number
}

/** 更新 Assembly DTO（对应 PUT /assemblies/:id） */
export interface UpdateAssemblyDto {
  structureType?: string | null
  name?: string
  deviceType?: string | null
  dataSourceKey?: string | null
  sortOrder?: number
}

/* ⛔ 升版继承（`inherit`）类型已于 2026-09-26（TD-014 收口）退役删除：
 * `InheritCreatedItem` / `OrphanInfo` / `UnassignedInfo` / `InheritResponse` / `InheritDto`
 * —— 服务端工具 `tw_assembly_inherit` 与路由 `/model-versions/:id/assemblies/inherit` 已删，
 * 实例类成员跨版本稳定、不需要继承。 */

/* =====================================================================
 * G1 统一身份与最小目标解析契约（2026-09-14 冻结，t6）
 * 权威记录：docs/归档/plans/2026-09-14-g1-01-identity-target-contract.md
 * 五类引用中「模型身份 / mesh 引用（模型来源）/ 成员引用」在此声明；
 * 「实例身份 / mesh 引用（实例来源）/ 模块引用」见 meta-model.ts；
 * 统一目标联合、解析诊断与挂载句柄映射见 scene-container.ts。
 * 消费方（资源 / 联动 / 显隐 / 动画 / 组织）一律读本契约，禁止各自维护第二套身份映射。
 * ===================================================================== */

/** 模型身份引用：业务身份 = modelId。modelVersionId 只用于版本级资源定位（下载 / 兼容校验），不是身份 */
export interface ModelIdentityRef {
  modelId: number
}

/** mesh 引用（模型来源）：持久身份 = modelId + meshNodeId；禁止用 meshKey、mesh 名称或序号代替 */
export interface ModelMeshRef {
  modelId: number
  meshNodeIds: number[]
}

/** 业务对象身份引用（Assembly）：业务上下文与筛选入口，不参与持久几何身份 */
export interface AssemblyIdentityRef {
  assemblyId: number
}

/** 成员引用：持久身份 = assemblyId + memberId。memberId 服务端生成且稳定，不按成员顺序或名称推断 */
export interface AssemblyMemberRef {
  assemblyId: number
  memberId: string
}

/** G2 Assembly 成员只读 DTO（与 `/assemblies/:id/members` 的 records 行对齐）。 */
export type AssemblyMemberRecord =
  | (AssemblyMemberRecordBase & { kind: 'modelMeshes'; modelId: number; meshNodeIds: number[] })
  | (AssemblyMemberRecordBase & { kind: 'instance'; instanceId: number })
  | (AssemblyMemberRecordBase & {
      kind: 'instanceMeshes'
      instanceId: number
      meshNodeIds: number[]
    })
  | (AssemblyMemberRecordBase & { kind: 'instanceModule'; instanceId: number; moduleKey: string })

interface AssemblyMemberRecordBase {
  memberId: string
  role: 'primary' | 'accessory'
  sortOrder: number
}

/* =====================================================================
 * I-02（2026-09-18）：模板驱动批量聚合 —— 缺件校验读面 + 批量建装配预览/提交
 * 服务端实现：`dsh-plugin/src/features/assemblies/{completeness,batchAssemble}.ts`
 * 稳定原因码/状态码与服务端**同码**（消费方按码判定，不解析文案）。
 * ===================================================================== */

/** 缺件校验诊断码（模板/实例 mesh 行缺失 ⇒ `not-evaluable`，绝不当作齐全） */
export interface CompletenessDiagnostic {
  code: string
  at?: string
  detail?: string
}

export interface CompletenessModuleDiagnosis {
  moduleKey: string
  present: number
  missing: string[]
}

export interface CompletenessInstanceResult {
  instanceId: number
  tagId: number
  status: 'complete' | 'incomplete' | 'not-evaluable'
  matchMode: 'exact' | 'degraded'
  modules: CompletenessModuleDiagnosis[]
  unmapped: string[]
  diagnostics: CompletenessDiagnostic[]
}

export interface AssemblyCompletenessReport {
  readOnly: true
  metaModelId: number
  template: { moduleCount: number; meshCount: number; meshRowsAvailable: boolean }
  results: CompletenessInstanceResult[]
}

/** 类型配置是装配编码前缀的唯一权威；六位序号由服务端生成。 */
export interface AssemblyCodePolicy {
  id: number
  assemblyTypeKey: string
  subtypeKey: string
  prefix: string
  enabled: boolean
  revision: number
}
export type AssemblyCodePolicyInput = Pick<
  AssemblyCodePolicy,
  'assemblyTypeKey' | 'subtypeKey' | 'prefix'
> & { enabled?: boolean }
export interface AssemblyCodePolicyPatch {
  expectedRevision: number
  prefix?: string
  enabled?: boolean
}
export type CreateAssemblyResult = Assembly & {
  operationId: string
  replayed: boolean
  deleted: boolean
}
