/** WS 事件名常量（前后端共享源） */
import type { SceneObjectIdentity } from '@shared/types/scene-linkage'
import type {
  ObjectGroupControlReceipt,
  ObjectGroupControlRequest,
} from '@shared/types/object-group-control'
import type {
  BatchSceneCommand,
  BatchSceneReceipt,
} from '../../../../dsh-plugin/src/shared/batch-scene-contract'

export const WS_EVENTS = {
  MESH_UPDATED: 'mesh:updated',
  MESH_BINDINGS_UPDATED: 'mesh:bindings-updated',
  /**
   * 模型目录换代（publish-auto-mesh-sync 批 02，方案 §4.2；进程内真名 `twin/model-catalog:updated`
   * 经服务端事件桥 `LEGACY_EVENT_NAMES` 以本别名推送）。载荷 `ModelCatalogUpdatedPayload`。
   * ⚠️ 事件只作**失效提示**：仅 `meshSync === 'synced'` 表示目录已换代，消费方
   * `useWsModelCatalog` 重拉材质绑定写入 meshMaterialMap；`failed`/`unavailable` ⇒
   * 目录未换代，不重拉。
   */
  MODEL_CATALOG_UPDATED: 'model-catalog:updated',
  DEVICE_DATA: 'device:data',
  /** 预留：告警推送（当前 0 消费者，保留声明） */
  ALERT_NEW: 'alert:new',
  /** 管理后台 → 服务端：控制指令 */
  ADMIN_COMMAND: 'admin:command',
  /** 服务端 → 大屏：转发控制指令 */
  DASHBOARD_COMMAND: 'dashboard:command',
  /** 控制指令回执（UX-14）：accepted = 服务端已接收并广播；executed/failed = 大屏执行完成/失败 */
  ADMIN_COMMAND_ACK: 'admin:command:ack',
  /**
   * 空间节点变更（legacy）。
   * @deprecated G7（t88）：空间树权威已迁至标签树（`TAGS_UPDATED`）+ 装配（`ASSEMBLY_UPDATED`）；
   * 实时链路改用 `useWsSpaceAuthority`（订阅 tags/assembly），本事件随旧域 R4 退役。
   */
  SPACENODE_UPDATED: 'spacenode:updated',
  /** 模型坐标系变换变更 → Dashboard 重新加载模型 */
  MODEL_TRANSFORM_UPDATED: 'model-transform:updated',
  /** Shader 预设变更 → Dashboard 刷新预设列表 */
  SHADERS_CHANGED: 'shaders-changed',
  /** Assembly 变更 → Dashboard 失效 Assembly 查询 */
  ASSEMBLY_UPDATED: 'assembly:updated',
  /** 字典变更 → Dashboard 按 code 失效字典查询 */
  DICTIONARY_UPDATED: 'dictionary:updated',
  /** 拾取策略变更（原环境对象，兼容旧名）→ Dashboard 重新加载拾取策略配置 */
  ENVIRONMENT_OBJECTS_UPDATED: 'environment-objects:updated',
  /** 拾取策略变更 → Dashboard 重新加载拾取策略配置 */
  PICK_STRATEGY_UPDATED: 'pick-strategy:updated',
  /** L0 区域映射变更 → Dashboard 失效映射查询 */
  L0_COMBO_MAPPING_UPDATED: 'l0-combo-mapping:updated',
  /** 标签树变更（WP4）→ Dashboard 失效标签树查询 */
  TAGS_UPDATED: 'tags:updated',
  /** 元模型实例变更（WP4）→ Dashboard 失效实例查询 */
  META_MODEL_INSTANCES_UPDATED: 'meta-model-instances:updated',
  /** 参考点变更（自身及子级解析坐标）→ Dashboard 失效参考点与实例查询 */
  REFERENCE_POINT_UPDATED: 'reference-point:updated',
  /** 大屏配置变更（装饰/看板保存后）→ Dashboard 刷新配置（管理规范 §3.2-4） */
  CONFIG_UPDATED: 'config-updated',
  /** 相机钳制配置变更 → Dashboard 刷新钳制配置（scene-runtime CameraClamp 消费） */
  CAMERA_CLAMP_UPDATED: 'camera-clamp:updated',
  /** 轨道控制规则目录变更 → Dashboard 刷新轨道控制（OrbitControlsEffect 消费） */
  ORBIT_CONTROLS_UPDATED: 'orbit-controls:updated',
  /** Bloom 发光配置变更（独立数据域）→ 大屏/配置页实时刷新（SelectiveBloom 消费） */
  BLOOM_UPDATED: 'bloom:updated',
  /** 地面配置变更（独立数据域）→ 大屏 GroundGrid/GroundShadowPlane/GroundReflection 实时刷新 */
  GROUND_CONFIG_UPDATED: 'ground-config:updated',
  /** 地形弯曲预设变更（M1 独立数据域）→ 大屏 TerrainBendEffect 重载预设目录（容器 binding 生效） */
  TERRAIN_BEND_UPDATED: 'terrain-bend:updated',
  /** 场景表现配置变更（M4 独立数据域，LEGACY 名）→ 大屏/配置页实时刷新（useScenePresentationConfig 消费） */
  SCENE_PRESENTATION_UPDATED: 'scene-presentation:updated',
  /** 线性弯曲配置变更（apply/toggle/restore/remove）→ 大屏/标签详情/配置页实时刷新 */
  LINEAR_BEND_UPDATED: 'linear-bend:updated',
  /**
   * 布局（段序/段长）变更（写后；经事件桥以 LEGACY 名推送）→ 失效 `linear-spans`（标尺/定位/预加载）、
   * `meta-model-instances`、`reference-point` 与本域配置页键。
   * 与 `LINEAR_BEND_UPDATED` **解耦**：布局写入不再经弯曲事件（2026-09-20 布局实体独立域 §10）。
   */
  SEGMENT_LAYOUT_UPDATED: 'segment-layout:updated',
  /** SeedThree 植被层预设变更（CRUD 写后）→ 大屏 SeedThreeRenderer 重载绑定 */
  SEEDTHREE_PRESETS_CHANGED: 'seedthree-presets-changed',
  // 旧 `seedthree-env-changed`（环境全局变更）已随 2026-10-13 环境预设方案 I-06 RET-04
  // 退役：服务端不再 emit（TWIN_EVENTS 无该名 ⇒ 事件桥无转发），前端无订阅者——发旧事件名
  // 不改变新环境。环境目录失效改由环境预设事件承载（下一键）。
  /**
   * 环境预设变更（2026-10-13 环境预设方案 §3.3；进程内真名 `twin/environment-preset/updated`
   * 经服务端事件桥 `LEGACY_EVENT_NAMES` 以本别名推送）。载荷固定
   * `{presetId, action:'create'|'update'|'delete'|'rollback', revision}`（删除携带最后记录修订）。
   * ⚠️ 事件**只更新目录中的对应条目**（失效提示，权威以重拉目录为准）：每格按自己的绑定与
   * revision 判断是否应用（useSceneEnvironment）；不充当持久化或已应用回执。
   */
  ENVIRONMENT_PRESET_UPDATED: 'environment-preset:updated',
  /** 场景容器定义变更（写后；经事件桥 LEGACY 名）→ 大屏/管理页失效 ['scene-containers'] 缓存 */
  SCENE_CONTAINER_UPDATED: 'scene-container:updated',
  /** 相机位资产预设变更（写后；经事件桥 LEGACY 名）→ 大屏/配置页刷新 */
  CAMERA_POSITION_UPDATED: 'camera-position:updated',
  /** 巡游预设变更（写后）→ 大屏/配置页刷新 */
  CAMERA_TOUR_UPDATED: 'camera-tour:updated',
  /** 单体标尺预设变更（写后）→ 大屏/配置页刷新 */
  SEGMENT_MARKERS_UPDATED: 'segment-markers:updated',
  /** 段内定位预设变更（写后）→ 大屏/配置页刷新 */
  SEGMENT_LOCATE_UPDATED: 'segment-locate:updated',
  /** 场景切换动画预设变更（写后）→ 大屏/配置页刷新 */
  SCENE_TRANSITION_UPDATED: 'scene-transition:updated',
  /** 分页分屏配置变更（写后）→ 大屏「一键分页分屏」按钮可用性/页面 2 布局刷新 */
  SPLIT_CONFIG_UPDATED: 'split-config:updated',
  /**
   * 动画目录失效（2026-10-04 AN-T04，方案 §4.2；进程内真名 `twin/animation-rule/updated`
   * 经服务端事件桥 `LEGACY_EVENT_NAMES` 以本别名推送）→ 动画目录重拉/按 affected binding 重解析。
   * ⚠️ 载荷集合只作失效提示，权威仍须重拉目录；重连时也必须重拉（不依赖事件历史完整）。
   */
  ANIMATION_RULE_UPDATED: 'animation-rule:updated',
  /**
   * 通用设备四域目录失效（2026-10-08 GDB 收官批前端接线，方案 §11.4；进程内真名
   * `twin/<域>/updated` 经服务端事件桥 `LEGACY_EVENT_NAMES` 以本别名推送，GDB-5b 已入后端两处）。
   * ⚠️ 载荷 changed* 集合只作失效提示，权威仍须重拉目录/快照；重连时也必须统一重拉
   * （不依赖事件历史完整）。消费 = `useWsGenericDeviceCatalogs`（组合根统一接入点）。
   */
  DATA_BINDING_UPDATED: 'data-binding:updated',
  OBJECT_STATE_UPDATED: 'object-state:updated',
  DATA_VISUALIZATION_UPDATED: 'data-visualization:updated',
  SIMULATION_UPDATED: 'simulation:updated',
  /**
   * 对象组失效/结果变更（2026-10-14 动态对象组补齐批 I-03，方案 §6.1；进程内真名
   * `twin/object-group:updated` 经服务端事件桥 `LEGACY_EVENT_NAMES` 以本别名推送）。
   * ⚠️ 载荷只作**失效提示**（不携带可信成员清单），消费方须重拉权威结果；`action='resolved'`
   * 表示服务端结果协调器已按 CAS 推进 `revision`，仍以重拉结果为准。重连后必须主动重拉。
   */
  OBJECT_GROUP_UPDATED: 'object-group:updated',
} as const

