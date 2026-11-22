/**
 * 场景容器共享类型（2026-08-27，M2 核心域；与后端 twin-feature-scene-container 对齐）。
 * 容器定义 = 引用型：assetRefs/feature binding（presetId/override），不复制模型主数据或预设内容（单一权威）。
 * 2026-08-28 全平台取消 L0/L1/L2 层级概念：level 为任意用户自定义字符串（场景完全容器化），
 * 不再有 SceneLevel 收窄类型。
 * 2026-09-04 P0-1（场景容器模板化）：既有 SceneContainerDefinition 升级为**模板**定义
 * （templateKind/views/subjectScope 落在同一 definition Json 内，延续数据所有权，不新建第二套
 * 资产目录）；旧配置（无 templateKind）按 full-line 模板迁移，不猜测业务粒度（整改方案 §2/§8）。
 * 权威方案：docs/归档/plans/2026-09-04-scene-container-template-layout-linkage-remediation-plan.md
 */

import type {
  AssemblyIdentityRef,
  AssemblyMemberRef,
  ModelIdentityRef,
  ModelMeshRef,
} from './assembly'
import type { InstanceMeshRef, InstanceModuleRef, MetaModelInstanceRef } from './meta-model'
import type { DeepPartial, SceneEnvironmentConfig } from './scene-environment'
import type { TargetKind } from './target-locator'

/** 功能域绑定（M6 各域统一形态；M2 阶段 terrrainBend 已就绪，其余随 M4/M6 启用） */
export interface SceneFeatureBinding {
  presetId?: string | null
  override?: Record<string, unknown>
}

/**
 * 环境绑定（2026-10-13 环境预设方案 §2.2：`definition.features.environment`）：
 *  - `presetId` 必须为已存在的环境预设 id（悬空 id 由写口拒绝，运行时故障可见诊断）；
 *    绑定只能选环境预设，不能选植被层/材质预设；解绑删除本字段，不删除预设；
 *  - `override` 为局部覆盖（DeepPartial）：对象逐字段、数组整体替换、false/0 有效、
 *    null 仅限契约允许为空的字段；「恢复跟随预设」= 移除对应叶字段，禁止把整个生效配置
 *    复制进 override；
 *  - override 不得改 schemaVersion、不得携带 byContainerId（保存边界由共享 validator 拒绝）。
 */
export interface SceneEnvironmentBinding {
  presetId: string
  override?: DeepPartial<Omit<SceneEnvironmentConfig, 'schemaVersion'>>
}

/** 容器功能绑定集合（Task 1 白名单：容器级不设 SeedThree 第二权威；
 *  2026-08-31 方案 §4.0：交互五域 cameraPosition/tour/markers/locate/transition 加入白名单
 *  （zoom 域已删 2026-09-07 D1-1）
 *  （Phase A 类型先行；Phase B 各域后端落地），binding 字段存在即激活（判据见
 *  scene-runtime/container/sceneInteractions.ts）） */
export interface SceneContainerFeatures {
  presentation?: SceneFeatureBinding
  /** 环境绑定（2026-10-13 环境预设方案：环境预设 + 本字段共同构成环境唯一权威） */
  environment?: SceneEnvironmentBinding
  /** @deprecated 地形弯曲已迁移到独立 terrain-bend 规则目录（B1 2026-09-07），仅保留用于读取旧容器 JSON。 */
  terrainBend?: SceneFeatureBinding
  bloom?: SceneFeatureBinding
  /** @deprecated 相机钳制已迁移到独立 camera-clamp 规则目录，仅保留用于读取旧容器 JSON。 */
  cameraClamp?: SceneFeatureBinding
  seedthree?: SceneFeatureBinding
  /** @deprecated 相机位资产已迁移到 camera-position 规则目录（Phase 2d 2026-09-07），容器不再写——仅迁移期读取 */
  cameraPosition?: SceneFeatureBinding
  /** @deprecated 巡游已迁移到 camera-tour 规则目录（Phase 2d 2026-09-07），容器不再写——仅迁移期读取 */
  tour?: SceneFeatureBinding
  /** @deprecated 单体标尺已迁移到 segment-markers 规则目录（Phase 2d 2026-09-07），容器不再写——仅迁移期读取 */
  markers?: SceneFeatureBinding
  /** @deprecated 段内定位已迁移到 segment-locate 规则目录（Phase 2d 2026-09-07），容器不再写——仅迁移期读取 */
  locate?: SceneFeatureBinding
  /** @deprecated 场景切换动画已迁移到 scene-transition 规则目录（Phase 2d 2026-09-07），容器不再写——仅迁移期读取 */
  transition?: SceneFeatureBinding
}

/** 资产引用（模型/模型版本；Task 1：稳定 refId + 版本策略 + 角色 + 容器内整模型可见性） */
export interface ContainerModelRef {
  /** 稳定引用 id（容器内唯一；同一模型可多 refId 引用） */
  refId?: string
  modelId?: number
  modelVersionId?: number
  versionPolicy?: 'current' | 'pinned'
  role?: 'terrain' | 'main' | 'annotation' | string
  visible?: boolean
}

/**
 * 标签组引用（2026-08-30 方案 docs/归档/plans/2026-08-30-container-tagrefs-plan.md）：
 * 容器以「标签组」组织模型——解析时按标签 → 模型动态展开、取当前版本，标签变动容器自动跟随。
 * 与 modelRefs（显式引用）并存可混合；实例/装饰模型仍走 metaModelRefs。
 */
export interface ContainerTagRef {
  /** 引用标签 id 列表（多选；解析时取这些标签下模型的并集、去重） */
  tagIds: number[]
  /** 是否递归子标签（默认 true：父标签 = 整个子树；false 仅标签直接名下的模型） */
  recursive?: boolean
  /** 标签规则组的稳定 ID；v2 具体模型覆盖键由 tagModelRefId(refId, modelId) 派生。 */
  refId?: string
  role?: 'terrain' | 'main' | 'annotation' | string
  visible?: boolean
}

/** 容器级 Mesh 覆盖（Task 1：以 modelRefId + meshNodeId 为键；meshKey 仅诊断；I/O 匹配不用 Mesh 名） */
export interface ContainerMeshOverride {
  modelRefId: string
  meshNodeId: number
  /** 由 modelVersionId + nodePath 派生的稳定键（可读诊断；版本固定时校验） */
  meshKey?: string
  visible?: boolean
  pickable?: boolean
  hoverEnabled?: boolean
  hoverPresetId?: string | null
  interaction?: { semanticId?: string; linkageEnabled?: boolean }
}

