# 0005 装配设备实时联动、平台网关接入与 3D 动作架构

> **本文回答什么问题**：为实现装配业务实例到物理设备点位绑定、平台网关/模拟源采集归约、指令执行回执与正式 3D 大屏实时联动，`dsh-tunnel-view` 采用何种插件拆分、持久化模型、跨插件扩展点、SSE 订阅范围、3D 视口热更新与工作台分工。

> **演进注记**　[ADR 0006](0006-data-sources-and-flexible-point-binding.md) 将驱动注册与源目录移至第四个插件，增加数据源管理与设备模拟台，并以自由点位配对衔接三种固定动画动作。

## 背景

`dsh-tunnel-view` 已具备工程对象与业务实例主绑定（`dsh-tunnel-view/assets`）、元模型模块网格路径/轴心（`MetaModel.modules`）、数据字典（`dsh-tunnel-view/dictionaries`）及正式场景槽位贡献者（`dsh-tunnel-view/formal-scene`）。此前业务实例仅保存人工登记的文本状态 `BusinessInstance.status`，尚无物理设备点位绑定、实时状态流、下行控制与 3D 设备动作联动。

在独立工作树完成第一阶段原型验证（射流风机与车道指示器最小端到端闭环）并经过双架构方案评审后，确立本 ADR 固化长期插件边界与实施口径，并与 [ADR 0003](0003-architecture-and-decoupling-constraints.md)（五层单向依赖、独立表隔离红线）及 [ADR 0004](0004-scene-container-composition-and-plugin-instances.md)（槽位贡献者与插件实例）保持一致。

## 决定

### 1. 插件拓扑：三个独立 Cordis Fiber

新增三个可独立启停的 DSH 插件入口（每个入口在同一作用域最多一个 Fiber；单台物理设备、单个网关连接与单个场景容器不实例化 Fiber）：

| 插件入口 | 必需依赖 | 职责与所有权 | 停用降级 |
| --- | --- | --- | --- |
| `dsh-tunnel-view/device-linkage`（核心） | `webServer` | 物理逻辑设备、通信端点、业务绑定与元模型角色映射仓储；驱动注册服务；统一状态归约；命令关联与回执状态机；单进程 SSE；「场景运维 → 设备联动」工作台；内部可选 `scene/` 模块（注册正式视口扩展与浏览器 ESM）。可选消费 `tunnelEngineeringBusiness`、`tunnelEngineeringObjects`、`tunnelSceneAssets` 与正式场景成员快照。 | 停用后立即关闭流、定时器与控制入口、吊销驱动会话；配置保留，资产管理、人工业务状态与静态正式大屏完全照常。 |
| `dsh-tunnel-view/device-gateway`（平台网关） | `webServer` | 对接真实平台网关的协议、连接池、凭据引用（脱敏/遮罩）、重连背压与**设备执行回执**；经可选 `ctx.inject` 向核心登记驱动工厂与会话。 | 停用只影响真实数据源，仍可在插件管理页查看配置与诊断。 |
| `dsh-tunnel-view/device-simulator`（模拟源） | `webServer` | 模拟设备池、场景脚本、虚拟时钟，独立模拟网关受理、执行回执、测点上报、故障与断线；实现与网关完全相同的驱动契约。 | 停用只影响模拟端点；**生产 Profile 可完全不装配本插件**。 |

- **单向注册方向**：两个驱动插件向核心登记工厂与会话；核心不反向导入具体驱动实现。驱动会话携带递增 `sessionEpoch`，停用或换源时先吊销代次再异步关闭，杜绝迟到回调污染热态。
- **场景联动归属核心内部 `scene/` 模块**：首期不拆第四个服务端 Fiber，保证绑定、解绑与单台 3D 覆写共享事务，且避免在服务端引入多余的跨插件状态同步。正式场景只依赖中性视口扩展契约，不导入设备私有代码；无 `formal-scene` 或无活跃订阅时 `scene/` 零资源分配。

### 2. 持久化模型：六张独立修订表（不触碰 `tunnel_view.catalog`）