/**
 * 动画目录失效事件载荷（与服务端 `shared/events.ts:AnimationRuleUpdatedPayload` 同一形状——
 * 双端契约一致由两侧测试对账钉住：`dsh-plugin/tests/animation-rule-rest.spec.ts` ↔
 * 前端事件桥用例）。
 */
export interface AnimationRuleUpdatedPayload {
  /** 写入后的新目录 revision（服务端 CAS 令牌） */
  revision: number
  /** 发生变化的绑定 id 集（失效提示；权威以重拉目录为准） */
  changedBindingIds: string[]
  /** 发生变化的定义 id 集（失效提示；权威以重拉目录为准） */
  changedDefinitionIds: string[]
}

/**
 * 通用设备四域目录失效载荷（2026-10-08 GDB 收官批前端接线；与服务端 `shared/events.ts`
 * 同名接口同一形状——双端契约一致由两侧测试对账钉住：`dsh-plugin/tests/gdb-final-ws-events-wiring.spec.ts`
 * 声明块逐字段对账）。⚠️ 各 changed* 集合**只作失效提示**（新增 ∪ 删除 ∪ 内容变化，删除必须
 * 计入），权威仍须重拉目录/快照——不得把集合当作增量载荷直接应用。
 */

/** 数据绑定目录失效载荷（服务端权威：`shared/events.ts:DataBindingUpdatedPayload`） */
export interface DataBindingUpdatedPayload {
  revision: number
  changedSlotSetIds: string[]
  changedTemplateIds: string[]
  changedBindingIds: string[]
}