/**
 * 容器级**取景覆盖**（`definition.focus`；`I-02`，方案包 `focus-framing-size-aware` 设计 §4.2）。
 *
 * 语义（与服务端 `dsh-plugin/src/features/scene-container/validate.ts` 的 `SceneFocusOverride` 同名同形）：
 * - 覆盖是**部分**的：未出现的键 ⇒ 回落部署级 `Config.focus`（服务端 target-locator 域的值面）；
 * - **新键独立取用**：只覆盖 `directViewThreshold` 不影响 `distance` 的来源标注 `distanceSource`；
 * - 参数域（设计 `INV-04`，服务端保存时校验、前端即时校验同规则）：
 *   `sizeFactor > 0`、`forwardOffset ≥ 0`、`lift ≥ 0`、`directViewThreshold > minStandoff ≥ 0`、`distance > 0`；
 * - `minStandoff = 0` 属**合法**取值，语义 = 关闭防贴脸（管理端须显式提示，不静默允许）。
 * - `distance` 的 `mileage` 键属**同档别名**：值面按 `segment` 档取用（既有口径，见 `mileage` 行提示）。
 */
export interface SceneFocusOverride {
  /** 距离（米；数字 = 统一固定距离，对象 = 按目标种类分别设置，留空项 = 不覆盖） */
  distance?: number | Partial<Record<TargetKind, number>>
  /** 注视点前推（米） */
  forwardOffset?: number
  /** 抬升（米） */
  lift?: number
  /** 尺寸系数（倍；仅「跟随尺寸」距离模式使用） */
  sizeFactor?: number
  /** 正视/纵深分界（米） */
  directViewThreshold?: number
  /** 正视分支最小站位（米；0 = 关闭防贴脸，合法） */
  minStandoff?: number
}

/** 容器资产引用（assetRefs）的 mesh 引用条目：逐名白名单形态（meshKey 精确键） */
export interface SceneContainerMeshKeyRef {
  modelId?: number
  modelRef?: string
  /** 逐名条目：目标 mesh 的持久键（与 meshPattern 二选一；沿 MeshNode.nodePath 权威口径） */
  meshKey: string
  role?: string
  /** role 仅标注角色；缺省保持既有精确显示范围语义。 */
  scope?: 'role'
}

/**
 * meshRefs 前缀模式条目（meshrefs-dynamic-scope 批任务 01，2026-10-19）：
 * 声明「某模型中所有 `meshPattern` 字面前缀的块」（归一化后 `nodePath.startsWith`），
 * 装配期前端按**当前权威目录**实时求值命中集（0 匹配 ⇒ 装配显式失败 `mesh-pattern-empty`）；
 * 求值结果不落库、目录换代（改名/新增/淘汰）自动适应。与 `meshKey` 二选一（同给保存面 400）。
 */
export interface SceneContainerMeshPatternRef {
  modelId?: number
  modelRef?: string
  /** 字面前缀（非 glob/正则；合法字符集见 scene-container/validate.ts 保存面校验） */
  meshPattern: string
  role?: string
  scope: 'pattern'
}

/** 容器 definition.assetRefs.meshRefs 条目（逐名白名单 / 前缀模式并存，二选一判别） */
export type SceneContainerMeshRef = SceneContainerMeshKeyRef | SceneContainerMeshPatternRef

/** 容器定义（definition Json 的强类型面；metadata 保留未知字段）
 *  P0-1（2026-09-04）：本定义**语义升级为场景容器模板**——持久化定义表达「某类场景如何解析
 *  资产、能力和视角」，不再表达某个屏幕实例。运行时屏幕挂载的是 SceneContainerInstanceSpec
 *  解析出的实例（见 scene-runtime/container/SceneContainerRuntime.ts SceneContainerInstanceRuntime），
 *  不是复制一行数据库容器记录。
 */
export interface SceneContainerDefinition {
  /** 缺省/1保留旧引用语义；2把标签规则组ID与具体模型引用ID分开。 */
  assetRefFormatVersion?: 1 | 2
  /** 模板分类（P0-1）：full-line/single/segment/component；缺省 = 旧配置，视作 full-line 模板 */
  templateKind?: SceneTemplateKind
  /** 命名视角（P0-1）：可用视角序列；实例规格以 viewId 引用。旧配置无 views → 空数组（运行时用容器默认视角） */
  views?: SceneView[]
  /** 主体范围/主体类型约束（P0-1）：
   *  - full-line：subject 恒为 null（全线模板不绑定业务主体，展示全部）；
   *  - single：一个独立工程实体（一条隧道/桥梁/道路）；
   *  - segment：单项内的局部段落（subject 缺省时收窄到分段主体）；
   *  - component：单个设备/构件（subject 缺省时允许任意 component 主体）。
   *  缺省 = 无约束（迁移兼容：旧容器无 templateKind 时不限制）。 */
  subjectScope?: SceneSubjectScope
  assetRefs?: {
    modelRefs?: ContainerModelRef[]
    /** 标签组引用（推荐方式；与 modelRefs 并集解析） */
    tagRefs?: ContainerTagRef[]
    meshRefs?: SceneContainerMeshRef[]
    metaModelRefs?: Array<{
      metaModelId?: number
      instanceId?: number
      bindingPolicy?: 'current' | 'pinned'
    }>
  }
  /** Task 1：容器级 Mesh 覆盖（仅显示/拾取/hover/交互；材质与 SeedThree 不在此——等 runtime 隔离） */
  meshOverrides?: ContainerMeshOverride[]
  features?: SceneContainerFeatures
  /**
   * 容器级**取景覆盖**（`I-02`；取景参数值面，见 {@link SceneFocusOverride}）。
   * ⚠️ 本键**不在模板投影面之内**（`mergeTemplateToDefinition` 的权威字段只有
   * `templateKind`/`views`/`subjectScope`/`assetRefs`/`features`）⇒ 模板字段写入时**必须原样保留**
   * （`AC-08`；`mergeTemplateToDefinition` 以既有定义为基底，本键天然保留）。
   */
  focus?: SceneFocusOverride
  linkage?: {
    sourceId?: string
    comboId?: string
  }
  viewport?: {
    preferredMode?: 'single' | 'split' | 'page'
    cameraGroupId?: string
  }
  metadata?: Record<string, unknown>
}