严格遵守 [ADR 0003](0003-architecture-and-decoupling-constraints.md) 的高频新域独立建表红线。各域复用共享 `storageConfigFile` 部署模式，支持 PostgreSQL 独立 `tunnel_view.*` 表与本地 SQLite 对等约束；所有可编辑行均含 `revision` 列，写/解绑/删携带 `expectRevision` 做行级乐观锁（冲突或唯一约束违例返回 HTTP 409）：

| 逻辑表 | 所属插件 | 核心字段与约束 |
| --- | --- | --- |
| `dl_devices` | `device-linkage` | `id`, `name`, `profile_key`, `enabled`, `revision`；代表物理逻辑设备身份，切换模拟与真实源不破坏该身份。 |
| `dl_endpoints` | `device-linkage` | `id`, `device_id`, `driver_kind`, `source_instance_id`, `external_device_key`, `point_map_json`, `command_map_json`, `revision`；源命名空间内地址唯一；`point_map_json` / `command_map_json` 为有界、无脚本的声明式映射。 |
| `dl_bindings` | `device-linkage` | `id`, `business_id`, `expected_placement_id`, `expected_type_key`, `device_id`, `active_endpoint_id`, `role_overrides_json`, `enabled`, `revision`；有效业务实例与逻辑设备首期各自唯一；活动端点必须隶属同一设备；`role_overrides_json` 仅存单台稀疏覆写。 |
| `dl_role_maps` | `device-linkage` | `id`, `meta_model_id`, `action_preset`, `role_key`, `module_key`, `confirmed_model_sha`, `confirmed_module_revision`, `revision`；将动作角色映射到元模型稳定模块。 |
| `dg_sources` | `device-gateway` | `id`, `name`, `enabled`, 非敏感连接配置, `secret_ref`, `revision`。 |
| `ds_sources` | `device-simulator` | `id`, `name`, `enabled`, 模拟场景与种子参数, `revision`。 |

- **热态不落库**：实时点位、归约状态、命令关联与 SSE 差量环全部保留在单进程内存；本期不建时序历史表或控制审计表。
- **无容器展示实例层**：正式大屏展示直接由容器实际成员派生，不引入额外的容器展示实例表与容器配置插槽。
- **元模型继承与单台覆写**：不向 `MetaModel.modules.capabilities` 扩写联动数据（规避既有 `replaceModules` 重置 `capabilities: []` 与未改 `meshNodeIds` 沿用旧资源版本的行为）。有效 3D 计划按「预设规则 → `dl_role_maps` 解析元模型模块（`meshPaths`/`pivot`/`axis`）→ `dl_bindings.role_overrides_json` 稀疏覆写」合并，并以发布清单中的 `(modelId, versionId, sha256)` 及 glTF `(node, mesh, primitive)` 三元组校验。模型换版导致路径缺失、冲突或摘要失配时，冻结对应动作并显式诊断，须人工预览确认后保存新摘要。
- **装配漂移处理**：业务实例解绑、指向不同 `placement` 或定型不兼容时，保留联动配置并标为待复核，立即撤销 3D 投影并禁止新命令；仅同一摆放改段时重算空间归属与订阅范围，不改物理设备身份；人工修改 `BusinessInstance.status` 或资料不得中断设备运行态。

### 3. 与既有系统的四个零耦合扩展点

1. **工作台导航（`tunnelWorkspaceShell`）**：核心插件向根共享壳层注册「场景运维 → 设备联动」（`/twin/device-runtime`），卸载随 `ctx.effect` 自动移除。
2. **插件管理（`tunnelPluginDetails`）**：三个插件各自登记配置面板（`panelModuleUrl`）、拓扑/架构图与最近 200 条诊断事件缓冲（支持清空）。平台网关连接配置与模拟源配置归各自插件配置项，「设备联动」工作台只负责绑定台账与实时联调，不出现第二套数据源配置入口。
3. **资产域（`dsh-tunnel-view/assets` 两处中性契约）**：
   - **元模型模块批量只读快照**：在 L1 契约新增只读批量查询（如 `readModuleSnapshots(metaModelIds)`），返回元模型模块与已发布模型摘要，避免跨插件读取内部存储或循环 HTTP。
   - **装配管理只读实时状态卡**：在装配管理 `BusinessDetails` 的人工「业务状态」下方增加通用 `<BusinessDetailContributions>` 宿主，经 L1/L2 中性声明式发现与快照接口渲染只读字段列表、数据截至时间与跳转「设备联动」的直达链接，**不向装配管理注入任意动态 JS/JSX**。可见且打开单台详情时默认每 5 秒经 TanStack Query 轻轮询一次，切后台暂停，插件停用或未绑定时自动不渲染，单卡异常不阻断人工业务编辑。