/** 对象状态目录失效载荷（服务端权威：`shared/events.ts:ObjectStateUpdatedPayload`） */
export interface ObjectStateUpdatedPayload {
  revision: number
  changedDefinitionIds: string[]
}

/** 数据可视化目录失效载荷（服务端权威：`shared/events.ts:DataVisualizationUpdatedPayload`） */
export interface DataVisualizationUpdatedPayload {
  revision: number
  changedComponentIds: string[]
  changedBindingIds: string[]
}

/** 模拟目录失效载荷（服务端权威：`shared/events.ts:SimulationUpdatedPayload`） */
export interface SimulationUpdatedPayload {
  revision: number
  changedScenarioIds: string[]
  changedRecipeIds: string[]
}

/**
 * 对象组失效/结果变更载荷（服务端权威：`shared/events.ts:ObjectGroupUpdatedPayload`；
 * 2026-10-14 动态对象组补齐批 I-03，§6.1）。只作**失效提示**，不携带可信成员清单。
 */
export interface ObjectGroupUpdatedPayload {
  groupId: number
  action: 'created' | 'updated' | 'members-changed' | 'resolved' | 'deleted'
  revision: number
  definitionRevision: number
  reason?: string
}

export interface MeshUpdatedPayload {
  modelId: number
  meshName: string
  presetId: string | null
  source: 'direct' | 'group' | 'default'
  isVisible: boolean
  isPickable: boolean
  hoverEnabled: boolean
  hoverPresetId: string | null
}