/** 场景容器记录（对应后端 SceneContainerRecord） */
export interface SceneContainerRecord {
  id: string
  level: string
  name: string
  enabled: boolean
  definition: SceneContainerDefinition
  revision: number
  createdAt: string
  updatedAt: string
}

/** 首次激活容器配置（2026-09-03：进入场景自动激活的容器；null = 未配置按顺序激活第一个启用容器） */
export interface DefaultSceneContainerRecord {
  containerId: string | null
}

/* =====================================================================
 * P0-1 场景容器模板化与主体解析类型（2026-09-04）
 * 权威方案：docs/归档/plans/2026-09-04-scene-container-template-layout-linkage-remediation-plan.md
 * 语义约定：
 *  - 模板（SceneContainerTemplate）是**持久化定义**，实例规格（SceneContainerInstanceSpec）
 *    是**运行时描述**；不同 slot 的实例彼此独立。
 *  - 主体解析（SceneSubjectResolver）只依赖显式业务关系（标签/元模型实例/装配/资源元数据），
 *    禁止用 L0/L1/L2 或 overview/detail 推断主体层级。
 *  - 本批只定义类型、接口与归一化纯函数，不实现 scene-layout / 分页 / 分屏 UI / 两类联动。
 * ===================================================================== */

/** 模板分类（整改方案 §2 固定四类；不新增、不重命名） */
export type SceneTemplateKind = 'full-line' | 'single' | 'segment' | 'component'

/** 主体类型（full-line 模板无主体，故排除；kind 与模板分类一位对齐） */
export type SceneSubjectKind = Exclude<SceneTemplateKind, 'full-line'>

/** 标准化主体：kind = 主体在业务拓扑中的身份层次；id 为对应业务实体稳定 id；
 *  parentIds = 沿父链的业务祖先 id（如 component 的 parentIds 含所属 segment/single）。 */
export interface SceneSubject {
  kind: SceneSubjectKind
  id: string
  parentIds: string[]
  /**
   * G1 契约身份入口（2026-09-14 冻结）：`{ kind: 'space', tagId }` 或业务实体（model / instance / assembly）。
   * 判定规则（与 `id` 的一致性，冻结记录 §1.1，裁决 3 补强）：
   *  - `id` 规范形态 = 十进制非负整数字符串（`/^(0|[1-9]\d*)$/`），值为该 ref 实体的数字身份投影；
   *    ref 存在时身份**以 ref 为准**，`id` 只是同一身份的字符串投影（不是第二套映射）；
   *  - 非规范形态 → `invalid`（reason `subject-id-not-canonical`）；`Number(id)` 与 ref 数字身份不等 → `invalid`（`subject-ref-id-mismatch`）；
   *  - 判定所需权威源不可得 → `incomplete`（`subject-ref-unverifiable`），不得降级猜测；G1 不得以「判定尚未实现」冒充该态；
   *  - `ref` 缺省 = 旧口径（`id` = 标签 id 字符串，space 轴）；`parentIds` 始终是标签链派生的兼容投影，不参与判定。
   */
  ref?: SceneEntityRef
}

/** 命名视角（模板内可用视角；viewId 稳定、可读） */
export interface SceneView {
  id: string
  name: string
  camera: {
    position: [number, number, number]
    target: [number, number, number]
    fov?: number
  }
}

/** 主体范围/主体类型约束（模板可配置；缺省 = 无约束） */
export interface SceneSubjectScope {
  /** 允许的主体类型（如 single 模板只允许 single 主体；空/缺省 = 不限制） */
  kinds?: SceneSubjectKind[]
  /** 允许的主体 id（如 single 模板绑定到指定隧道；空/缺省 = 不限制） */
  ids?: string[]
}

/** 场景容器模板（模板定义面：文件/资产选择规则 + 视角 + 主体约束；资产目录沿用 definition 不复制） */
export interface SceneContainerTemplate {
  id: string
  name: string
  kind: SceneTemplateKind
  /** 资产或模型选择规则（沿用 definition.assetRefs 语义；见 SceneContainerDefinition） */
  assetSelector: unknown
  /** 命名视角（可用视角；viewId 引用） */
  views: SceneView[]
  /** 主体范围或主体类型约束（full-line 恒为 null；其余缺省 = 无约束） */
  subjectScope?: SceneSubjectScope | null
  /** 能力绑定（features 语义沿用 definition.features） */
  featureBindings: object
  /** 新建模板使用 v2；旧模板缺省按 v1 读取，编辑时保留原格式直到显式升级。 */
  assetRefFormatVersion?: 1 | 2
  /** 模板外部 definition 的网格覆盖值面；参与资产格式升级和原子保存。 */
  meshOverrides?: ContainerMeshOverride[]
}

/** 模板分类判定（未知/缺失 templateKind → full-line：旧配置平滑迁移，不猜测业务粒度） */
export function templateKindOf(
  definition: Pick<SceneContainerDefinition, 'templateKind'> | null | undefined,
): SceneTemplateKind {
  const kind = definition?.templateKind
  return kind === 'single' || kind === 'segment' || kind === 'component' ? kind : 'full-line'
}

/**
 * 模板是否接受某主体。
 *
 * **空主体（`null`）= 不额外收窄，按容器全集显示**（2026-09-23 D-3「空格子先显示容器全集」）：
 * 对**所有**模板类型都合法——工厂/解析侧本来就以 `if (spec.subject)` 判定是否收窄，空主体即全集，
 * 与模板类型无关（full-line 之外的类型同样成立）。非空主体仍须与模板类型一致，并受 `subjectScope`
 * 约束（不猜测、不回退）。判据是「有没有主体」，不是「模板叫什么」。
 */
export function templateAcceptsSubject(
  template: Pick<SceneContainerTemplate, 'kind' | 'subjectScope'>,
  subject: SceneSubject | null,
): boolean {
  if (subject == null) return true
  if (template.kind === 'full-line') return false
  if (subject.kind !== template.kind) return false
  const scope = template.subjectScope
  if (!scope) return true
  if (scope.kinds && scope.kinds.length > 0 && !scope.kinds.includes(subject.kind)) return false
  if (scope.ids && scope.ids.length > 0 && !scope.ids.includes(subject.id)) return false
  return true
}