4. **正式 3D 大屏（`dsh-tunnel-view/formal-scene`）**：
   - `formal-scene` 复用既有资产解析器新增**只读成员快照能力**（输出布局/容器代次、成员修订、`placementId`、`model/version` 与槽位归属），供精确范围过滤。
   - 核心插件内部 `scene/` 模块以 `reloadMode: 'hot-update'` 向 `tunnelSceneSlotContributors` 登记，向正式视口注入通用扩展模块与每槽绑定计划；`web/viewport-core.js` 与验证入口保持零设备业务代码。本阶段全线大屏与作业三屏仅展示 3D 联动效果，不叠加额外控制浮层。

### 4. 采集归约、换源与设备执行回执

- **统一质量与状态归约（本期不做分设备差异化配置）**：
  - 全设备采用统一默认过期阈值（TTL，按单调接收时间判定，独立定时器驱动以保证零入流时也能自动过期；连接心跳不续命）。
  - 展示与归约优先级统一为：`源不可达 → 无有效输入/坏值 → 必需点过期 → 新鲜故障 → 新鲜运行态`，装配失效/未绑定诊断独立高于物理摘要；速度统一在服务端换算为带符号 `rad/s`。
  - 模拟源与网关源并存不混流、不自动倒换；每个绑定选定一个 `active_endpoint_id`，切源带乐观锁且在途指令存在时默认拒绝，切源后递增代次、清空旧热态并向客户端下发新快照。
- **命令执行回执状态机**：
  - `POST` 控制命令携带 `action`、参数、幂等键 `clientRequestId` 与综合配置指纹（`binding` / `endpoint` / `role_map` 修订），核验通过后先落内存记录并按物理设备加串行互斥锁（忙返回 409），返回 `202` 与命令查询令牌。
  - 状态机：`created → sending → awaiting-execution → (executed | execution-failed | rejected-before-execution | outcome-unknown)`。
  - **设备执行回执是唯一成功依据**：平台网关受理只记受理时间；测点遥测变化只更新观测态，绝不将命令标为已执行。网络中断、超时或单进程重启进入 `outcome-unknown`，**严禁自动重发**；晚到的经认证回执可将未知态细化为 `late-executed` / `late-failed`。

### 5. 单进程实时推送（SSE）与 3D 视口四级更新

- **无状态短语义 SSE**：不引入有状态服务端 `POST` 筛选器，全部采用短语义参数与同源受保护 GET 流：
  - 台账摘要：`GET /twin/api/device-runtime/stream?view=summary[&type=…]`
  - 单台联调：`GET /twin/api/device-runtime/stream?view=detail&bindingId=…`
  - 正式大屏：`GET /twin/api/device-runtime/stream?view=scene&layoutId=…`（作业三屏单页单流按 `placementId` 分发）或 `containerId=…&generation=…`
  - 服务端按「先登记订阅 → 定界 `(bootId, seq)` 快照水位 → 发 `snapshot` → 发增量 `patch`/`removed` 与心跳」消除漏包竞态；过滤流允许全局 `seq` 跳跃，配置变化或代次失配发 `reset`；严控每连接背压与缓冲上限，滞后主动断流由客户端重连快照恢复。
- **3D 动作语义（对齐旧仓 `tunnel-view-dsh` 并强化安全边界）**：
  - **射流风机旋转与风流**：在模型局部参考系执行 `T(pivot) × R(axis, θ) × T(-pivot) × M_base`（绝不以已应用矩阵续算、不重复叠加地形偏移）；单调时钟积分 `dt` 截断在 `0～100 ms`，切后台恢复首帧零步长，停机/失效/离线**保留当前角度不归零**并隐藏蓝色风流着色器。
  - **车道指示器四灯面显隐**：按「前箭、前叉、后箭、后叉」矩阵驱动（正向 `1001`、禁行 `0101`、反向 `0110`、未知/坏值 `0000`），结构件保持原样；四部件有缺失或重叠时整组置中性并告警，避免单侧误显绿箭。无命名信号件的通用模型允许独立材质自发光回退。
  - **三屏同步与按需渲染**：页面级共享设备投影与相位时钟，作业三屏同台设备相位一致；离散状态变化仅触发单次 `core.draw()`，连续运动按需调度 `rAF`，尊重 `canDraw()` 背压（合并为单待绘帧、单格繁忙不拖死其余两格），全部静止或页面隐藏时停循环。