/**
 * 环境预设变更载荷（与服务端 `shared/events.ts:EnvironmentPresetUpdatedPayload` 同一形状——
 * 双端契约一致；提交成功后发出，删除携带最后记录修订）。
 */
export interface EnvironmentPresetUpdatedPayload {
  presetId: string
  action: 'create' | 'update' | 'delete' | 'rollback'
  revision: number
}

export interface MeshBindingsUpdatedPayload {
  modelId: number
}

/**
 * 模型目录换代载荷（publish-auto-mesh-sync 批 02，方案 §4.2；与服务端
 * `shared/events.ts` 将落地的 `ModelCatalogUpdatedPayload` 同一形状——01 卡服务端
 * 落地前以本卡单测断言事件名字符串钉住对账）。⚠️ `meshSync !== 'synced'` ⇒
 * 目录未换代（同步失败/不可用），消费方不得据此重拉。
 */
export interface ModelCatalogUpdatedPayload {
  /** 模型 id（M2 业务身份；大屏活跃匹配键，同 `MeshBindingsUpdatedPayload.modelId` 口径） */
  modelId: number
  /** 换代目标版本 id（服务端同步所用版本；前端仅作载荷完整性校验，不作缓存键） */
  modelVersionId: number
  /** 同步结果：仅 `synced` 表示 MeshNode 目录已换代 */
  meshSync: 'synced' | 'failed' | 'unavailable'
  /** 换代后的网格目录世代（meshSyncRevision） */
  meshSyncRevision?: number
  /** `failed`/`unavailable` 时的原因摘要 */
  reason?: string
}

/** Assembly 变更独立事件 payload（替代 DASHBOARD_COMMAND 走私消息） */
export interface AssemblyUpdatedPayload {
  assemblyId: number
  /** 装配绑定的**型号（模型 id）**；未绑定型号 ⇒ 省略（2026-09-26 起不再是版本 id） */
  modelId?: number
  action: 'created' | 'updated' | 'deleted'
}

/** 字典变更独立事件 payload */
export interface DictionaryUpdatedPayload {
  code: string
}

/** 标签树变更事件 payload（WP4） */
export interface TagsUpdatedPayload {
  tagId?: number
  action: 'created' | 'updated' | 'deleted'
  changedModelIds?: number[]
  treeRevision?: string
}

/** 元模型实例变更事件 payload（WP4） */
export interface MetaModelInstancesUpdatedPayload {
  metaModelId?: number
  action: 'created' | 'deleted' | 'renamed' | 'cleared' | 'executed'
}

/** 参考点变更事件 payload（自身及沿父链解析坐标都可能受影响） */
export interface ReferencePointUpdatedPayload {
  tagId: number
  action: 'upserted' | 'deleted'
}

/**
 * 组合方案 WS 载荷：服务端已 resolve + 按 offsetZ 升序，大屏据此压缩拼接。
 *
 * 2026-09-17（t13 / P2-G）：`delta` 与逐段 `axisRange` 为**服务端 scene-combo 域下发**字段
 * （管理端 `sceneCombosApi.get(id)` → `sendApplyCombo(...)` 原样转发）：
 * - `delta`：轴向压缩位移（大屏实例排布只读，不再前端按段名段长累加）；
 * - 逐段 `axisRange`：该段压实后轴向定位范围 `[start, end]`。
 * 2026-09-18 真收敛：**整体** `axisRange`（顶层）也由服务端下发（`get(id).axisRange` =
 * 逐段范围的包络，服务端唯一实现 `comboAxisRangeOf`）；大屏不再自算包络。
 * 字段缺失 ⇒ 大屏显式警告 + 不定位/不压缩（禁止回落前端自算）。
 */