/** 旧容器定义 → 模板视角（旧配置无 templateKind：迁移为 full-line 模板；已带模板字段的容器原样保留，幂等不破坏场景） */
export function migrateLegacyContainerToTemplate(
  record: SceneContainerRecord,
): SceneContainerTemplate {
  const def = (record.definition ?? {}) as SceneContainerDefinition
  return {
    id: record.id,
    name: record.name,
    kind: templateKindOf(def),
    assetSelector: def.assetRefs ?? {},
    views: def.views ?? [],
    subjectScope: def.subjectScope ?? null,
    featureBindings: def.features ?? {},
    assetRefFormatVersion: def.assetRefFormatVersion,
    meshOverrides: def.meshOverrides,
  }
}

/**
 * 实例级 mesh 引用（2026-10-02 构件分屏颗粒度批二：联动落位按档收窄）：
 * `nodePaths` 为 `MeshNode.nodePath` 形态（与 `meshRefs.meshKey` / `meshCanonicalPath`
 * 同一权威口径），渲染侧经权威目录解析为持久 `meshNodeId` 后收窄显示范围。
 * 运行时描述（点击时刻组装），**不落库**。
 */
export interface SceneInstanceMeshRef {
  modelId: number
  nodePaths: string[]
}

/**
 * 运行时实例规格（后续场景布局与联动的**唯一输入**）：
 *  - templateId：引用持久化模板；
 *  - subject：由 SceneSubjectResolver 输出的某个主体（full-line 模板恒 null）；
 *  - viewId：模板内命名视角；
 *  - slotId：任意命名（如 screen-a；本批只定义字段，不实现布局）；
 *  - meshRefs（可选，2026-10-02 批二）：**显式精确显示范围**——存在时格子显示范围以本
 *    引用为准（object 档 = 装配成员网格并集 / mesh 档 = 被点网格；member 档缺省 =
 *    既有主体收窄语义）。
 * 约定：本规格是运行时描述，不落库为新资产目录；同 layout 中两个 slot 不得绑定相同的
 * 「模板 + subject」实例规格（保存时拒绝重复，后端校验留待 scene-layout 域）。
 */
export interface SceneContainerInstanceSpec {
  templateId: string
  subject: SceneSubject | null
  viewId: string
  slotId: string
  /** 实例级精确显示范围（联动落位按档收窄；缺省 = 既有主体收窄语义） */
  meshRefs?: SceneInstanceMeshRef[]
}

/**
 * 规则归属键（地形/orbit/camera-clamp 等能力域未来消费实例上下文用）：
 *  - 本批只定义类型与纯函数，不改造地形 B1 / Orbit 运行时（整改方案 §5）；
 *  - 推荐规则归属：默认按 templateId 生效；未来可增加「templateId + subject」局部覆盖。
 *    slot 只隔离运行时状态（方案 §6：相机/选中/效果按 slot 隔离），**不复制规则配置**——
 *    因此 slotId **不参与**规则归属键（同模板+主体在不同 slot 共享同一份规则）。
 *  - 禁止再把 L0/L1 当规则归属依据。
 */
export interface SceneRuleOwnershipKey {
  templateId: string
  /** 局部覆盖主体（null = 模板级规则） */
  subject: SceneSubject | null
}

/**
 * 实例规格唯一键：方案 §4「同一 layout 中两个 slot 不得绑定相同的『模板 + subject』实例规格」。
 *  - 只按 templateId + subject 判定重复（**不含 viewId**——换视角不改变实例身份，不应占两个 slot）；
 *  - 不含 slotId（slot 隔离的是运行时状态，不是实例身份）；
 *  - 本键同时作资源缓存共享键基础（同键实例共享同一份只读资产）。
 */
export function instanceSpecKey(
  spec: Pick<SceneContainerInstanceSpec, 'templateId' | 'subject'>,
): string {
  const subj = spec.subject
  return `${spec.templateId}|${subj ? `${subj.kind}:${subj.id}` : 'full'}`
}

/** 规则归属键（默认 templateId → subject 局部覆盖；不含 slot——slot 隔离运行时状态不复制规则；禁止 L0/L1 参与） */
export function ruleOwnershipKey(owner: SceneRuleOwnershipKey): string {
  const subj = owner.subject
  return `${owner.templateId}|${subj ? `${subj.kind}:${subj.id}` : 'full'}`
}

/** 规范化 owner 入参（前端工具/表单/迁移共用；非法 → null 由调用方按其语义回退，不静默抛错） */
export function normalizeOwner(value: unknown): SceneRuleOwnershipKey | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.templateId !== 'string' || !v.templateId.trim()) return null
  const subjRaw = v.subject
  if (subjRaw == null) return { templateId: v.templateId.trim(), subject: null }
  if (typeof subjRaw !== 'object' || Array.isArray(subjRaw)) return null
  const subj = subjRaw as Record<string, unknown>
  if (typeof subj.kind !== 'string' || typeof subj.id !== 'string' || !subj.id.trim()) return null
  return {
    templateId: v.templateId.trim(),
    subject: {
      kind: subj.kind as SceneSubject['kind'],
      id: subj.id.trim(),
      parentIds: Array.isArray(subj.parentIds)
        ? subj.parentIds.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [],
    },
  }
}

/** 从旧 containerId（单键时代迁移读源）构造模板级 owner；containerId 即模板 id（M2 语义） */
export function ownerFromContainerId(containerId: string): SceneRuleOwnershipKey | null {
  const id = typeof containerId === 'string' ? containerId.trim() : ''
  return id ? { templateId: id, subject: null } : null
}

/**
 * 规则公共壳解析（Phase 1a）：按 owner 解析规则，优先级 精确（templateId+subject）→ 模板级（subject:null）
 * → none；兼容旧 containerId 规则（migration-only：视作模板级）。keyOf 由调用域提供（owner 或 containerId
 * 归一为规则归属键字符串）。纯函数、零 React 依赖、可测（C-019）。
 */