- **四级结构热更新策略（杜绝直接零缩放 `InstancedMesh` 破坏拾取/描边/地形弯曲）**：
  1. **高频遥测/启停/切态**：纯 SSE 驱动，不触发布局更新。
  2. **已隔离摆放参数/轴心热改**：下一可绘帧原地替换动作计划，按未弯曲基准重算，镜头与模型不动。
  3. **已合批摆放的在线首次热绑**：对**受影响的单个资产批次**后台重建「剩余静态批 + 独立摆放」，准备好后在单帧原子交换并重绑拾取、描边与包围盒；其余模型、植被与镜头不动。对已知型号且数量少的可动设备，可在预算内首装预隔离。
  4. **不支持安全局部换批或模型 SHA/资源变更**：受控回退到单槽保镜头重建，不静默破坏渲染状态。

### 6. 前端工作台与模块化组织

- **分层落地（遵循 ADR 0003）**：
  - **L0**：`src/device-state-rules.ts`（纯质量/时效/单位与归约规则）
  - **L1**：`src/device-runtime-contract.ts`（驱动工厂/会话、执行回执、绑定与读态契约）、`src/engineering-objects-contract.ts`（补充模块批量只读快照与业务详情贡献契约）、`src/formal-scene-contract.ts`（补充只读成员快照与中性视口扩展 ABI）
  - **L2**：中性业务详情贡献注册表与发现路由（不承载设备业务逻辑）
  - **L3**：`device-linkage`、`device-gateway`、`device-simulator` 各自私有子模块与薄入口
- **前端隔离域**：
  - `frontend/src/admin/domains/device-linkage/`：「场景运维 → 设备联动」独立工作台（顶部覆盖率与异常统计筛选 + 左栏台账列表 + 右栏高频优先的实时态/点位表/指令回执/绑定表单/可折叠 3D 覆写），须先经 Open Design 生成 HTML/CSS 底稿再接入正式接口；
  - 网关/模拟源配置面板作为各自插件的受保护 ESM 模块挂入插件管理「插件配置项」；
  - `assembly-management` 仅引入中性 `<BusinessDetailContributions>` 宿主，不跨领域导入设备前端代码。

## 后果

- **正面**：生产可完全裁剪模拟器；不同业主平台只需替换 `device-gateway` 插件；元模型模块继承大幅降低几十上百台同型设备的配置成本；单进程内采集、归约、SSE 与四级 3D 视口更新在控制复杂度的同时守住了满载大屏（3,675 摆放 + 植被）的渲染安全底线。
- **代价与约束**：单进程重启后在途命令失去本地查询态（标为 `outcome-unknown`），不做跨宿主同步与历史审计；装配管理只读状态卡最大正常展示延迟约 `5 秒 + 请求耗时`（秒级联调统一在「设备联动」页完成）；新增模块、插件入口与测试须同步更新架构白名单、插件目录与两份全景图 HTML。

## 实施前待现场补齐的参数与验收基准

1. **真实平台网关协议样本**：接入地址、鉴权方式、采样周期、是否支持周期全量/静态值确认，以及设备执行回执的关联键格式（优先透传预生成 `commandId`）。
2. **统一默认 TTL 校准**：按真实平台最慢正常上报周期校准默认过期阈值（起始建议 15～30 秒）。
3. **真实 GLB 资产校准**：现场射流风机与车道指示器正式模型上的模块路径、局部轴心与四灯面实机预览确认。
4. **实包验收基线**：覆盖 3,675 摆放 + 植被大屏、同 GLB 两台设备不同状态、作业三屏同台设备同相位、选中设备改轴心与热绑/解绑、网关受理不等于执行成功、停用插件原画布无损降级。