export interface SceneComboWsPayload {
  comboId?: number
  comboName?: string
  /** 组合整体轴向定位范围（服务端下发；缺失/为 null ⇒ 大屏不定位 + 警告） */
  axisRange?: [number, number] | null
  segments: Array<{
    tagId: number
    name: string
    offsetZ: number
    lineId?: number | null
    /** 轴向压缩位移（服务端下发；缺失 ⇒ 不压缩） */
    delta?: number
    /** 压实后段的轴向定位范围 `[start, end]`（服务端下发；缺失 ⇒ 不压缩/不参与整体范围） */
    axisRange?: [number, number]
  }>
}

/** 管理后台 → 服务端: 控制指令 */
export interface AdminCommandPayload {
  /**
   * 命令唯一 id（UX-14 回执契约）：服务端广播后回 accepted；大屏执行后回 executed/failed。
   * 缺省时兼容旧行为（fire-and-forget，无回执）。
   * 目标聚焦（`focus-target`）：服务端以**请求 id**填充该字段，运行期层拒绝经
   * `admin:command:ack` 回传**同一 id**（设计 §4.7 硬约束 5）。
   */
  commandId?: string
  action:
    | 'navigate-node'
    | 'search-chainage'
    | 'focus-segment'
    | 'focus-target'
    | 'set-camera-preset'
    | 'set-container'
    | 'switch-model-group'
    | 'apply-scene-combo'
    | 'clear-scene-combo'
    /**
     * 相机恢复入口（P3 §3 行为表 / 2026-09-20 相机控制权收口）：显式把控制权交还 A 侧——
     * `mode` 区分「回默认视角」与「恢复巡游」（载荷见 `data.mode`）。
     */
    | 'camera-recovery'
    /**
     * 跨窗口联动派发（P3 §5.3「页面 1（跨窗口）：P3」）：页面 1（`?pane=overview` 遥控端）点击
     * → 经**既有** `admin:command` → `dashboard:command` 通道送到页面 2（`?layout=`）→ 由本页联动
     * 唯一消费端（`SceneLinkageController`）按**多目标扇出 + 每目标独立请求槽**消费。
     *
     * **不新增平行命令族**：与其余动作同通道、同 `commandId`、同 `admin:command:ack` 台账；
     * 载荷是**增量可选字段** `data.linkageEvent`（旧大屏无对应 case ⇒ 自然忽略 + 超时未知，不误报）。
     */
    | 'linkage-dispatch'
    /**
     * AI 网格级选中（ai-selection-01 I-03，2026-09-30）：服务端解析稳定身份并广播 `set-selection`，
     * 大屏按 `data.containerId` **精确路由**（P-00 裁决 R3）——匹配窗口消费并回执**双事实位**
     * （`presentation` 表现选中 × `linkage` 选择联动，见 `AdminCommandAckPayload`）；
     * 不匹配窗口静默不回执（无关窗口不得抢首回执），无人匹配 ⇒ 服务端命令台账超时（诚实结果）。
     */
    | 'set-selection'
    /**
     * 对象组按格远程控制（SLAC-20261015 方案一 §4.2；**本仓新增业务 action**，非官方协议）。
     * Admin 对象组页 → 明确窗口/格（四元组 target）执行 `discover`/`inspect`/`hide`/`show`/`clear`，
     * 载荷是增量可选字段 `data.objectGroupControl`；回执经同一 `admin:command:ack` 携带
     * `objectGroupControl` 附件（含 outcome/完整 target/controlRevision）。
     * 大屏侧由本格执行端登记表消费（`scene-runtime/linkage/objectGroupRemoteControl.ts`），
     * 无关窗口**静默**（不抢首回执）；本动作在 `useWsControl` 明确移交、不落入 unknown-action 分支。
     */
    | 'object-group-control'
    /** 批量场景动作由唯一窗口接收端移交给精确 slot endpoint 执行。 */
    | 'batch-scene-action'
  data: {
    /** 2026-08-28 容器化过渡：level 保留（旧命令兼容），新命令集用 containerId */
    level?: string
    /** 场景容器 id（set-container 命令；场景完全容器化权威标识） */
    containerId?: string
    /** 过渡期兼容（P2-F）：里程区间载荷，仅 search-chainage / 组合定位仍可携带；新入口不再生产 */
    chainageRange?: [number, number]
    /** focus-segment（P2-F / 用户决议 D5）：段身份 = 段标签 id（段内交互主键） */
    segmentTagId?: number
    /** focus-segment：段名（展示/诊断用） */
    segmentName?: string
    /** focus-segment：该段组织父级（线标签 id，标签树权威）；缺省/null ⇒ 消费方不落位 + 诊断 */
    lineTagId?: number | null
    /** focus-segment：`tag:<id>` 身份键（PL-01；与段标签 id 冗余，供跨域标识） */
    identity?: string
    /**
     * focus-target（ai-focus-01 / I-02）：服务端二次解析后的**完整相机帧**——
     * `position`/`target`/`up` 由服务端生成，客户端**原样应用**（不重算、不改写，`PL-08`/§4.4）。
     * 缺必要字段（position/target/up）⇒ 客户端拒绝动画 + 可见诊断（不静默落位）。
     */
    targetRef?: {
      /** `mesh`（`I-03`/`C2` 授权）、`member`（`§P2` 成员明细实例标签）末尾追加 */
      kind: 'space' | 'segment' | 'mileage' | 'mesh' | 'member'
      id: string | number
      lineTagId?: number
      /**
       * 身份**加注**（`§P1` 树上入口；读面 `tagClass` 口径：`space`/`group`/`object`/`member`/
       * `unclassified`）：**不改变解析路径**，只用于回执与诊断分流（对象 vs 成员明细 vs 空间）。
       * 缺席 ⇒ 沿用既有口径（不猜种类）。
       */
      nodeKind?: 'space' | 'group' | 'object' | 'member' | 'unclassified'
    }
    /** focus-target：目标锚点标签 id（客户端归属判定输入；服务端不解析归属，§4.7） */
    targetTagId?: number | null
    /** focus-target：相机位置（服务端生成） */
    position?: [number, number, number]
    /** focus-target：注视点（服务端生成） */
    target?: [number, number, number]
    /** focus-target：上方向（首版固定 [0,1,0]；客户端不得自行改写） */
    up?: [number, number, number]
    /** focus-target：取景距离（米）与来源（container-override | type-rule | default） */
    distance?: number
    distanceSource?: string
    /** focus-target：解析 revision（对账/审计用；服务端不据此判陈旧） */
    sourceRevision?: string
    /** focus-target：请求 id（= 命令 commandId；运行期层拒绝回传同一 id） */
    requestId?: string
    /**
     * set-selection（ai-selection-01）：选中锚点候选（服务端 `selection-anchor` 读面给出；
     * 客户端 Canvas 内探针按**同一匹配函数**从中找首个可见命中）。非空数组是命令合法前提。
     */
    anchors?: Array<{
      /** 模型 id（M2 口径；选中写入 `selectedMesh.modelId` 的值） */
      modelId: number
      /** 持久身份（只作身份，不作 `meshName`） */
      nodePath?: string
      /** 场景可匹配名（`MeshNode.name` 原值；同名网格复用既有归一化组语义） */
      meshName?: string
      /** 装配 id（对象/成员候选的归属提示；诊断用） */
      assemblyId?: number
    }>
    cameraPreset?: {
      position: [number, number, number]
      target: [number, number, number]
      rotationAngle?: number
    }
    boreCfg?: {
      offsetX: number
      offsetY: number
      offsetZ: number
      axis: string
    }
    nodeId?: number
    chainageValue?: number
    tagId?: number
    /** apply-scene-combo / clear-scene-combo 载荷 */
    sceneCombo?: SceneComboWsPayload
    /** 当前布局内的明确目标格；多格导航不可省略。 */
    slotId?: string
    /**
     * camera-recovery（P3 恢复入口）：`default` = 回默认视角（重新应用当前容器默认预设，经唯一落位
     * 通道）；`resume-tour` = 恢复巡游（重启展示循环）。缺省/未知 ⇒ 拒绝并回执 failed。
     */
    mode?: 'default' | 'resume-tour'
    /**
     * linkage-dispatch（P3 跨窗口联动）：页面 1 点击产生的**完整对象身份**（含 P1 投影链
     * `sourceTarget`）。缺省/非法 ⇒ 消费端拒绝并回执 failed（`linkage-payload-invalid`），
     * **不落任何格**。
     */
    linkageEvent?: SceneObjectIdentity
    /** 联动通道在线探测；不携带对象身份、不执行场景操作。 */
    linkagePresence?:
      { probe: true } | { sourceId: string; state: 'ready' | 'left'; hidden?: boolean }
    /**
     * 对象组按格远程控制（`action='object-group-control'`；SLAC-20261015 方案一 §4.2）。
     * 形状与严格解析的**单源** = `@shared/types/object-group-control`
     * （`parseObjectGroupControlRequest` / `parseObjectGroupControlReceipt`）；此处只做增量可选接入，
     * **不修改**其它动作的载荷语义。缺省/非法 ⇒ 执行端显式拒绝（不猜目标、不按旧语义执行）。
     */
    objectGroupControl?: ObjectGroupControlRequest
    /** 批量场景动作载荷；复用现有管理命令通道。 */
    batchSceneAction?: BatchSceneCommand
  }
}