export function resolveRuleByOwner<T extends { enabled: boolean }>(
  rules: T[] | undefined | null,
  owner: SceneRuleOwnershipKey | null | undefined,
  keyOf: (rule: T) => string | null,
): T | null {
  if (!owner || !rules?.length) return null
  const exact = owner.subject
    ? `${owner.templateId}|${owner.subject.kind}:${owner.subject.id}`
    : null
  const templateKey = ruleOwnershipKey({ templateId: owner.templateId, subject: null })
  let exactHit: T | null = null
  let templateHit: T | null = null
  for (const rule of rules) {
    if (!rule.enabled) continue
    const k = keyOf(rule)
    if (!k) continue
    if (exact !== null && k === exact) {
      if (exactHit) return null // 同 owner 多命中 = 数据不一致 → none（不猜测）
      exactHit = rule
    } else if (k === templateKey) {
      if (templateHit) return null
      templateHit = rule
    }
  }
  return exactHit ?? templateHit
}

/**
 * 模板投影 → 模板 definition 合并（2026-09-06 模板页管理端方案 §4/§5）：
 *  - 以模板字段为权威写入 templateKind/views/subjectScope/assetRefs/features；
 *  - 模板投影面之外的旧字段（linkage/viewport/metadata/meshOverrides 等）原样保留，不丢字段；
 *  - 返回新对象（不就地修改 existing，供保存草稿与后端请求体复用）。
 */
export function mergeTemplateToDefinition(
  template: SceneContainerTemplate,
  existing: SceneContainerDefinition,
): SceneContainerDefinition {
  const next: SceneContainerDefinition = { ...existing }
  next.templateKind = template.kind
  if (template.views !== undefined) next.views = template.views
  // definition.subjectScope 缺省语义 = 无约束（不含 null）；full-line 模板恒 null → 归一为缺省
  if (template.subjectScope !== undefined) next.subjectScope = template.subjectScope ?? undefined
  if (template.assetSelector !== undefined) {
    next.assetRefs = template.assetSelector as SceneContainerDefinition['assetRefs']
  }
  if (template.assetRefFormatVersion !== undefined) {
    next.assetRefFormatVersion = template.assetRefFormatVersion
  }
  if (template.meshOverrides !== undefined) next.meshOverrides = template.meshOverrides
  if (template.featureBindings !== undefined) {
    next.features = template.featureBindings as SceneContainerDefinition['features']
  }
  return next
}

/* =====================================================================
 * G1 统一身份与最小目标解析契约（2026-09-14 冻结，t6）
 * 权威记录：docs/归档/plans/2026-09-14-g1-01-identity-target-contract.md
 * 本块是「目标引用 → 解析诊断 → 挂载句柄映射」的唯一声明面：
 *  1) 引用是持久业务身份：不含 containerId / slotId / 资源版本 / 合批槽位 / 显示名称；
 *  2) 资源版本与业务身份分离：modelVersionId 只用于版本级资源定位（下载 / 兼容校验）；
 *  3) 诊断可枚举：resolved / invalid / incomplete / not-mounted，无权访问单独返回 unauthorized；
 *  4) 解析结果是共享只读定义面；可变状态只存在于各挂载自己的句柄映射内。
 * 新增或变更形态须走契约变更（owner：设计与契约收口；消费方 data / runtime / admin-ui）。
 * ===================================================================== */

/** 组织空间节点身份（组织域 Tag 权威；G1 不新建第二套空间映射） */
export interface SpaceNodeRef {
  tagId: number
}

/** 业务实体身份联合（主体与目标的共同稳定身份入口）：模型 / 实例 / 业务对象 / 空间节点 */
export type SceneEntityRef =
  | ({ kind: 'model' } & ModelIdentityRef)
  | ({ kind: 'instance' } & MetaModelInstanceRef)
  | ({ kind: 'assembly' } & AssemblyIdentityRef)
  | ({ kind: 'space' } & SpaceNodeRef)

/**
 * 主体 `ref` / `id` 一致性判定的稳定原因码（冻结记录 §1.1；`t8` 断言与 `t14` 实现共用）：
 *  - `subject-id-not-canonical`：`id` 不是十进制非负整数字符串；
 *  - `subject-ref-id-mismatch`：`Number(id)` 与该 ref 实体的数字身份不等；
 *  - `subject-ref-unverifiable`：判定所需权威源不可得（`incomplete`，不得降级猜测）。
 */
export const SUBJECT_ID_NOT_CANONICAL = 'subject-id-not-canonical'
export const SUBJECT_REF_ID_MISMATCH = 'subject-ref-id-mismatch'
export const SUBJECT_REF_UNVERIFIABLE = 'subject-ref-unverifiable'

/**
 * 统一目标引用（解析输入；资源域设计 §3）。五类引用与形态的对应：
 *  - 模型身份：`model`
 *  - 实例身份：`instance`
 *  - mesh 引用：`modelMeshes`（模型来源）/ `instanceMeshes`（实例来源）
 *  - 模块引用：`instanceModule`
 *  - 成员引用：`assemblyMember`
 * 另含 `assembly`（业务对象整体）与 `space`（空间范围入口）两种实体形态。
 */
export type SceneTargetRef =
  | SceneEntityRef
  | ({ kind: 'modelMeshes' } & ModelMeshRef)
  | ({ kind: 'instanceMeshes' } & InstanceMeshRef)
  | ({ kind: 'instanceModule' } & InstanceModuleRef)
  | ({ kind: 'assemblyMember' } & AssemblyMemberRef)

/** 解析诊断：resolved 正常；invalid 引用失效；incomplete 映射不完整；not-mounted 业务目标有效但当前挂载未纳入；unauthorized 无权访问 */
export type SceneTargetDiagnosis =
  'resolved' | 'invalid' | 'incomplete' | 'not-mounted' | 'unauthorized'

/** 单条解析问题：必须定位到具体引用字段，禁止只报「解析失败」 */
export interface SceneTargetIssue {
  diagnosis: Exclude<SceneTargetDiagnosis, 'resolved'>
  /** 问题字段路径，如 'modelMeshes.meshNodeIds[2]'、'instanceModule.moduleKey' */
  at: string
  /** 稳定原因码（管理端与运行时共用；不含未授权对象细节） */
  reason: string
}

