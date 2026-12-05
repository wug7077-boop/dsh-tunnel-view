# DSH 插件结构与开发约定

本仓维护两个单独打包的 npm 包。大屏包提供多个 DSH 插件入口，森林渲染包提供一个入口。profile 可以分别装配，也可以沿用主插件的组合配置。本机验证 profile 另装配官方 WebServer 插件。验证基线使用 DSH `0.2.2-rc.1`。

| 层级 | 装配入口或代码位置 | 负责的能力与依赖 |
| --- | --- | --- |
| 宿主插件 | `@deepseek-ai/dsh-host-webserver` | 提供 `webServer`，管理监听生命周期。 |
| 主插件 | `dsh-tunnel-view` | 管理孪生单体双工作台（单体总览、里程标定与校核）与线路查询接口，兼容旧线路地址 302 重定向，并通过 `legacy-bundle` 兼容旧 profile 中的资产、正式场景、预设管理及验证组合。[主入口](../../src/index.ts) |
| 旧组合兼容插件 | `dsh-tunnel-view/legacy-bundle` | 承接旧组合 profile 的资产、正式场景、预设管理与验证装配（不含线路域），与主插件互斥。[兼容入口](../../src/legacy-bundle-plugin.ts) |
| 地形插件 | `dsh-tunnel-view/terrain` | 在插件详情管理独立的 GLB 版本与容器绑定，提供 `tunnelTerrain` 及远距弯曲扩展。依赖 `webServer`，支持从插件管理启用。[入口](../../src/terrain-plugin.ts) |
| 图像调整插件 | `dsh-tunnel-view/image-adjustments` | 管理画质实例和容器绑定，通过实时正式容器目录及 `tunnelImageAdjustments` 提供生效快照。[插件入口](../../src/image-adjustments-plugin.ts) · [服务契约](../../src/image-adjustments-contract.ts) |
| 可选业务插件（默认 bundle 装配） | `dsh-tunnel-view/viewport-interaction` | 保存拾取、颗粒度与双击聚焦配置，提供正式大屏按需加载的浏览器模块和受保护的配置、候选、调试接口。[视口交互装配与 API](#视口交互配置) |
| 可选业务插件 | `dsh-tunnel-view/environment` | 管理环境预设、解析灯光与气氛、读取环境声，提供 `tunnelSceneEnvironment` 与 `registerReferenceProvider` 反向引用守卫。可在 profile 独立配置和停用。[环境入口](../../src/scene-environment-plugin.ts) · [服务契约](../../src/scene-environment-contract.ts) |
| 可选业务插件 | `dsh-tunnel-view/vegetation` | 管理预设和逐面绑定，通过只读服务 `tunnelSceneVegetation` 和受保护的 `/twin/api/vegetation` 向正式场景供数。依赖 WebServer，按工程资产或独立地形的来源、模型和版本返回已绑定的面及预设。默认加载随包的全线纵览多模型快照。[输入及独立装配](../../fixtures/vegetation/README.md) |
| 独立渲染插件 | `dsh-seedthree-renderer` | 依赖 WebServer，提供 `seedThreeRenderer.describe()` 和按发行版本定位的浏览器模块与贴图。[边界与部署矩阵](../adr/0001-seedthree-renderer.md) |
| 可选业务插件 | `dsh-tunnel-view/scene-verification` | 提供验证大屏、验证容器、运行记录和回执。依赖 `webServer`，按需向环境服务注册引用守卫。[验证入口](../../src/scene-verification-plugin.ts) |
| 设备联动与来源 | `dsh-tunnel-view/data-sources`、`device-linkage`、`device-gateway`、`device-simulator` | 四者仅需 webServer。`data-sources` 发布 tunnelDataSources 并托管采集会话。数据源、模拟器和设备联动可选读取点位词表。生产默认使用网关。见[设备联动接口](../../README.md#装配设备实时联动)。 |
| 业务插件 | `dsh-tunnel-view/assets` | 管理元模型、模型、Mesh、空间、摆放和业务绑定，提供 `tunnelSceneAssets`、`tunnelEngineeringObjects` 与 `tunnelEngineeringBusiness`。可选读取 `tunnelDictionaries`，把启用的字典条目并入业务对象类型候选。可在 profile 独立装配。[资产入口](../../src/management-plugin.ts) |
| 业务插件 | `dsh-tunnel-view/formal-scene` | 管理正式容器、空间绑定、全线大屏和作业三屏，支持 `catalogFile` 外置容器目录并发布 `tunnelFormalContainerDirectory`。必须有 `webServer` 和 `tunnelSceneAssets`，按需接入地形、环境和 DSH 工具服务。[正式场景入口](../../src/formal-scene-plugin.ts) |
| 可选业务插件 | `dsh-tunnel-view/dialogue-workbench` | 依赖 `webServer`，管理会话能力目录、用例版本、回归集及运行证据。按 profile 显式装配。[工作台入口](../../src/dialogue-workbench-plugin.ts) |
| 可选业务插件 | `dsh-tunnel-view/dictionaries` | 维护装配类型和物理点位词表等八个内置类别。依赖 `webServer`，提供 `tunnelDictionaries` 与受保护的 `/twin/api/dictionaries`。按 profile 显式装配，可独立启停。[字典入口](../../src/dictionaries-plugin.ts) |
| 系统管理插件 | `dsh-tunnel-view/plugin-manager` | 依赖 `webServer`，在「系统管理」下查看本仓插件并在当前实例启停。主包 bundle 默认装配，显式 Profile 可独立配置。[管理入口](../../src/plugin-manager-plugin.ts) |
| 可选系统插件 | `dsh-tunnel-view/storage-profiles` | 依赖 `webServer`，在「插件管理 → 数据源管理 → 配置」维护本地与远程 PostgreSQL/MinIO 命名数据源，支持预检热切、顶栏环境徽章、双库对账与本地↔远程双向同步。[入口](../../src/storage-profiles-plugin.ts) |
| 普通包导出 | `dsh-tunnel-view/scene-assets-contract` | 提供空间目录和场景资产查询契约。 |
| 普通包导出 | `dsh-tunnel-view/engineering-objects-contract` | 提供工程对象引用、Assembly 成员查询、摆放归属、业务类型和绑定摘要及提交后通知契约。[契约源码](../../src/engineering-objects-contract.ts) |
| 普通包导出 | `dsh-tunnel-view/slot-contributor-contract` | 正式大屏槽位贡献者、根作用域登记服务 `tunnelSceneSlotContributors` 和解析上下文。 |
| 普通包导出 | `dsh-tunnel-view/formal-scene-contract` | 提供正式容器只读目录 `tunnelFormalContainerDirectory` 和[正式视口操作契约](#正式视口操作)。 |
| 普通包导出 | `dsh-tunnel-view/workspace-shell-contract` | 提供微内核工作台导航与壳层服务 `tunnelWorkspaceShell` 契约。 |
| 普通包导出 | `dsh-tunnel-view/vegetation-contract` | 提供植被服务名、只读 HTTP 路径及 Mesh、预设和输入来源类型。 |
| 普通包导出 | `dsh-tunnel-view/environment-contract` | 提供环境服务名、接口类型与 `PresetReferenceProvider` 反向引用协议。 |
| 普通包导出 | `dsh-tunnel-view/terrain-contract` | 地形服务名、容器解析、发布清单、删除守卫与受保护资源路径。[契约](../../src/terrain-contract.ts) |
| 普通包导出 | `dsh-tunnel-view/image-adjustments-contract` | 提供图像调整只读服务名与快照类型。 |
| 普通包导出 | `dsh-tunnel-view/viewport-interaction-contract` | 提供 `tunnelViewportInteraction`、HTTP 路径、配置快照、候选与调试事件类型。[契约源码](../../src/viewport-interaction-contract.ts) |
| 普通包导出 | `dsh-tunnel-view/dialogue-workbench-contract` | 提供能力登记表 `tunnelDialogueCapabilities`、工作台服务名和运行任务与结果类型。 |
| 普通包导出 | `dsh-tunnel-view/dictionaries-contract` | 提供字典服务名 `tunnelDictionaries`、接口与页面路径，以及类别、条目和摆放对象类型。 |
| 普通包导出 | `dsh-tunnel-view/plugin-detail-contract` | 提供详情登记服务名 `tunnelPluginDetails`、提供方扩展点与四 Tab 数据类型。[契约源码](../../src/plugin-detail-contract.ts) |
| 普通包导出 | `dsh-tunnel-view/storage-profiles-contract` | 提供数据源管理服务名 `tunnelStorageProfiles`、接口与配置面板地址，以及校验、对账、切换和同步契约。[契约源码](../../src/storage-profiles-contract.ts) |

## 职责与维护时机

本文件是稳定规则与插件边界的权威落点，只写当前有效的装配与依赖约定。新增或调整插件入口、跨模块服务、路由或 profile，以及架构检查规则变化时更新本文件。需求与验收记在 GitHub Issue，测试与运行证据记在 PR 和 Actions Run，不写入本文件。落点与读序见 [文档治理](../document-governance.md)。

## 业务依赖

| 模块 | 输入和调用方向 |
| --- | --- |
| Admin 和浏览器场景 | 页面由对应插件注册受保护的 HTTP 路由。验证与正式场景各自启停，各自注册路由并复用基础样式，导航按当前装配显示。两个场景各用一个视口入口，同建于视口内核。[页面注册](../../src/admin-pages.ts) · [视口内核](../../web/viewport-core.js) · [正式视口](../../web/scene-viewport.js) · [验证视口](../../web/verification-viewport.js) |
| 线路 | 由主插件提供 `tunnelLineSnapshots`，线路查询与空间定位读取同一份快照。`L3:line` 在读取时按线路叠加里程标定。主插件拥有受保护的 `/twin/api/mileage-config`，GET 返回生效配置和快照基线，PUT、DELETE 以 `expectRevision` 比较修订，POST 到 `/preview` 只试算。仓储复用 `plugin-storage`，SQLite 与 PostgreSQL 各用独立表 `mileage_calibrations`，后者位于 `tunnel_view` schema。[线路读取](../../src/line-snapshot.ts) · [查询](../../src/linear-span-query.ts) · [投影](../../src/linear-span.ts) |
| 模拟设备目录 | 模拟器通过 `tunnelDataSources.changeDirectory` 持有源锁直到目录投影完成。设备改名和同类型点位的元数据编辑仅发目录事件，采集会话继续使用原会话标识。[服务契约](../../src/data-sources-contract.ts) |
| 资产与空间 | 管理元模型、模型、版本、Mesh、空间节点和摆放实例。通过内部 `Catalog` 读写配置的目录和对象存储，空间定位复用线路快照。[资产入口](../../src/management/index.ts) · [空间](../../src/management/spaces.ts) · [存储](../../src/management/storage.ts) |
| 正式与验证场景 | 正式大屏根据容器空间绑定，通过 `tunnelSceneAssets` 读取定位后的工程摆放和模型资源，通过 `tunnelSceneSlotContributors` 汇总四类能力的槽位贡献。验证大屏通过 `tunnelSceneStageCatalog` 读取布局和容器，验证运行固定基线并记录回执。两者可以消费环境服务。[正式场景](../../src/formal-scene.ts) · [验证大屏](../../src/scene-stage.ts) · [验证运行](../../src/scene-verification.ts) |
| 环境预设管理 | 环境插件按需注册管理接口、插件配置面板与正式容器插槽。正式绑定保存在环境插件独立表中；验证绑定经在线或离线提供方检查。[预设管理](../../src/environment-preset-admin.ts) |
| 数据字典 | 独立保存类别与条目。资产可选读取摆放对象类型，物理工作台经共享只读接口可选读取点位词表。字典未装配或停用时，资产退回自身类型表，物理工作台使用内置文案。[字典存储](../../src/dictionaries-store.ts) · [点位词表接口](#数据字典插件) |
| 视口交互 | 通过 `tunnelFormalContainerDirectory` 获取在线正式容器摘要，通过 `tunnelSceneAssets.listModelDirectory()` 和 `tunnelEngineeringObjects` 获取策略候选。正式场景通过槽位贡献取得交互快照，资产几何为每次摆放保留 `metaModelId`、`isDecorative` 和 `spaceId`。[插件入口](../../src/viewport-interaction-plugin.ts) |

## 插件管理装配

主包的 `cordis.patch.yml` 随 bundle 装配 `dsh-tunnel-view/plugin-manager`。自定义装配的 Profile 可加入下面的条目。管理入口只需要宿主提供的 `webServer`，可和主插件或旧组合独立启用。已有 bundle 条目的 Profile 可按其 ID `tunnel-plugin-manager` 调整装配。

```yaml
- insert:
    - id: tunnel-plugin-manager
      name: dsh-tunnel-view/plugin-manager
```

「系统管理 → 插件管理」位于 `/twin/plugins`。目录覆盖主包入口和独立的 `dsh-seedthree-renderer`。状态取自当前 Cordis 根注册表。组合装配的资产与正式场景仍各有自己的 Fiber，可以单独管理。停用组合会一起卸载它拥有的子插件，重新启用组合会按原配置装配子插件。

运行时停用会释放该 Fiber 及其路由、菜单和服务，并在管理入口内保存原父作用域、插件回调与配置。恢复时保留 Cordis 的必需依赖和配置校验，必需服务未就绪的 Fiber 会显示「等待依赖」。首次启用环境预设、图像调整、视口交互、植被配置、会话能力工作台和数据字典可使用默认配置，工作台运行用例仍需配置运行器。其余入口先按卡片提示在 Profile 装配。环境插件可无 webServer 装配；在线时旧页面地址跳转至插件配置面板。

管理入口和承载它的上层插件受自停保护。主插件与旧组合互斥。存在多个同名 Fiber 时请先在 Profile 处理重复装配。启停操作串行执行。需要在重启后保持装配状态时，请修改对应 Profile 的 `cordis.patch.yml`。

| 受保护的接口 | 用途 |
| --- | --- |
| `GET /twin/api/plugins` | 返回 `data.plugins` 目录与运行状态、`data.operation` 当前操作以及 `data.menu` 最新工作台侧栏。 |
| `GET /twin/api/plugins/:id/detail` | 返回目录单项的基础状态及四 Tab 数据。在任意装配状态下均可读取。 |
| `POST /twin/api/plugins/:id/enable` | 同源启用，`:id` 取目录中的短 ID。 |
| `POST /twin/api/plugins/:id/disable` | 同源停用。有依赖影响时，确认后为每条 `impacts` 传入 `?impact=<id>:<kind>`，可重复该参数。`kind` 为 `unload`（随组合卸载）、`pending`（等待必需依赖）或 `optional`（失去可选能力）。 |
| `POST /twin/api/plugins/:id/diagnostics/clear` | 同源清空运行中插件的专属诊断事件，`data` 为清空后的诊断视图。插件未运行时返回 409，运行中缺少清空能力时返回 501。 |

接口采用 `{ code, data, message }` 信封和 `Cache-Control: no-store`，成功使用 `code: 0`。启停成功返回与列表相同的快照，供侧栏与卡片即时刷新。未知 ID 或路径返回 404，跨域写入返回 403，方法不匹配返回 405。保护条件、依赖影响未确认或状态已变化时返回 409。启动失败返回 500，失败的 Fiber 保留在列表供检查和停用。

### 插件详情契约

详情 `data` 在列表单项的基础字段上扩展下列字段。目录短 ID 同时用于 HTTP 路径和提供方登记。

| 字段 | 通用内容与扩展 |
| --- | --- |
| `topology` | HTML/SVG 片段，标注插件层级与状态、上下游依赖、服务、页面和 API。 |
| `architecture` | HTML/SVG 片段，呈现包入口与服务、页面、API 前缀和依赖的关系。两张通用图均用 `data-node-id`、`data-status` 标注节点，以 `data-from`、`data-to` 连接节点；提供方只覆盖其中一段时，其余段自动使用通用图。 |
| `profileConfigSpecs` 和 `runtimeConfig` | 部署级配置说明和当前 Profile 值。后者的 `profileSource` 区分当前 Fiber、实例停用时保留的配置和无配置来源。`profileValues` 采用有限深度、字段数与值大小的 JSON 副本。敏感键、含认证信息的 URL、过长值及非 JSON 值以 `[已脱敏]` 代替。外置配置文件只展示其路径字段。提供方可补充同源 `panelModuleUrl` 与脱敏后的业务 `values`。 |
| `diagnostics` | 通用 Fiber 状态、缺失必需依赖、停用影响、状态提示和 `canClear`。启动失败的原始异常保存在宿主日志。提供方可补充 `summary` 和 `events`。事件可携带 `containerId`、`slotId` 与 `event` 类型。 |

仓内提供方通过 L2 的 `ensurePluginDetailRegistry(ctx)` 获取根作用域服务，以 `ctx.effect(() => registry.register(provider))` 托管注销。独立包可从 L1 导入 `pluginDetailRegistryService`，在 `ctx.inject([pluginDetailRegistryService], scope => { ... })` 的子作用域获取服务并登记，业务插件可独立启动。每个 `pluginId` 只允许一条登记，提供方卸载后对应详情段恢复为通用内容。回调按请求执行，省略或返回 `undefined` 时采用对应兜底。提供方应生成受信任的 HTML、提供同源受保护的配置模块、避免在文本或事件里记录凭据，并使用内存数据或异步 I/O。

详情页以 `/twin/plugins?plugin=<id>&tab=<tab>` 定位，`tab` 可选 `topology`、`architecture`、`config`、`diagnostics`，默认展示架构拓扑。图中的 `data-node-id` 可通过键盘和鼠标选择，SVG 节点的直属 `title` 可用「名称 · 说明」提供完整文本。图的 `data-status`、`data-from`、`data-to` 供状态色标和连接高亮使用。专属节点可用 `data-source="相对路径#标识符"` 标注真实代码位置，详情页会在节点详情面板展示该锚点。

主包各插件的功能架构图统一由 L1 `plugin-detail-diagram.ts` 的声明式构造器生成，规格集中在 `plugin-detail-diagram-specs.ts`：三列泳道按入口、处理步骤与页面接口组织，每个节点用代码锚点标明来源，由单测核对文件、标识符、边端点和节点布局。专属图仅在运行中的插件详情展示，停用、等待依赖或未装配时回落到通用图。视口交互插件自行提供两张专属图；渲染包保持独立，使用通用图。

配置页的部署级表格展示接口返回的字段说明与脱敏 Profile 值，可从现值识别 JSON 类型。详情接口未提供默认值时显示「未声明」。运行中的插件可通过 `panelModuleUrl` 提供具名 ESM 导出 `mountPluginConfigPanel(container, { pluginId, values, signal })`。有业务面板时，部署级配置默认折叠，可按需展开。`values` 为接口提供的脱敏初始业务值，配置的读取、编辑和保存由该模块负责。函数可异步挂载并返回清理函数。切换插件、退出配置 Tab 或停用时，管理页中止 `signal`、移除挂载容器并调用清理函数。轮询详情时保留现有表单和编辑中的输入。

## 资产与空间装配

资产插件由 WebServer 托管，沿用原 `management` 配置字段和数据文件。可独立挂载其入口，此时配置直接填到新条目的 `config`。与主插件并用时将主插件的 `modules.assets` 设为 `false`，避免两次初始化存储和注册路由。按桩号定位时读取主插件提供的线路快照。渲染消费者在同一读取请求里查询全部视口，资产插件负责发布版本、空间祖先、锚点和资源定位。

工程对象由资产目录的空间和摆放派生，成员查询与归属写入使用同一段校验。资产插件经可选的 `tunnelLineSnapshots` 服务取得生效段序，通过 `tunnelEngineeringObjects` 和受保护的 HTTP 路由发布读取结果。服务的 `listObjects()` 从一次目录读取中取得生效工程层级和全部摆放，供 DSH 按名称查找。受保护的装配管理页 `/twin/assembly-management` 和菜单随资产插件装卸。页面读取工程对象接口，归属与定位写入复用空间摆放入口。 [查询和写入接口](../../README.md#工程对象与-assembly-成员) · [装配管理](../../README.md#装配管理)

业务实例、类型目录和定型记录保存在 `management.dataDir` 下的 `business-objects.json`。本地定型和绑定在同一目录串行完成校验和原子替换。使用 `storageConfigFile` 时，业务仓储连接配置数据库的 `tunnel_view.business_instances`、`tunnel_view.business_types`、`tunnel_view.business_placement_types` 和 `tunnel_view.business_retired_instances`（显式删除的业务实例墓碑，防止元模型实例随自动登记复活）。定型记录使用独立修订，定型和绑定事务锁定对应类型行并校验当前空间目录快照。业务实例按实例修订和目标唯一约束写入。数据库目录为空时可读取本地种子。启用 PostgreSQL 业务仓储需要创建上述四张业务表的权限，或由部署先建表。

业务查询在有效元模型源记录尚无业务实例时，按原摆放实例号登记业务实例和绑定。后续读取已保存的业务记录，保留其状态、资料和显式解绑结果。空间或业务提交后，`tunnelEngineeringBusiness` 和受保护事件流通知本宿主的订阅者刷新读取。 [业务实例接口](../../README.md#空间节点与业务实例)

业务对象类型目录可选并入[数据字典](#数据字典插件)：设备类型与设施与构件类型里启用的条目各对应一条类型行，排在自定义类型之前。

动态装配分组保存在独立的 `management.dataDir/assembly-groupings.json`（本地）或 `tunnel_view.assembly_groupings`（PostgreSQL，单行 `id = 1`，行级 `revision` 乐观锁）；不并入资产目录 JSONB，也不复用其咨询锁。每个分组自带层数与每层名称、节点树和按摆放 ID 勾选的设备；最后一层是设备层，设备只能挂在倒数第二层的节点下。受保护接口 `/twin/api/assembly-groupings` 提供列表、详情、新建、按修订更新和删除；详情把设备 ID 解析为摆放名称，已删除的摆放标记 `missing`，不静默丢弃。写操作按 `assembly-groupings.json` 的目录串行写入或 PG 行级修订冲突返回 409，成功后通过装配事件流发布 `{ kind: 'grouping' }`。数据库后端需要建表权限，或由部署先建表并授予读写权限。 [装配管理界面](../../README.md#装配管理) · [动态分组底稿](../../docs/explanation/design/assembly-grouping-prototype/assembly-grouping.html)

## 数据字典插件

`dsh-tunnel-view/dictionaries` 依赖 `webServer`，按 profile 显式装配，拥有菜单页 `/twin/dictionaries`（「系统管理 → 数据字典」）。它不需要资产、线路域或其它业务插件，可以单独装配，也可在插件管理页启停。主包的 `cordis.patch.yml` 随 bundle 装配，条目 ID 为 `tunnel-dictionaries`；自定义装配的 Profile 可加入下面的条目。

```yaml
- insert:
    - id: tunnel-dictionaries
      name: dsh-tunnel-view/dictionaries
      config:
        stateFile: /path/to/dictionaries.json
```

`stateFile` 是本地 JSON 数据文件的绝对路径，省略时取 `$DSH_HOME/data/dictionaries.json`，测试可用 `:memory:`。指定 `storageConfigFile` 时改用 PostgreSQL：该文件是含 `databaseUrl` 的 JSON，数据保存在 `tunnel_view.dictionaries` 和 `tunnel_view.dictionary_items` 两张独立表，不进入目录的 JSONB，也不使用目录的咨询锁；表已存在时直接复用，否则需要建表权限。多个独立 profile 应各自指定数据文件或数据库。

启动时按种子补齐缺失的内置类别与条目，保留已有名称、排序和启停。旧库会自动补齐 5 类点位词表。PostgreSQL 表预建后，冷启动补种仅需 SELECT 与 INSERT 权限。所有内置类别与条目均不可删除。`point_value_type`、`point_access_mode` 和 `point_quality` 的固定协议条目可改显示名称与排序。已有的停用条目可以恢复，启用后禁止停用。其余内置条目可停用、改名和调序。

| 接口（相对 `/twin/api/dictionaries`） | 用途 |
| --- | --- |
| `GET /`、`POST /` | 列出类别，或提交 `{ code, name, remark? }` 新增类别。 |
| `PUT /:id`、`DELETE /:id` | 用 `{ name, remark, expectRevision }` 保存类别，或提交 `{ expectRevision }` 删除自定义类别及其条目。 |
| `GET /:code/items?enabledOnly=true` | 列出类别条目，可只取启用的。 |
| `POST /:code/items` | 提交 `{ key, label, sortOrder?, enabled? }` 新增条目。 |
| `PUT /:code/items/:id`、`DELETE /:code/items/:id` | 用 `{ label, sortOrder, enabled, expectRevision }` 保存条目，或提交 `{ expectRevision }` 删除自定义条目。 |

类别编码须匹配 `^[a-z][a-z0-9_]{0,63}$`，条目键须匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`，创建后不可修改。响应信封为 `{ code, data, message }`。编码或键重复、修订落后时返回 409；删除内置类别或条目、字段不合法时返回 400；未知路径返回 404；跨源写入返回 403；方法不支持返回 405。

服务 `tunnelDictionaries` 提供 `listCategories()`、`listItems(code, { enabledOnly })`、`listPlacementObjectTypes({ enabledOnly })` 和 `subscribe(listener)`。`listPlacementObjectTypes` 默认返回启用的设备类型与设施与构件类型条目。字典变更后通知订阅者，服务卸载时触发其 `signal`。 [契约源码](../../src/dictionaries-contract.ts)

资产插件经 `ctx.inject` 可选订阅该服务。`GET /twin/api/business-objects/types` 先为每个启用的条目按名称取或建一条类型行并标记 `source: "dictionary"`，再并入名称不属于任何字典条目的自定义类型，类型 `id` 因此稳定；与字典条目同名的类型不能再经 `POST /types` 新增。字典变更会触发业务目录变更事件，已打开的装配管理页随之刷新候选。停用的条目退出新候选，已定型的摆放和业务实例按原类型行解析。字典未装配或被停用时，资产退回自身的类型表，不报错；此时分不出类型行的来源，启用过后又停用的条目也已同步过类型行，会随自身类型表一并出现在候选中，字典恢复在线后退出。 [页面用法](../../README.md#数据字典)

数据源管理、设备模拟台和设备联动共用受保护的 `GET /twin/api/physical-dictionaries`。任一工作台首次装配时在宿主作用域登记接口，工作台插件启停或切库期间已打开的页面仍可读取。接口每次查找可选服务 `tunnelDictionaries`，以 HTTP 200 返回 `data.source`（`dictionaries` 或 `builtin`）及 `data.categories`。类别下的 `{ key, label, fromDictionary }` 按字典排序提供启用条目，缺失的内置标签补入默认值。字典离线、在读取期间卸载、读取失败或超出 2.5 秒时，整份词表使用默认值。PostgreSQL 词表读取在只读事务内设定语句时限，取消时丢弃在途连接。初始化补种和字典写入沿用存储连接配置。工作台挂载后读取一次聚合接口，页面可见期间每 5 秒核对变更，收到存储数据源变更通知后立即重读。字典服务在线时，模拟台从启用条目提供标准点位快捷选项。协议校验、控件类型和 3D 动作继续使用各自固定键。

## 植被配置插件

`dsh-tunnel-view/vegetation` 依赖 WebServer。插件在 `/twin/plugins?plugin=vegetation&tab=config` 提供预设库与 3D 预览、具名实例与容器 Mesh 绑定。旧地址 `/twin/vegetation-config` 对 GET/HEAD 返回 302，保留来源、实例、容器与目标面参数。插件拥有受保护的编辑器资源、树种词表和管理目录。资产和地形服务均可选，各自提供当前发布的版本、GLB SHA-256、下载地址和逐面身份。管理目录用 `assetSource` 标明来源。工程资产使用 `assets`，地形使用 `terrain`，缺省来源的旧快照和请求归于工程资产。森林服务可选，通过 `seedThreeRenderer.describe()` 提供预览模块和贴图的地址。正式大屏按容器代次调用 `resolveForContainer`，每个槽位持有自己的植被输入。`tunnel-vegetation` 广播触发大屏重新核对各槽的绑定及实例指纹。

| 接口 | 用途 |
| --- | --- |
| `GET /twin/api/vegetation/vocabulary` | 20 种旧树种的控件描述、稀疏空白草稿、地表着色器定义，可使用 ETag。 |
| `GET /twin/api/vegetation/admin` | 已保存的预设、修订、模型版本及各个 primitive 的绑定、可用渲染描述。 |
| `POST /twin/api/vegetation/admin` | 同源 JSON 写入。操作为 `create`、`update`、`delete`、`bind`、`fork-and-bind`。每次传 `expectRevision`。绑定目标含可选的 assetSource，以及 modelId、versionId、sha256、gltfNodeIndex、gltfMeshIndex 和 primitiveIndex。 |
| `GET /twin/api/vegetation/admin/export` | 下载同一修订的预设与模型绑定。 |
| `POST /twin/api/vegetation/admin/import` | 导入「导出已保存配置」生成的 JSON，提交当前目录的 `expectRevision`。逐条复用编辑校验，任一预设非法整批返回 400；与现有预设重名的追加「（导入）」后缀，仍重名跳过，不覆写已有预设；返回 `{ revision, imported, skipped }`。 |
| `GET /twin/api/vegetation/overview` | 目录修订、预设及其引用、实例、容器与孤儿绑定。以下写接口均传此目录的 `expectRevision`，冲突返回 409。 |
| `/twin/api/vegetation/presets`、`/twin/api/vegetation/instances` | GET 列表、POST 创建、PUT 或 DELETE 指定 ID。创建实例可传 `copyFromInstanceId` 同时复制逐面绑定。 |
| `/twin/api/vegetation/instances/:id/meshes`、`bindings`、`bindings/batch`、`bindings/fork` | GET 逐面目录可用 `containerId` 筛选工程与地形模型；模型 `bindingConflict` 时随响应给出 `conflictInstances`，即持有该模型旧摘要绑定的实例与各自条数；管理页据此列出其他持有实例并支持一键切换过去清理。PUT 单条绑定，批量面映射通过 POST bindings/batch 原子提交，POST bindings/fork 派生预设并绑定。 |
| `/twin/api/vegetation/containers/:id`、`/twin/api/vegetation/orphans/cleanup` | GET、PUT、DELETE 容器绑定。POST 清理已消失或代次失效的绑定。首次装配时，已有正式容器绑定默认实例，新容器手动绑定。 |
| `GET /twin/api/vegetation?modelId=…&versionId=…` | 正式生效视图。可追加 `&source=assets` 或 `&source=terrain`。模型引用地表预设时随响应提供对应定义。 |

植被插件使用共享存储配置（可显式指定 `storageConfigFile`）连接 PostgreSQL，否则使用 `stateFile` 指定的本地 SQLite 库。首次初始化优先迁入旧 SQLite 目录及其修订，没有旧目录时读取 `snapshotFile` 或随包快照。预设全局共享，每个实例独立保存逐面绑定，容器按实例、启用状态与代次解析。正式大屏和旧管理接口使用 `default` 实例。验收配置 `acceptanceEnablePresetIds` 仅覆盖正式读取视图，管理目录、导出和持久化保留保存时的开关。修改引用中的预设前可先列出受影响的面。编辑冲突、已变化的发布身份或删除仍有引用的预设返回 HTTP 409。

若曾用旧版在 PostgreSQL 建立 `vegetation_instance_mesh_bindings`，表所有者须在导入或写入超过 2147483647 的网格编号、图元索引或计数前执行一次列扩容。运行账户沿用原有读写权限。

```sql
ALTER TABLE tunnel_view.vegetation_instance_mesh_bindings
  ALTER COLUMN mesh_node_id TYPE BIGINT,
  ALTER COLUMN gltf_node_index TYPE BIGINT,
  ALTER COLUMN gltf_mesh_index TYPE BIGINT,
  ALTER COLUMN primitive_index TYPE BIGINT,
  ALTER COLUMN vertex_count TYPE BIGINT,
  ALTER COLUMN triangle_count TYPE BIGINT;
```

地形服务上线后，植被插件通过 `registerReferenceGuard` 登记删除守卫。任一版本有绑定面时，删除地形模型返回 409；删除历史版本时按版本核对，只有仍有绑定面的版本返回 409。可自由切换版本，切回后恢复原绑定。服务停用时，植被目录中已保存的地形版本保留绑定，`glbUrl` 为 `null`，管理页只读展示。资产库的绑定仍可解析。

## 正式场景装配

在「插件管理 → 插件配置项」维护环境、地形、画质和视口交互逻辑实例，在「场景容器」的对应插槽选择实例并启用。修改共享实例影响所有绑定它的容器。旧独立菜单已撤下，旧地址 `/twin/environment-presets`、`/twin/image-adjustments` 分别以 HTTP 302 转到对应插件的配置页。地形与视口交互也在插件配置项管理。

`/twin/scene?layout=<id>` 展示自定义或内置布局。扩展插件通过公开契约取得 `tunnelSceneSlotContributors`，用 `ctx.effect` 托管注册的释放函数。每个贡献者提供唯一的 `key`、刷新模式、可选广播频道与 `resolveForLayout(ids, context)`。大屏先读取 `GET /twin/api/formal-scene/contributors` 建立订阅，再读取布局。布局响应的 `contributors` 携带布局状态，各槽位的 `contributions[key]` 携带数据、扩展模块地址和完整槽位贡献的指纹。贡献者提供的资产按键归并，几何与诊断按槽位追加。

环境、图像调整与视口交互声明 `hot-update`。自定义贡献数据变化时，原槽位元素发出 `slot-contribution` 事件，`detail` 包含 `key` 和 `contribution`。地形声明 `rebuild-slot`；大屏在数据广播或恢复可见时核对布局快照。布局结构相同时，只重建输入变化的槽位，保留其余视口的模型缓冲和镜头。插件管理页启停插件后通过常驻的 `tunnel-scene-contributors` 频道通知打开的大屏重新核对布局及数据频道订阅。[ADR 0004](../adr/0004-scene-container-composition-and-plugin-instances.md)

正式大屏的工程主体取自资产服务。旧 `catalogFile` 可省略 `terrainRules`，已有数组仅供目录兼容。旧目录中地形网格引用指向的模型会从历史资产和空间摆放两处过滤，资产库继续保留原始记录。显式绑定空间时，工程主体仅取所选空间的摆放。

历史资产（`legacyAssets`）在首次初始化时入库，之后不随 `catalogFile` 更新。每条的 `tagId` 取旧运行时为该模型解析定位所用的最具体标签，即离根最远的那个，`position`、`rotation` 取该标签的参考点。模型同时直接挂在容器引用的祖先标签下时，用 `legacySpacePath` 记自根到直接父级的旧空间链；沿用原场景范围的容器按标签或这条链判定归属。同一模型挂在多级标签下时只取父标签的位置，会让各实例落在同一点。

地形贡献者按容器解析已绑定的地形实例。有效绑定在槽位的 `geometries` 中追加一项 `assetSource: 'terrain'`，其中包含版本、文件摘要、位姿及可选的 `meshPattern`。地形通过 `assets[assetKey]` 下载，地址为 `/twin/api/terrain/assets/:versionId`。槽位同时提供 `terrain` 弯曲参数和 `terrainModuleUrl`。布局的 `terrainState` 记录插件在线态及生效容器的绑定修订、版本号、文件摘要和弯曲参数。大屏收到 `tunnel-terrain` 广播或恢复可见时核对该摘要，变化后重新装配当前布局。

工程模型和地形 GLB 的下载路由同时支持 `GET` 与 `HEAD`（`HEAD` 仅从元数据作答，不开启底层对象流），响应采用 `private, no-cache` 与内容 SHA-256 ETag；支持 `?variant=optimized|preview|original` 协商保结构派生变体并通过 `x-glb-variant`、`x-glb-source-sha256`、`x-glb-variant-sha256` 校验来源与变体身份。浏览器再次访问时，经鉴权且摘要匹配即可返回 304。渲染模块按脚本内容重新验证。离线 BasisU/Draco 解码器由正式、验证、插件管理与植被配置页面同源托管于各静态前缀下的 `decoders/{basis,draco}/`。

无有效地形时，视角默认「主体自动取景」。后续批次扩大主体包围盒时，镜头随之更新。用户拖动、缩放或切换到预设后保留所选镜头。选回「主体自动取景」可恢复跟随。启用地形时，地形只扩大裁剪范围，远裁剪面下限为 45000。纯地形容器若没有预设，首次按已加载地形设置镜头，主体包围盒保持为空。

图像调整插件在插件配置项管理画质实例，在场景容器提供绑定插槽。正式场景从画质贡献者取得布局快照和每格生效设置。GPU 资源由每个视口创建和释放，以配合尺寸调整、上下文恢复和植被帧调度。两个效果都关闭时直接输出原画面；启用效果后在已绘制的画面上做后处理。当前 Bloom 筛选整幅画面的亮部，作用范围覆盖该容器的所有可见对象。

正式场景在每次组装布局时读取可选的渲染服务。响应中的 `vegetationRenderer` 给出兼容的接口主版本、发行版本、同源模块路径和贴图根目录。服务缺失、描述不可读或主版本不兼容时该字段为 `null`。旧正式模块和贴图入口由正式插件按当前服务描述转发；地表贴图已统一迁移为 WebP，旧版 `ground/*.png` 请求（含兼容入口与渲染包版本化路径）统一以 307 重定向至同名 `.webp`。[服务发现与升级次序](../adr/0001-seedthree-renderer.md)

正式页面的 import map 提供 Three 0.184.0 及其核心模块。宿主和渲染插件共享同一套几何、材质与纹理身份。正式视口在克隆和实例合批前记录 `userData.gltfPrimitive`，包括(glTF 节点、mesh、primitive)三个索引。渲染器将挂载的 mesh 与当前模型版本的已发布行匹配，创建各覆盖。宿主在主场景颜色绘制前调用更新，模型或视口退出时释放覆盖。渐进装载模型期间，有活动植被的槽位只保留一帧在 GPU 上执行，让远卡烘焙与模型加载继续推进。模型挂齐后，主画面需要透射时仍等前一帧完成。植被完成装配并提交颜色后，常规绘制最多允许两帧在途；下一次提交使用当时的镜头。栅栏由各视口独立持有，在上下文丢失或销毁时清理。

布局用 `assets:<modelId>/<versionId>` 和 `terrain:<modelId>/<versionId>` 标识 `vegetationInputs`。植被覆盖沿用模型的世界矩阵。正式视口按平直地表种植，省略可选的 `terrainBend` 回调。同一覆盖面的高度与法线查询共享地形三角形索引。每个视口可独立提供 `wind()` 和 `sunLight`；使用完整旧环境结构时，`registerSceneEnvironment(renderer, scene, { zone, resolved: { config } })` 返回该视口的注销函数。阴影策略沿用近环投射、近中环接收，随宿主灯光开关更新。

从渲染包 1.2.0 起，宿主在模块加载和环境切换时调用 `setSeedthreeMountainFog(renderer, fog, sunFrame)`，把本视口解析出的山地雾同步给树卡。雾色沿用环境预设的 sRGB 色值，太阳颜色使用灯光帧的线性 RGB。切到线性雾、关闭雾或释放视口时，宿主清除该视口的树卡山地雾。

`stats().firstDrawMs` 的 near、mid、far、element 分别记录首个含有效实例行的颜色绘制完成时间，单位是从挂载起的毫秒数；尚未发生时为 null。远卡资产以 farCards 的实际质量为准。

`stats().farBytes` 是该 renderer 已保留和在途的旧远卡纹理字节，`outerBytes` 记录更远环。兼容卡、近中树桶、元素、材质和帧缓冲另占显存。节能、均衡预算分别为 16、64 MiB，更远环预算为 128 MiB；同一纹理在两个独立 WebGL 上下文会分别上传。多格使用同一个 renderer 时共享其预算和该 renderer 最近登记的调色配置。种植、流送和资源来源见[视口适配器](../../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/viewport.ts)及 [渲染包](../../packages/dsh-seedthree-renderer/package.json)。

正式场景可与资产插件一起部署。需要线路查询或解析按桩号锚定的摆放时，同时装配主插件的线路快照。需要维护环境实例时，装配环境插件，在插件管理的「配置」页编辑。以下配置片段假设 WebServer 已在当前 profile 装配。

```yaml
- insert:
    - id: tunnel-core
      name: dsh-tunnel-view
      config:
        modules:
          assets: false
          formal: false
        lineSnapshotFiles:
          - /path/to/line-snapshot.json
        formalScene:
          environmentBindingsFile: /path/to/formal/environment.json
    - id: tunnel-assets
      name: dsh-tunnel-view/assets
      config:
        dataDir: /path/to/management
    - id: tunnel-formal-scene
      name: dsh-tunnel-view/formal-scene
      config:
        environmentBindingsFile: /path/to/formal/environment.json
        spaceBindingsFile: /path/to/formal/spaces.json
```

把原主插件的 `management` 字段内容移到资产条目，原 `formalScene` 的空间与环境绑定路径填进正式场景条目。正式场景停用时，组合插件可从同一正式仓储及历史绑定文件完成首次导入。验证场景目录的源文件与可编辑文件须对共享环境库的各宿主可读，验证插件下线后仍按该目录保护预设引用。正式场景复用原空间和预设绑定数据，正式容器页和大屏地址保持兼容。环境和验证可用各自条目按需加入。

## 正式视口操作

`dsh-tunnel-view/formal-scene-contract` 导出浏览器模块地址 `formalViewportModuleUrl` 和操作类型 `OperateFormalViewport`。在已打开的正式大屏页面内，从该地址导入 `operateFormalViewport`，传入 `viewport: { layoutId, slotId }`、`action` 和工程对象 `object: { kind, id }`。全线大屏使用 `layout-overview` 的 `screen-a`。作业三屏使用 `layout-work` 的 `screen-a`、`screen-b`、`screen-c`，依次为单体、分段、构件·设备。后台「孪生单体」工作台同时可通过同源 `BroadcastChannel`（`tunnel-formal-focus`）向已打开的正式大屏实时推送 `tunnel` / `line` / `segment` / `placement` 及百米区段（`segmentIds`）聚焦指令并回收回执，也支持经 URL 参数 `?focusObject=<kind>:<id>` 或 `?focusSegments=<id1>,<id2>` 深链直达聚焦。

| 操作 | 视口行为 |
| --- | --- |
| `select` | 用工程对象成员查询展开摆放，与该格已装配的网格按摆放 ID 匹配后显示边线，保留相机位姿。 |
| `focus` | 设置同一选中范围，按成员在场景中的世界包围盒取景并检查落位。 |
| `clear` | 清除该格选中，保留相机位姿。调用时省略 `object`。 |

成功回执 `applied` 在实际提交画面后返回，包含容器、视口实例 ID、摆放 ID 和相机位姿。`placementIds` 是该格已装配并可描边的成员，`drawnPlacementIds` 是本帧主渲染通道提交边线的成员。`select` 保留镜头，镜头之外的成员也可以被选中。`focus` 还核对取景范围入镜和成员边线提交。无可描边成员时返回 `outside-viewport` 并保留现有选择和镜头。视口未加载完成、重载或中断时返回 `unavailable`，对象不存在时返回 `not-found`，无效入参和执行失败分别返回 `invalid-request` 和 `failed`。

## DSH 对话与视口回执

正式场景插件在 DSH `tools` 服务可用时注册 `tw_assembly_view`。选中与聚焦共用 `tunnelEngineeringObjects` 和 `tunnelLineSnapshots`。重叠桩号返回 Assembly 身份和以米计的区间。续办 ID 绑定原对话和候选集，确认后沿用原操作及视口。

每份正式大屏文档通过同源受保护的 `GET /twin/api/formal-scene/client?layout=…` 建立事件流。命令只发给指定布局的唯一窗口及指定槽位。浏览器调用 `operateFormalViewport`，随后用同路径的 `POST` 上报执行结果。路由核对命令 ID、页面 ID、布局、槽位、动作和对象，并在工具结果中返回匹配的回执。页面关闭或超时导致回执缺失时，会提示无法确认执行。对越界返回，已打开且唯一的页面会检查各格实际已装配的摆放，并据此给出可用视口。

## 会话能力工作台装配

业务插件通过公开 Cordis 服务 `tunnelDialogueCapabilities.register(provider)` 登记例句、适用视口、工具和依赖。登记方以 `ctx.effect` 托管注销函数，工作台读目录时重新查询装配状态。正式场景插件登记 `tw_assembly_view` 的选中和聚焦能力；已有工具在工作台装卸期间可继续处理会话请求。

在候选源码检出运行 `npm run dialogue:runner -- --port 17864`，等待打印运行器地址、构建摘要、隔离 profile 和种子版本。命令用主包与渲染包的打包产物启动临时 DSH profile。管理工作台装配在业务 profile 中，由工作台后端调用回环运行器。给每个管理 profile 指定独立的可写 `stateFile`。示例假设该 profile 已装配 WebServer。

```yaml
- insert:
    - id: tunnel-dialogue-workbench
      name: dsh-tunnel-view/dialogue-workbench
      config:
        stateFile: /path/to/dialogue-workbench.json
        runnerUrl: http://127.0.0.1:17864/run
        profile: e2e-dialogue-runner
        seed: tiandong-dialogue-v1
```

`profile` 与 `seed` 可省略；配置后，运行器核对它们与实际隔离环境是否一致。`runnerTimeoutMs` 默认 15 分钟。存储文件保存版本和逐轮证据，由一个 DSH 实例写入。会话、WebGL 页面与固定种子使用运行器自己的临时目录。

用当前正式模型复验时，可在运行命令后加 `--scene-snapshot /path/to/snapshot.json`。清单的 `seed` 标识本次模型与空间绑定快照，`entries` 是装配该快照的 Cordis 业务插件条目。把已发布的 GLB、资产目录、线路快照和空间绑定复制到独立数据目录，配置资产插件读取该目录，并装配正式场景和渲染器。工作台的 `seed` 填清单中的标识，运行结果会记录它。省略清单时使用默认的最小测试种子。

[工作台页面](../../README.md#会话能力与用例复跑)使用同源受保护的 `/twin/api/dialogue-workbench`。读接口包含 `/catalog`、`/targets`、`/cases`、`/cases/:id`、`/suite` 与 `/runs/:id`；批次历史从 `/runs` 查询。`POST /cases` 新建草稿，`PUT /cases/:id` 带 `expectRevision` 保存后续版本。`POST /cases/:id/versions/:revision/run` 试跑，`POST /cases/:id/versions/:revision/publish` 将通过试跑的版本加入回归集。整组运行有两个入口：同步的 `POST /suite/run`，以及异步任务 `POST /suite/jobs`（运行前校验与同步入口相同；返回 202 与 `{ job }`，已有任务运行时返回 409 并在 `data.job` 附带该任务）。任务进度用 `GET /suite/jobs/:jobId` 轮询，只保留最近一个任务；`POST /suite/jobs/:jobId/cancel` 幂等，取消在两条用例之间生效，已执行的结果落盘为 `status: 'cancelled'` 并带 `error` 说明的运行记录。任务只保存在内存中，插件停用时中止且不落盘。历史失败项的入口是 `POST /runs/:id/retry-failed`，可带 `mode`：缺省 `original` 按原失败批次记录的版本复跑，返回 `{ run }`；`latest-suite` 按失败用例当前入组且未归档的版本复跑，返回 `{ run, skippedCaseIds }`，全部被跳过时返回 409。比较使用 `GET /runs/:id/compare?caseId=…`。

## 视口内核与扩展

浏览器里的 3D 视口分三层，都在 `web/` 下。

| 部分 | 位置 | 负责的能力 |
| --- | --- | --- |
| 视口内核 | [`viewport-core.js`](../../web/viewport-core.js) | WebGL 渲染器、相机与轨道控制、尺寸监听、基础环境栈（阴影、雾、天空、环境声、云）、取景、环境切换、WebGL 上下文丢失与恢复。 |
| 正式场景入口 | [`scene-viewport.js`](../../web/scene-viewport.js) | 按槽位加载独立地形扩展，在内核上装配模型合批与渐进首帧加载、植被覆盖、图像后处理、可替换拾取、选中描边与可打断运镜。 |
| 单模型验证入口 | [`verification-viewport.js`](../../web/verification-viewport.js) | 只装配内核，按 `modelUrl` 加载单个 GLB 并给出首帧回执。 |

两个入口都导出 `createSceneContainerInstance`，共有 `mount`、`setEnvironment`、`setCamera`、`focus`、`dispose` 方法。正式页面另外在 `setImageAdjustments` 更新图像调整，在 `applySelection` 应用已解析的摆放命令。页面按 `/twin/scene-verification/assets/scene-viewport.js` 加载验证入口，按 `/twin/formal-scene/assets/scene-viewport.js` 加载正式入口。

内核不认识具体场景，差异由入口以选项注入。`verticalFov`、`logarithmicDepthBuffer`、`autoFrame`、`minFar` 调整渲染与取景。模型装配与取景距离分别由以下策略控制：`mountModel(signal)` 负责下载、解析并把模型根节点放进 `placement`，返回值即 `mount()` 的结果；`frameDistance(view)` 收到按包围球算出的默认距离，返回实际采用的距离。

正式入口通过 `createRenderer` 注入每格独立的深度输出。在支持反向深度及四倍多采样浮点深度附件的 WebGL2 设备上，主画面使用反向 D32F，再把颜色解析到画布，供 Bloom 和 SMAA 读取。初始化条件不满足时使用对数深度。验证入口使用内核默认的渲染器。[正式视口深度输出](../../web/formal-depth-output.js)

正式视口按槽位登记可降级的薄玻璃。单个网格或实例批的最大投影尺寸连续 250 毫秒不超过 64 个 CSS 像素时，主绘制使用透明材质；达到 96 像素即恢复原透射。材质变体随视口释放。[远景玻璃策略](../../web/formal-glass-transmission.js)

逐帧的附加行为写成扩展对象，经 `extensions` 传入。扩展在首帧之前就位，随内核一起释放，钩子均可省略。

| 钩子 | 调用时机与约束 |
| --- | --- |
| `onInit(core)` | 就位时调用，早于首帧。在这里读取内核句柄、创建扩展自己的资源。 |
| `canDraw()` | 每帧绘制前询问。返回 `false` 时本帧推迟，`finishDeferredDraw(signal)` 等到放行后补画。 |
| `beforeDraw(frame)`、`afterDraw(frame)` | 主通道绘制前后。`frame` 携带 `camera`、`scene`、`renderer`、`canvas`、`controls`、`sunFrame` 和 `lightTarget`；改写 `frame.lightTarget` 即指定本帧灯光的注视点。 |
| `render(scene, camera, drawScene)` | 包裹主通道。`drawScene()` 执行下一层并返回业务三角数，钩子的返回值记为本帧的业务三角数；多个扩展由外到内嵌套。 |
| `onResize()` | 渲染尺寸随宿主更新之后。 |
| `onEnvironmentChanged(environment, core)` | 环境安装完成之后，含 `onInit` 之后的基线环境。 |
| `onCameraChange(defaultDraw)` | 镜头移动后的重绘请求，由第一个提供该钩子的扩展接管；未提供时内核直接重绘。 |
| `survivesContextLoss()`、`onContextLost()`、`onContextRestored()` | WebGL 上下文丢失时先调用 `onContextLost`，再询问 `survivesContextLoss`。有扩展返回 `true` 时内核等待恢复，否则中断视口并调用入口的 `onContextLost`；恢复时调用 `onContextRestored` 并补一帧。 |
| `dispose()` | 内核释放时调用，早于场景和环境栈的释放。 |

新增视口能力的约定：

1. **通用能力进内核，场景行为写扩展或策略。** 内核和验证入口不得导入 `formal-*`、专属图像后处理、图元身份、视口交互或森林实现，`check:architecture` 按导入链拦截。
2. **内核不按运行参数分流。** 两个场景的差异只出现在各自的入口文件里，内核里不留双模分支，也不认识正式场景的概念。
3. **扩展只经内核句柄协作。** 扩展不另建渲染器、相机或控制器监听；逐帧用的资源在 `onInit` 里创建，在 `dispose` 里释放。
4. **验证产物保持精简。** [`test/viewport-core.test.js`](../../test/viewport-core.test.js) 用压缩后仍保留的属性名、着色器 uniform 和 `data-*` 键对照两个构建产物，验证入口不得含正式实现。

## 独立地形插件

在「系统管理 → 插件管理 → 地形」启用后，进入「插件配置项」维护共享模型、版本和具名地形实例，也可清理孤儿绑定。在「场景容器 → 地形」选择实例、启用或解绑。宿主提供鉴权，所有地形路由均禁用响应缓存。浏览器在配置保存和启停成功后通过 `tunnel-terrain` 广播变更。架构拓扑显示实际存储模式及正式容器目录的在线状态，运行诊断保留最近 200 条事件。

| 操作 | 受保护接口 |
| --- | --- |
| 读取模型、已上传版本、实例、在线容器、绑定、孤儿及目录修订 | `GET /twin/api/terrain` |
| 创建或删除模型 | `POST /models`、`DELETE /models/:id` |
| 预留上传位 | `POST /models/:id/versions`，提交 `fileName`、`fileSize`、`version` 和模型的 `expectRevision` |
| 上传或下载 GLB | 对返回的 `uploadUrl` 使用一次 `PUT`，发布成功后从 `GET /assets/:versionId` 流式下载 |
| 切换已上传的历史版本 | `PUT /models/:id/current-version` |
| 删除已上传的历史版本 | `DELETE /models/:id/versions/:versionId`，提交模型的 `expectRevision`，返回 `{ id, versionId }` |
| 新建、复制、修改或删除实例 | `POST /instances`、`POST /instances/:id/copy`、`PUT /instances/:id`、`DELETE /instances/:id`；实例保存模型、网格前缀、位姿和弯曲参数 |
| 查询、保存或解除容器绑定 | `GET /containers/:containerId`、`PUT /containers/:containerId`（提交 `instanceId`、`enabled` 和 `expectRevision`）、`DELETE /containers/:containerId`（提交 `expectRevision`） |
| 清理孤儿绑定 | `POST /orphans/cleanup` |
| 读取、追加、清空诊断 | `GET /telemetry`、`POST /telemetry`、`DELETE /telemetry` |

表中相对路径均接在 `/twin/api/terrain` 后。修改已有行须带读取时的 `expectRevision`，新建或重建绑定使用 0。解绑保留修订号，重建后的修订号继续递增。预留上传时冻结模型修订，上传完成前模型发生变化会返回 409，可刷新后重新预留。每次成功发布都会更新当前版本。已上传的历史版本保留独立 URL 和逐面元数据，可凭模型修订删除：目标不是该模型的已上传版本返回 404，是当前发布版本返回 409 并提示先切换当前版本或删除整个模型，引用守卫按版本核对，例如植被守卫只拦仍有绑定的版本。版本记录提交后才清理对象文件，文件已缺失不阻塞删除，清理失败记入诊断。实例或在线植被守卫引用的模型、以及容器绑定引用的实例（含停用绑定），删除均返回 409。浏览器端刷新配置会保留未保存的实例草稿：服务器修订未变的草稿回填输入并标注「有未保存修改」，已变的保留草稿并提示冲突，保存一律沿用入稿时的修订。容器目录由 `tunnelFormalContainerDirectory` 实时提供，保存绑定（PUT）和清理孤儿需要目录在线。解除绑定（DELETE）在目录离线时仍可凭匹配的修订号执行。

地形复用 L2 的 GLB 头解析和连接配置读取，各自持有 PostgreSQL 连接池和 MinIO 客户端。配置文件按插件的 `storageConfigFile`、环境变量 `DSH_TUNNEL_STORAGE_CONFIG`、`${DSH_HOME}/storage-config.json` 的优先顺序查找。数据库用户需要有地形四表（`terrain_models`、`terrain_versions`、`terrain_instances`、`terrain_container_bindings`）的建表及读写权限，对象库使用配置中已存在的 bucket，键为 `terrain/<uuid>.glb`。无配置时使用 `${DSH_HOME}/data/terrain.sqlite` 与同目录下的 `terrain-assets/`。默认上传上限为 1 GiB，可通过 `maxUploadBytes` 调整。

视口扩展模块导出 `createTerrainViewportExtension({ bend, meshPattern })`。用 `attach(root)` 挂到地形模型，`bendObject(group)` 或 `bendInstanced(mesh)` 对普通摆放执行刚性位移，卸载时调用 `dispose()`。弯曲始终使用世界 XZ 平面到原点的距离，位移沿世界 Y 轴。服务调用方经 `tunnelTerrain.resolveForContainer` 取得当前版本、位姿和扩展 URL，经 `listPublishedModels` 取得模型及其 primitive 索引。

## 视口交互配置

主包默认 bundle 以 `tunnel-viewport-interaction` 装配 `dsh-tunnel-view/viewport-interaction`，可从插件管理启停。自定义 Profile 可以显式装配该入口。它只要求 `webServer`。`stateFile` 默认使用 `${DSH_HOME}/data/viewport-interaction.sqlite`，可指定绝对路径或 `:memory:`。图像调整和视口交互均可通过 `storageConfigFile` 配置 PostgreSQL。正式容器目录离线时仍可管理实例，绑定与孤儿清理需要在线目录。资产服务停用时返回相应的空候选。

`tunnelViewportInteraction.read()` 返回全局配置快照。`read(containerId)` 返回绑定实例的完整策略，未绑定时沿用默认策略。拾取规则使用 `{ kind, id }`，`kind` 为 `meta-model`、`model` 或 `placement`，ID 为正整数。装饰摆放始终穿透，策略排除项按 `skip` 穿透或 `block` 阻断。工程对象接口解析段和单体成员，待归属摆放回退到单次摆放。

插件通过 `tunnelPluginDetails` 注册架构拓扑、功能图、业务配置面板和调试读取与清空回调。配置唯一编辑入口为「插件管理 → 视口交互 → 插件配置项」。受保护的 `/twin/viewport-interaction/assets/config-panel.js` 提供具名 ESM 挂载函数，实例保存按实例修订提交完整策略；正式容器通过场景容器页单独管理绑定。停用插件会注销面板资源和专属详情，详情页恢复目录内容并提供启用入口。

正式大屏通过 `GET /twin/api/formal-scene` 的可选 `viewportInteraction: { revision, config, containerConfigs, moduleUrl }` 发现插件。`moduleUrl` 指向插件注册的受保护 ESM `/twin/viewport-interaction/assets/viewport-extension.js`。正式视口用 `setInteraction` 安装工厂，提供画布、容器 ID、槽位 ID、生命周期信号、`raycast`、`select`、`resolveBounds`、`currentCamera` 和 `animateCameraTo`。工厂返回手势重置函数，监听器随信号中止。配置通过 `tunnel-viewport-interaction` 广播、页面恢复可见和前台 15 秒轮询更新。广播可刷新后台标签页中的大屏。接口返回 404 时停止订阅，已打开的视口恢复基础单击，保留画布、模型和镜头。再次启用插件后，打开大屏时重新发现模块。

点击后的业务对象写入 `canvas.dataset.selectedObject`，已描边的摆放写入 `selectedPlacementIds`，回退时附 `selectionFallback`。默认 500ms 内两次有效点击命中同一业务对象时触发聚焦。相机距离按半径、`sizeFactor`、`minDistance` 和 `maxDistance` 计算，异常半径使用 `fallbackDistance`，落位以刚性位移后的世界包围盒为准，再应用近侧抬升。默认过渡 200ms，后台页即时落位。按下、滚轮、视角切换或程序指令可中断过渡。`operateFormalViewport('focus')` 仍按即时取景提交，核对实际入镜和描边后才返回回执。

下表路径相对 `/twin/api/viewport-interaction`。所有路由由 `webServer` 认证，返回 `{ code, data, message }` 和 `Cache-Control: no-store`。写入通过同源校验，配置写入的 `expectRevision` 必须等于最近读到的修订。修订过期或拾取规则重复时返回 HTTP 409。

| 方法与路径 | 输入与结果 |
| --- | --- |
| `GET /` | 返回 `{ revision, config, containerConfigs, extensionModuleUrl, containers }`，`containers` 为 `{ id, name }` 摘要。`containerConfigs` 提供完整的容器策略；旧版大屏通过 `config.containerOverrides` 读取选择粒度、聚焦开关和最大聚焦距离，拾取模式从全局 `config.mode` 读取。 |
| `GET /instances`、`POST /instances` | 列出实例或用名称和配置新建实例。每个实例附带 `containerIds`，列出引用它的正式容器代号。图像调整的同名子路由使用 smaa 与 bloom 布尔值。 |
| `GET /instances/:id`、`PUT /instances/:id`、`DELETE /instances/:id` | 读取、按修订保存或删除实例。删除有绑定的实例返回 409 并列出引用；默认实例受保护，删除返回 409。 |
| `POST /instances/:id/copy` | 提交源实例修订和新名称，产生独立实例。 |
| `GET /bindings/:id`、`PUT /bindings/:id`、`DELETE /bindings/:id` | 读取、保存或解除容器绑定。保存提交 instanceId、enabled 和 expectRevision，首次绑定的修订为 0。 |
| `GET /orphans`、`POST /orphans/cleanup` | 目录在线时列出或清理已失去容器的绑定。 |
| `GET /candidates` | 返回 `metaModels`、`models`、`placements` 三组策略候选，过滤装饰元模型及其摆放。`assetsAvailable` 区分候选来源离线与在线空目录。 |
| `POST /telemetry` | 提交 `{ level, message, event?, containerId?, slotId? }`。级别为 `debug`、`info`、`warn` 或 `error`，消息保留前 1024 个 Unicode 码点，时间戳由服务端生成。 |
| `GET /telemetry`、`DELETE /telemetry` | 读取或清空最近 200 条调试记录。读取可用 `?level=warn` 等级别过滤。记录只存于内存，随插件重启清空。 |

## 新域存储

启用 PostgreSQL 存储时，资产与空间目录保存在 `tunnel_view.catalog`：`id = 1` 的单行 JSONB，整份读出、整体写回，写入由 `pg_advisory_xact_lock(20261123, 4178)` 串行化。这把锁和这张表只属于 [`storage.ts`](../../src/management/storage.ts)。目录 `State` 的顶级字段冻结为 `schemaVersion`、`nextId`、`templates`、`models`、`resources`、`placements`、`spaces`，新领域不并入这份 JSONB，也不复用这把全局锁。

写入频繁的新领域在 `tunnel_view` schema 下建自己的表（`tunnel_view.<domain>_*`），由领域自己的 Repository 读写，不经过目录的连接池。每张表带 `revision` 列，写入带调用方读到的修订作为条件；影响行数为 0 即判定为冲突，返回 HTTP 409，由调用方重新读取后提交。

```ts
/** 行级乐观锁仓储的参考接口；Row 至少含 id 与 revision。 */
interface RevisionedRepository<Row extends { id: number; revision: number }, Input> {
  read(id: number): Promise<Row | undefined>
  /** 按 expectRevision 写入；期间已被他人改写时返回 null，调用方返回 409。 */
  update(id: number, expectRevision: number, input: Input): Promise<Row | null>
}
```

```sql
UPDATE tunnel_view.<domain>_rows
SET revision = revision + 1, body = $3
WHERE id = $1 AND revision = $2
RETURNING revision, body
```

[`test/storage-isolation.test.js`](../../test/storage-isolation.test.js) 冻结上述目录字段，并逐行拦截其它插件源码里的锁键和目录表引用。取舍见 [ADR 0003](../adr/0003-architecture-and-decoupling-constraints.md)。

## 装配与依赖约定

以下规则参考协枢 V2 的 `dc55333` 提交，按本仓的线路、资产和场景职责落地。 [插件开发约定](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/dsh-plugins.md) · [模块依赖约束](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/architecture.md#模块依赖约束)

1. **确定装配需求。** 需要由 profile 独立选择、替换或启停的能力才提供独立插件入口。算法、投影、共享 DTO 和显示函数放在普通模块。新增独立 bundle 须核对公开导出、`files`、patch、稳定插件 ID 与适用的宿主及 peer 版本。
2. **明确事实归属和方向。** 优先扩展拥有该事实的模块或服务。跨插件通过公开契约和 Cordis 服务协作。必需服务在入口声明，选配服务在请求时检查是否存在并保留可验证的降级。前端从受保护的 HTTP 接口取数；纯线路算法接收显式数据，由外层读取文件与宿主服务。
3. **由所有者释放资源并防止重复挂载。** 插件用 `ctx.effect` 托管路由、连接、工作台菜单登记与引用守卫的释放。返回 Promise 的插件入口 `apply` 必须声明为 `async`（Cordis 4.0.5 会将返回 Promise 的普通函数误判为构造函数 `new` 调用）。各业务插件在 `apply` 入口须检查同作用域是否已存在自身服务，阻止重复挂载冲突。
4. **验收实际装配与五层单向依赖。** `src/` 强制执行 L0（纯领域规则）→ L1（公开契约与 `domain-error`）→ L2（壳层与宿主设施）→ L3（各独立插件私有实现，横向禁止互引）→ L4（组合入口 `index` / `legacy-bundle`）默认拒绝白名单，任何新增 `src/` 模块必须登记所属层级；前端各管理领域禁止跨领域内部导入；主仓禁止穿透渲染包私有源码；双包 6 份共享配置源码由 `npm run check:shared-sync` 强制一致校验。`check:architecture`、`check:types`、`check:dead-modules` 与 `check:shared-sync` 均已纳入 `npm test`。新增 HTTP 接口统一采用 `{ code, data, message }` 信封（既有历史路由保持兼容）。详见 [ADR 0003](../adr/0003-architecture-and-decoupling-constraints.md)。[依赖检查](../../scripts/checks/check-architecture.mjs) · [孤儿检查](../../scripts/checks/check-dead-modules.mjs) · [共享同步检查](../../scripts/checks/check-shared-sync.mjs) · [入口测试](../../test/plugin.test.js) · [工作台壳层测试](../../test/workspace-shell.test.js)
5. **视口通用能力进内核，场景行为写扩展。** 正式地形、模型合批、植被、图像后处理和拾取只在正式入口里装配；内核与验证入口不依赖正式实现，也不按运行参数分流。详见[视口内核与扩展](#视口内核与扩展)。
6. **高频新域独立建表。** `tunnel_view.catalog` 与它的全局咨询锁只服务现有资产与空间目录；新增高频实体在 `tunnel_view.<domain>_*` 建独立表，用行级 `revision` 乐观锁写入，冲突返回 409。详见[新域存储](#新域存储)。
7. **通过双包公开入口运行实包 E2E。** 在隔离 DSH 实例中安装主包 `dsh-tunnel-view` 和渲染包 `dsh-seedthree-renderer` 的 tarball，使用各自的公开插件入口装配，再经公开 HTTP 接口和浏览器页面验证行为。用例及测试辅助代码禁止导入任一包的私有源码。运行方法见 [实包 E2E 运行指南](../../e2e/README.md)。
8. **插件目录与入口同源。** [`src/plugin-manager-catalog.ts`](../../src/plugin-manager-catalog.ts) 的 `pluginDirectory` 是插件管理页的单一事实源，由 `check:architecture` 联动校验。目录与主包、渲染包 `exports` 中的插件入口一一对应，契约和静态文件导出不算入口。条目的 `runtimeName`、`required` 与入口源码导出的 `name`、`inject` 逐项同序一致；入口不声明 `inject` 即无必需依赖，`inject` 引用的服务名须是字符串常量。主包入口须登记五层架构表、`publicExports` 与 `moduleId`，渲染包入口须进 `rendererEntries`。`id`、`entry`、`runtimeName` 唯一，`exclusiveWith` 指向目录中的另一个插件且双向对称。校验只读取字面量，不执行源码，遇到其它表达式按违规报告。[联动测试](../../test/architecture.test.js)

### 设备数据源与模拟定义

`dsh-tunnel-view/data-sources` 提供 `tunnelDataSources`，持有两个驱动共用的源台账、物理目录、内存遥测与采集会话。网关与模拟器通过可选注入登记工厂。兼容的来源配置路由委托台账执行行级 CAS，旧表只供升级读取。联动贡献业务引用，缺少贡献时拒绝删除。模拟器的设备与点位定义独立持久化，现场拨动可更新只读输出，平台写点校验访问属性。模拟器独立启动时依次采用当前连接中的统一台账、本地源快照或墓碑、ADR 0005 旧模拟源。早期种子标记若缺少源快照，仍从旧源恢复启停状态和修订。分库部署通过驱动注册同步台账。

删除模拟源时，台账先核对修订，再由驱动在本地事务中保存恢复记录并删除物理定义。台账提交失败会恢复原设备、点位及其修订。若进程中断，独立模拟台暂时隐藏该源，重新接入台账时按台账修订恢复或完成删除。

命令被驱动明确拒绝时立即释放派发记录。已执行和结果未明的命令保留 5 分钟，所有物理会话共用 512 个名额。满额时优先淘汰最早完成的已执行记录，若所有名额都在途或结果未明，联动在下发前返回 503，调用方可用原幂等键重试。晚到执行回执会将结果未明的记录转为可淘汰。保护期内重用已有命令号返回 409。会话淘汰过记录后，为后续命令生成独立的驱动端命令号，向业务调用方转发回执时还原其原命令号。

### 设备联动工作台与来源配置

数据源管理插件在「资源管理」登记 `/twin/data-sources`，通过驱动适配器维护源实例，展示原始值、质量、健康与逐点业务引用。编辑源实例按修订保存；更换网关 origin 时须重新填写凭据引用。
模拟器插件在「场景运维」登记 `/twin/device-simulator`，支持空白设备、模板、四类物理点位、质量、在线状态、波动、演练和回执策略。现场拨动允许修改 RO 输出。卸载模拟器会移除页面和菜单，已配置网关继续采集。

联动编辑器从活动端点的物理目录选择业务点位。每一行可设单位、状态必需项、数值缩放或枚举转换；动作槽支持旋转、可见性和故障高亮。纯监测点进入热态与装配卡。

核心插件在场景运维登记 `/twin/device-linkage`。台账使用 summary SSE，单台工作区使用 detail SSE。设备、端点、绑定、角色配置与命令共享受保护的 `/twin/api/device-runtime` 前缀（`GET /commands?bindingId=…` 返回该绑定在途或保留期内最近一条 `outcome-unknown` 回执供页面刷新恢复）。模型确认前以 `GET /module-snapshot?metaModelId=…` 读取当前发布版本。
模拟源和平台网关的兼容配置面板共用统一台账。网关仅接受凭据引用，读取时遮罩。种子首次导入模拟器定义表。手动注册的设备与点位定义同样持久化。删除仍被端点引用的源会返回 409，并列出需解绑或改指的端点。
装配管理通过中性业务详情贡献接口读取只读卡片。卸载核心插件会释放页面、菜单、贡献与正式视口扩展。

## 数据源管理与双向同步插件

`dsh-tunnel-view/storage-profiles` 依赖 `webServer`，主包 `cordis.patch.yml` 默认装配（条目 ID `tunnel-storage-profiles`），也可在自定义 Profile 独立装配或在插件管理页启停。管理界面位于「插件管理 → 数据源管理 → 配置」（`/twin/plugins?plugin=storage-profiles&tab=config`），不新增侧栏菜单。

每个命名数据源仅保存角色（`local` / `remote`）、模式（`postgres-minio` / `local-fallback`）与仓库外 `storage-config.*.json` 的绝对路径，数据库密码与对象库密钥不经由前端或接口传输，接口仅返回脱敏后的主机、库名和桶摘要。清单持久化在 `stateFile`（默认 `${DSH_HOME}/storage-profiles.json`），激活指针写入 `pointerFile`（默认 `${DSH_HOME}/active-storage-profile.json`）。所有依赖存储的有状态插件（线路里程、资产与空间、正式场景、环境、地形、画质、视口交互、植被、数据字典、统一数据源、设备模拟器、网关与联动插件）均通过 L2 [storage-settings.ts](../../src/storage-settings.ts) 统一识别当前激活数据源。双端 Docker Compose 编排、ECS 部署脚本与 SSH 加密隧道归档见 [双端存储部署说明](../../deploy/storage/README.md)。

| 受保护接口（相对 `/twin/api/storage-profiles`） | 用途 |
| --- | --- |
| `GET /`、`GET /active` | 读取数据源清单、当前激活源与顶栏环境徽章摘要。 |
| `POST /profiles`、`PUT /profiles/:id`、`DELETE /profiles/:id` | 新增、按 `expectRevision` 修改或删除非激活数据源。 |
| `POST /profiles/:id/verify` | 探测目标数据源的 PostgreSQL 连通性、`tunnel_view` 表清单/行数/修订摘要与对象库桶状态。 |
| `POST /switch` | 预检通过后切换当前激活源并热重载全部有状态业务插件，同步刷新管理台顶栏环境徽章（热重载失败自动回滚）；切至 `remote` 角色源须提交 `confirmRemote: true`。 |
| `POST /reset-active` | 解除切库覆盖、恢复 Profile / 环境变量默认存储配置并热重载业务插件。 |
| `POST /compare` | 对任意两个 `postgres-minio` 数据源执行 `tunnel_view` 逐表对账与对象清单差异对比（可选 `verifySha256: true`）。 |
| `POST /sync` | 支持**远程 → 本地（拉取同步）**与**本地 → 远程（上传同步）**：数据库在单事务内按外键拓扑顺序新建缺失表、清空并写入数据及同步序列；对象库增量复制缺失/变更对象（默认保留多余对象，勾选 `deleteExtraObjects` 时清理）。写入 `remote` 目标须提交与 `targetId` 一致的 `confirmTargetId`；若目标为当前激活库，同步完成后自动热重载业务插件。 |