/** 服务端 → 大屏: 转发控制指令 (由大屏按 activeTagId 自行过滤) */
export type DashboardCommandPayload = AdminCommandPayload

/** 控制指令回执（UX-14） */
export interface AdminCommandAckPayload {
  /** 对应 AdminCommandPayload.commandId（目标聚焦时 = 服务端请求 id） */
  commandId: string
  /** accepted = 服务端已接收并广播（大屏执行中）；executed = 大屏执行完成；failed = 执行失败 */
  status: 'accepted' | 'executed' | 'failed'
  error?: string
  /**
   * 结构化诊断码（可选，**同一事件、同一 id**，不新增上行协议——设计 §4.7 硬约束 2）：
   * 运行时层拒绝时由客户端回传，取值 = 诊断闭集（如 `target-out-of-container`）。
   */
  code?: string
  /**
   * 运行时层**归属提示**（可选）：目标归属容器 id 集，由客户端本端归属权威（容器
   * `assetRefs` + 模型标签）算出；服务端 receipt **不含**归属（§4.7 硬约束 1/4）。
   */
  owningContainers?: string[]
  /**
   * 落位**强度**声明（可选，`tool-admin-03` `I-02` 补类型面：与运行时既有读法对齐，不改载荷形状）——
   * 只有**落位/恢复台账结算出 `landed`/`done` 之后**的回执才带该键（值域仅 `'landed'`）；即时 ack
   * 与失败回执**不带**（键不出现）。服务端**不推断落位**：只采客户端显式声明（`provider.ts` 读
   * `payload.strength === 'landed'`，其余记弱声明 `accepted`）。
   */
  strength?: 'landed'
  /**
   * 落位**位姿**快照（可选）——与 `strength` **同生共死**：只有本轮落位结算出 `landed` 之后才带该键；
   * 来源 = 执行器在**末级约束施加之后、结算之前**冻结的真实相机对象（⛔ 不在构造回执时再读相机）。
   * ⛔ 位姿只是附件：**不得用「有没有位姿」反推「已落位」**，判据仍以 `status`/`strength` 为唯一依据。
   */
  viewportPose?: {
    position: [number, number, number]
    target: [number, number, number]
    quaternion: [number, number, number, number]
    viewportKey: string
  }
  /**
   * set-selection（ai-selection-01 I-03）**表现事实位**（可选增量，旧端忽略）：
   * `applied` = 可见命中并已写选中（反查确认非空）；`skipped` = 目标当前画布不可见
   * （**诚实值不是失败**，INV-03）；`rejected` = 本页形态不支持表现（如 `?layout=` 多格页，
   * D5：仅表现拒绝、联动照常）。
   */
  presentation?: 'applied' | 'skipped' | 'rejected'
  /**
   * set-selection **联动事实位**（可选增量，旧端忽略；INV-07）：只声明「合成事件已按投影链
   * 评估并产出逐格结论」，**不声明画面表现**（D2 两事实位解耦）。`perSlot` 复用 P3 逐目标
   * 读数形状（`landed` = 该格真的换了实例/翻了页）。
   */
  linkage?: {
    dispatched: boolean
    status?: string
    code?: string
    error?: string
    perSlot?: Array<{ slotId: string; outcome: string; code: string; landed: boolean }>
  }
  /**
   * 对象组按格远程控制回执附件（`action='object-group-control'`；SLAC-20261015 方案一 §4.2）。
   * 形状单源 = `@shared/types/object-group-control#ObjectGroupControlReceipt`；缺省 ⇒ 该回执
   * 与本协议无关（旧端 `unknown-action`、相机回执、服务端 `accepted` 等），调用方必须忽略。
   */
  objectGroupControl?: ObjectGroupControlReceipt
  /** 批量场景动作真实逐格应用/落位回执。 */
  batchSceneAction?: BatchSceneReceipt
  at: string
}