/** 规范解析结果（共享只读定义面）：业务身份与资源定位分列，几何集合用持久 mesh 身份 */
export interface ResolvedSceneTarget {
  /** 规范化后的输入引用 */
  ref: SceneTargetRef
  /**
   * 身份级规范键（别名去重 / 定义缓存 / 挂载句柄映射）：**必须**等于 `sceneTargetIdentityKey(this)`，
   * 禁止手写或另立算法（单一算法源）；**解析器、夹具与 mock 产出亦然**（禁止硬写字面量或复制旧键）。
   * 不变式：`key === null` 当且仅当该目标无归属轴（`instanceId` 与 `modelId` 均缺失）；可机检项见冻结记录 §8 第 15 条。
   */
  key: string | null
  /** 可选业务对象身份（Assembly）；场景内容目标没有业务对象 */
  assemblyId?: number
  modelId?: number
  instanceId?: number
  /** 精确 mesh 集合（meshNodeId；非 meshKey、非名称） */
  meshNodeIds: number[]
  moduleKey?: string
  /** 资源定位：与业务身份分开，只用于下载与兼容校验 */
  resourceModelId?: number
  resourceModelVersionId?: number
  /** 源修订：G1 只用已有可观测项（容器 SceneContainer.revision + 既有失效事件，见冻结记录 §4）；缺失则不参与比较 */
  revision?: number
  diagnosis: SceneTargetDiagnosis
  issues: SceneTargetIssue[]
}

/** 场景挂载上下文：容器 + slot；两者都不参与业务身份 */
export interface SceneMountContext {
  containerId: string
  slotId: string
}

/** 挂载句柄：运行期对象引用，禁止写入持久配置或数据库 */
export interface SceneMountHandle {
  /** 身份级规范键 = `ResolvedSceneTarget.key`（即 `sceneTargetIdentityKey(resolved)`）；同一挂载内同一身份键至多一条句柄 */
  targetKey: string
  /** 独立 mesh 句柄（Object3D uuid）；与 instanceSlot 按实际渲染路径择一。合批路径下指组内共享的 InstancedMesh（非逐实例） */
  meshUuid?: string
  /** 合批实例槽位（临时值，不是业务 ID）：单实例定位 = `meshUuid` + `instanceIds.indexOf(instanceId)` + `mountedRevision` */
  instanceSlot?: number
  /** 合批槽位表（A1）：下标 = `instanceSlot`，值为持久实例 id；同一批同一次重建内有序。独立 mesh 路径为 undefined；
   *  **合批路径下必须提供**（否则句柄无法定位单实例，「不沿用旧槽位」不可证伪） */
  instanceIds?: number[]
  /** 批次（组）身份 token（A1）：仅用于同一挂载内识别「同一批」的重建；**不作业务身份、不进身份级键** */
  groupUuid?: string
  /** 建立句柄时生效的修订与资源版本；任一变化或**批次重建**后必须递增或整表替换（不得沿用旧表） */
  mountedRevision: number
  mountedResourceModelVersionId?: number
}

/**
 * 每个场景挂载的目标句柄映射（G1 句柄映射语义）：
 *  1) 资源重载、资源版本切换、实例槽位重排、容器 / slot 切换、修订或既有失效事件变化 → 按身份级键整表重建；
 *  2) 重建不做增量修补，不沿用旧槽位；句柄不进入定义面，也不落库；
 *  3) 同一逻辑目标跨画面共享同一份 ResolvedSceneTarget（只读）；本表按挂载各存一份，
 *     可变状态（显隐 / 动画量 / 材质实例 / 拾取）按挂载隔离，不共享；
 *  4) 句柄只对可定位目标建立：identityKey 为 null（未解析出身份）或诊断为 invalid / not-mounted / unauthorized 时不建句柄。
 */
export interface SceneMountTargetMap {
  context: SceneMountContext
  revision: number
  handles: Record<string, SceneMountHandle>
  /** I-01（诊断上抛）：本次构建的**目标解析诊断直通**（见 `SceneMountTargetIssue`）——
   *  只登记非 `resolved` 目标，`resolved` 目标不占位；**不参与句柄建立**（建句柄规则不变）。 */
  issues: SceneMountTargetIssue[]
}

/**
 * 挂载表内的目标解析诊断（I-01：G1 `ResolvedSceneTarget.issues` **原样直通**）：
 *  - **不新增诊断类别**：`diagnosis` 取值集 = `SceneTargetDiagnosis`，最高优先级仍由
 *    `pickDiagnosis`（targetResolver）单一权威给出；`issues[].at` / `issues[].reason`
 *    逐条透传，**不改写 / 不合并 / 不派生新码**；
 *  - 四态不吞：`invalid` / `incomplete` / `not-mounted` / `unauthorized` 互不替代，
 *    每条目标各带自己的 `diagnosis` 与全部 `issues`；
 *  - `reason` 只用稳定原因码（不含未授权对象细节）⇒ `unauthorized` 不因本通道泄漏对象是否存在；
 *  - 诊断只是**旁路登记**：不进 `handles`，不改变「key 为 null / invalid / not-mounted /
 *    unauthorized 不建句柄」的既有规则。
 */
export interface SceneMountTargetIssue {
  /** 承载该诊断的目标引用（规范化输入；不另立键算法） */
  ref: SceneTargetRef
  /** 身份级键（`null` = 未解析出身份；**仍登记诊断**——不得因无键而吞） */
  targetKey: string | null
  diagnosis: SceneTargetDiagnosis
  issues: SceneTargetIssue[]
}

/** mesh 集合的稳定键：去重 + 升序（引用顺序不构成身份） */
function meshNodeIdKey(meshNodeIds: number[]): string {
  return [...new Set(meshNodeIds)].sort((a, b) => a - b).join(',')
}

/** 输入引用键（回执 / 索引 / 诊断定位）：对输入引用做规范化，**不等于身份级键**；不含 containerId / slotId / 资源版本 / 合批槽位 / 显示名称 */
export function sceneTargetKey(ref: SceneTargetRef): string {
  switch (ref.kind) {
    case 'model':
      return `model:${ref.modelId}`
    case 'modelMeshes':
      return `model:${ref.modelId}#mesh:${meshNodeIdKey(ref.meshNodeIds)}`
    case 'instance':
      return `instance:${ref.instanceId}`
    case 'instanceMeshes':
      return `instance:${ref.instanceId}#mesh:${meshNodeIdKey(ref.meshNodeIds)}`
    case 'instanceModule':
      return `instance:${ref.instanceId}#module:${ref.moduleKey}`
    case 'assembly':
      return `assembly:${ref.assemblyId}`
    case 'assemblyMember':
      return `assembly:${ref.assemblyId}#member:${ref.memberId}`
    case 'space':
      return `space:${ref.tagId}`
  }
  // 联合新增形态而本函数未同步时：编译期报错、运行期显式失败（不静默返回错误键）
  const unhandled: never = ref
  throw new Error(`sceneTargetKey: unknown SceneTargetRef ${JSON.stringify(unhandled)}`)
}

/**
 * 身份级规范键（别名去重 / 定义缓存 / 句柄映射键）：由**解析后**的持久身份派生，
 * 同一逻辑对象的多种输入引用（`instance` 直引与 `assemblyMember` 命中同一实例）在此归一：
 *  - 归属轴：有 `instanceId` 用 `instance:<id>`，否则 `model:<modelId>`；
 *  - 窄化：`moduleKey` → `#module:<key>`；否则 `meshNodeIds` 非空 → `#mesh:<去重升序>`；两者皆无 = 整对象；
 *  - 归属轴缺失（未解析出身份）返回 null：该类结果不参与去重、定义缓存与句柄映射。
 * 不另立算法：本函数是 `ResolvedSceneTarget.key` 的**唯一算法源**（字段值必须等于本函数结果）。
 * 纯度要求（A1）：批次映射（`SceneMountHandle.instanceIds` / `groupUuid`）**不参与**本键——批次不是身份。
 */
export function sceneTargetIdentityKey(
  target: Pick<ResolvedSceneTarget, 'modelId' | 'instanceId' | 'moduleKey' | 'meshNodeIds'>,
): string | null {
  let owner: string | null = null
  if (target.instanceId != null) owner = `instance:${target.instanceId}`
  else if (target.modelId != null) owner = `model:${target.modelId}`
  if (owner == null) return null
  if (target.moduleKey) return `${owner}#module:${target.moduleKey}`
  if (target.meshNodeIds.length > 0) return `${owner}#mesh:${meshNodeIdKey(target.meshNodeIds)}`
  return owner
}

/**
 * 诊断优先级（同一目标多条 issue 时取最高者；`unauthorized` 最优先以免通过诊断泄漏对象是否存在，
 * 见冻结记录 §3）：unauthorized > invalid > not-mounted > incomplete > resolved。
 */
export const SCENE_TARGET_DIAGNOSIS_PRECEDENCE: readonly SceneTargetDiagnosis[] = [
  'unauthorized',
  'invalid',
  'not-mounted',
  'incomplete',
  'resolved',
]

/* =====================================================================
 * AC-14（I-01）标签树权威可用性 + tagRefs 范围显式诊断
 *
 * 背景（不得静默缩小）：`expandTagIds(rootIds, parentById, true)` 在 `parentById` 缺失/为空时
 * **只返回根标签**（`shared/utils/container-tag-refs` 既有语义，本批**不改**——不改 tagRefs 解析语义）。
 * 于是标签树查询一旦失败，父链 map 退化为空 ⇒ tagRefs 命中范围被**静默收窄**为「仅根标签」，
 * 与「标签组本就为空」在数据上不可区分。
 *
 * 本段只补**显式诊断**（复用既有 `missing: { ref, reason }[]` 通道 ⇒ 与其它失败**同形**，
 * 靠 reason 可辨），不做第二套判定的身份/诊断体系：
 *  - 不新增引用类别（只复用既有 `ContainerTagRef`）；
 *  - 不新增诊断类别（不引入新的 diagnosis 取值，不新增端点/字段面）；
 *  - 不改解析语义（命中集合仍由 resolver + expandTagIds 决定）。
 * ===================================================================== */

/** 标签树权威可用性（三态；判定只看**查询状态**，不看标签数量——空标签树是合法结果） */
export type TagTreeAvailability =
  { state: 'ready' } | { state: 'loading' } | { state: 'unavailable'; reason: string }

/** 标签树查询状态（React Query 返回值的**结构化子集**；纯函数入参，本文件不引入 react 依赖） */
export interface TagTreeQueryState {
  isError?: boolean
  error?: unknown
  /** 尚未落定（v5 语义：pending 含首次加载与重取） */
  isPending?: boolean
  isLoading?: boolean
  /** 已成功落定 */
  isSuccess?: boolean
  data?: unknown
}

/** 标签树不可得的稳定原因码前缀（与 `missing[].reason` 同风格；管理端与运行时共用） */
export const TAG_TREE_UNAVAILABLE_REASON = 'tag-tree-unavailable'

/** 错误摘要（只取可读文本；不展开对象细节——诊断不得泄漏对象是否存在） */
function summarizeQueryError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'unknown'
}

/**
 * 由查询状态判定标签树可用性：
 *  - 查询失败 ⇒ `unavailable`（附原因）——**不得**按空标签树继续（AC-14）；
 *  - 已成功且携带标签行数组 ⇒ `ready`（含空数组：合法空树 ≠ 失败）；
 *  - 尚未落定（pending/loading）⇒ `loading`（瞬时态：解析将随标签树就绪重建；不报失败）；
 *  - 已成功但无标签行数组（响应空壳）⇒ `unavailable`；
 *  - 未注入 / 形态不明 ⇒ `loading`（**不凭空报失败**）。
 */
export function describeTagTreeAvailability(
  query: TagTreeQueryState | undefined,
): TagTreeAvailability {
  if (!query) return { state: 'loading' }
  if (query.isError) {
    return {
      state: 'unavailable',
      reason: `${TAG_TREE_UNAVAILABLE_REASON}:${summarizeQueryError(query.error)}`,
    }
  }
  const rows = (query.data as { data?: unknown } | undefined)?.data
  if (Array.isArray(rows)) return { state: 'ready' }
  if (query.isPending === true || query.isLoading === true) return { state: 'loading' }
  if (query.isSuccess === true) {
    return { state: 'unavailable', reason: `${TAG_TREE_UNAVAILABLE_REASON}:no-tag-rows` }
  }
  return { state: 'loading' }
}

/**
 * 标签树不可用时，逐条列出**受影响的** tagRefs 诊断（与既有 `missing` 条目**同形**：
 * 恰为 `{ ref, reason }`，`ref` 是容器定义里那条既有 `ContainerTagRef`）：
 *  - 只对 `recursive !== false` 的 tagRefs 报（`recursive:false` 本就不展开子树 ⇒ 无收窄）；
 *  - 容器未定义 `tagRefs` ⇒ 不受影响，不报；
 *  - 可用性未注入 / `ready` / `loading` ⇒ 不报（不得凭空报失败）。
 * 调用方（Host / assignments / layout slot）把结果并入既有 `missing` 通道 ⇒ 「失败不静默」，
 * 且与「标签组为空（tagIds 缺失）」等同形条目**按 reason 可辨**。
 */
export function tagRefsScopeIssues(
  record: { definition?: unknown } | undefined | null,
  availability: TagTreeAvailability | undefined,
): { ref: ContainerTagRef; reason: string }[] {
  if (!record || availability?.state !== 'unavailable') return []
  const definition = record.definition as SceneContainerDefinition | undefined
  const affected = (definition?.assetRefs?.tagRefs ?? []).filter(ref => ref.recursive !== false)
  return affected.map(ref => ({
    ref,
    reason: `标签组 #${(ref.tagIds ?? []).join(',')} 子树闭包不可判定：标签树不可得（${availability.reason}）；命中范围未递归展开`,
  }))
}

/**
 * 批量解析回执（多个输入引用 → 去重后的目标，供调用方回执与去重核对）：
 *  - `targets` 按身份级键去重，同一身份只出现一次（几何取并集，整对象覆盖子集）；
 *  - `identityKeyByInputKey`：输入引用键（`sceneTargetKey(ref)`）→ 身份级键；未解析成功为 null。
 */
export interface SceneTargetResolutionReceipt {
  targets: ResolvedSceneTarget[]
  identityKeyByInputKey: Record<string, string | null>
}

/* =====================================================================
 * G6 双模式隔离契约（t9 冻结 / t82 实现）
 *
 * 口径：
 *  - 隔离是**临时运行时覆盖**：不改组织/定位/Assembly/mesh 持久事实，不落库，
 *    当前场景（容器）是唯一资产范围上限；
 *  - 两种模式：`preserve-environment`（保留环境查看）只对目标表达"显示"，环境保持；
 *    `target-only`（仅查看目标）对当前容器范围内其余可控目标临时隐藏（补集策略必须可读）；
 *  - 显隐一律经 G5 唯一显隐入口表达，本契约只描述**请求/诊断/会话快照**；
 *  - 合批（InstancedMesh）单实例隔离不支持时必须显式 `unsupported`，**不得用组级 visible 冒充**；
 *  - 本契约同时是管理端（域只依赖 @shared/*）与场景运行时（隔离会话）之间的唯一定义面。
 * ===================================================================== */

/** 隔离模式：保留环境查看 / 仅查看目标 */
export type IsolationMode = 'preserve-environment' | 'target-only'

/** 隔离会话的作用挂载（containerId + slotId；与 G1 挂载上下文同口径，不参与业务身份） */
export interface IsolationMountRef {
  containerId: string
  slotId: string
}

/** 目标选择（稳定选择：身份键 / 持久 mesh / 标签 / 对象组），由运行时按当前目录解析 */
export type IsolationTargetSelection =
  | { type: 'targetKeys'; keys: string[] }
  | { type: 'meshNodeIds'; meshNodeIds: number[] }
  | { type: 'tag'; tagId: number }
  | { type: 'assembly'; assemblyId: number }

/** 范围补集策略（target-only 必需）：范围内其余可控目标临时隐藏，必须有可读说明 */
export interface IsolationComplement {
  policy: 'hide'
  notice: string
}

/** 隔离请求（管理端可读输入 = 运行时唯一隔离输入面） */
export interface IsolationRequest {
  mode: IsolationMode
  mount: IsolationMountRef
  selection: IsolationTargetSelection
  /** 单实例隔离请求（合批目标）：不支持时必须显式 unsupported，禁止用组级 visible 冒充 */
  instanceId?: number
  /** target-only 的补集策略与可读说明 */
  complement?: IsolationComplement
  label?: string
}

/**
 * 隔离诊断码：
 *  - `empty-selection`：选择器为空（未提供目标）；
 *  - `invalid-selection`：输入无法解析为合法选择（逐字段定位）；
 *  - `no-match`：选择器在当前目录无命中（≠ 选择器失效）；
 *  - `out-of-scope`：命中超出当前容器挂载范围（一律剔除，不扩大范围）；
 *  - `unsupported-instanced-single`：合批单实例隔离不支持（需拆实例独立渲染）；
 *  - `unsupported-complement-policy`：补集策略不支持（不得静默降级）；
 *  - `session-disposed`：该挂载的 G5 会话已释放，拒绝写入；
 *  - `target-without-object`：目录命中但无运行期对象（不虚构对象/包围盒）。
 */
export type IsolationDiagnosis =
  | 'empty-selection'
  | 'invalid-selection'
  | 'no-match'
  | 'out-of-scope'
  | 'unsupported-instanced-single'
  | 'unsupported-complement-policy'
  | 'session-disposed'
  | 'target-without-object'

/** 隔离诊断（必须定位到具体字段/目标键，禁止只报"隔离失败"） */
export interface IsolationDiagnostic {
  diagnosis: IsolationDiagnosis
  /** 问题定位：选择器字段路径 / 目标键 / 实例 id */
  at: string
  /** 稳定原因码（管理端与运行时共用） */
  reason: string
  detail?: string
}

/** 隔离会话快照（运行期对象，不落库；供 UI/诊断读取） */
export interface IsolationSessionState {
  sessionId: string
  mount: IsolationMountRef
  mode: IsolationMode
  /** 本次隔离的目标键（G1 身份键） */
  targetKeys: string[]
  /** 本次隔离临时隐藏的键（target-only 补集；preserve-environment 恒为空） */
  hiddenKeys: string[]
  /** 会话修订（每次应用递增） */
  revision: number
  /** 取代次数（同一挂载再次隔离 = 替换而非嵌套） */
  replacements: number
  /** 空结果 / 越界 / 不支持等诊断 */
  diagnostics: IsolationDiagnostic[]
  /** 是否已退出/释放 */
  disposed: boolean
}
