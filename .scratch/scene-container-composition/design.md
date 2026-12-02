# 场景容器可写化、统一逻辑插件实例与装配插槽详细设计

> **本文回答什么问题**：为 [spec.md](./spec.md)（已确认 D1～D9 决策并吸收全部 6 项架构审计修复）提供可落地的模块分层、L1 契约草案、四大能力插件 100% 同构的逻辑实例表、墓碑两阶段级联删除时序、无损迁移与大屏热更新分层方案。
>
> **状态**：架构审计定稿，待随 `spec.md` 发布为正式 GitHub 工单与子工单。

---

## 1. 目标架构全景（四大能力插件 100% 同构）

```mermaid
flowchart TB
  subgraph UI["工作台前端（微内核动态聚合）"]
    PM["插件管理 /twin/plugins\n插件配置项 = 逻辑实例 CRUD（新建/复制/独立命名/参数/删除）+ 孤儿清理\n（覆盖：环境 / 地形 / 图像调整 / 视口交互，全部对内自治、不认识容器）"]
    SC["场景容器 /twin/scene-containers\n容器/布局/镜头 CRUD + 动态插槽 Tab（按 instanceId 纯引用绑定）\n（唯一对外装配总控台）"]
    FS["正式大屏 /twin/scene-overview, /scene-triple, /scene?layout=...\nViewportCore + ViewportExtension（热更新 / 重载分层）"]
  end

  subgraph L2["L2 壳层与基础设施"]
    WS["tunnelWorkspaceShell\n工作台导航"]
    PD["tunnelPluginDetails\n插件详情与内部实例面板"]
    CC["tunnelContainerConfig\n容器装配插槽 + 摘要 + 幂等清理"]
    SL["tunnelSceneSlotContributors\n大屏槽位贡献者（S4）"]
    DB["plugin-storage.ts\nPG 独立表 + SQLite 双驱动基座"]
  end

  subgraph L3["L3 独立业务插件（单 Cordis 宿主托管逻辑实例，严禁横向互引）"]
    P_FORMAL["formal-scene（单例）\nscene_containers / scene_layouts\n墓碑两阶段删除 + 大屏调度器"]
    P_ASSETS["assets（单例）\n模型/空间树/摆放\n空间多选与排除/追加解析"]
    P_ENV["environment（多逻辑实例，自持 webServer）\nenvironment_instances / container_bindings\n复用 mountEnvironmentEditor"]
    P_TERRAIN["terrain（多逻辑实例）\nterrain_models / versions\nterrain_instances / container_bindings"]
    P_IMG["image-adjustments（多逻辑实例）\nimage_adjustment_instances\ncontainer_bindings"]
    P_VI["viewport-interaction（多逻辑实例）\nviewport_interaction_instances\ncontainer_bindings"]
    P_VEG["vegetation\n植被预设 + 逐面绑定\n（按模型/地形版本，不直绑容器）"]
  end

  PM -->|内部实例面板| PD
  SC -->|动态绑定插槽| CC
  SC -->|容器/布局/镜头 CRUD| P_FORMAL
  FS -->|GET /twin/api/formal-scene| P_FORMAL

  P_ASSETS -.->|空间与模型绑定解析| P_FORMAL
  P_ENV -.->|环境实例插槽 & 内部面板| CC
  P_ENV -.-> PD
  P_TERRAIN -.->|地形实例插槽 & 内部面板| CC
  P_TERRAIN -.-> PD
  P_IMG -.->|画质实例插槽 & 内部面板| CC
  P_IMG -.-> PD
  P_VI -.->|交互实例插槽 & 内部面板| CC
  P_VI -.-> PD
  P_ENV -.-> SL
  P_TERRAIN -.-> SL
  P_IMG -.-> SL
  P_VI -.-> SL
```

### 1.1 五层归属与门禁登记清单（遵循 ADR 0003）

| 层级 | 新增 / 演进模块 | 职责说明 |
| --- | --- | --- |
| **L1 契约** | `src/container-config-contract.ts`（S2 新增） | 导出 `dsh-tunnel-view/container-config-contract`：定义 `tunnelContainerConfig`、`ContainerConfigContribution`、绑定摘要与幂等清理契约 |
| **L1 契约** | `src/slot-contributor-contract.ts`（S4 新增） | 导出 `dsh-tunnel-view/slot-contributor-contract`：定义 `tunnelSceneSlotContributors`、`SceneSlotContributor` 与 `reloadMode` |
| **L1 契约** | `src/formal-scene-contract.ts`（S2 演进） | 将静态 `containers` 升级为异步实时查询 `listContainers()` / `hasContainer(id)`（扩展 `enabled`、`templateKind`、`revision`） |
| **L1 契约** | `src/scene-assets-contract.ts`（S1 演进） | 扩展 `SceneAssetQuery` 支持空间多选与子空间/模型/摆放排除与追加，新增 `ResolvedModelSummary` |
| **L2 壳层** | `src/container-config-registry.ts`（S2 新增） | 根作用域单例 `ensureContainerConfigRegistry(ctx)`，托管插槽注册/注销、摘要查询与级联清理 |
| **L2 壳层** | `src/plugin-storage.ts`（S2 抽取） | 复用 [terrain-storage.ts](../../src/terrain-storage.ts) 的 PG/SQLite 双驱动连接与事务封装，供 `formal-scene` 及四大能力插件共用 |
| **L3 插件** | `formal-scene`、`assets`、`environment`、`terrain`、`image-adjustments`、`viewport-interaction`、`plugin-manager` | 四大能力插件 100% 同构；`scripts/checks/check-architecture.mjs` 与 [非插件模块全景图](../../docs/explanation/design/non-plugin-modules-panorama.html) 同步登记新增 L1/L2 模块 |

---

## 2. 核心 L1 契约设计草案

### 2.1 动态正式容器目录（`src/formal-scene-contract.ts` 演进）

```ts
export interface FormalContainer {
  id: string
  name: string
  enabled: boolean
  templateKind: string
  revision: number
}

/** 正式场景插件发布的实时只读容器目录（取代启动期静态数组，支持在线增删改容器）。 */
export interface FormalContainerDirectoryService {
  listContainers(): Promise<readonly FormalContainer[]>
  hasContainer(id: string): Promise<boolean>
}
```

### 2.2 容器配置插槽与幂等清理（`src/container-config-contract.ts`）

```ts
export const containerConfigRegistryService = 'tunnelContainerConfig'

/** 插件向「场景容器」详情页贡献的外部绑定插槽（纯引用实例，无容器级覆写）。 */
export interface ContainerConfigContribution {
  id: string               // 'environment' | 'terrain' | 'image-adjustments' | 'viewport-interaction'
  title: string            // 容器页 Tab 标题
  order: number
  /**
   * 插件自有、受保护的同源 ESM 模块路径。
   * 导出具名函数：
   *   mountContainerConfigPanel(host: HTMLElement, options: {
   *     containerId: string
   *     containerName: string
   *     editable: boolean
   *     signal: AbortSignal
   *   }): void | (() => void) | Promise<void | (() => void)>
   */
  panelModuleUrl: string
  /** 返回容器在本插件的绑定摘要（带自定义实例名）；未绑定返回 null。 */
  describeContainerBinding(containerId: string): Promise<string | null>
  /** 容器落墓碑后触发的幂等清理；未绑定时静默成功，支持失败重试。 */
  cleanupContainerBinding(containerId: string): Promise<void>
}

export interface ContainerBindingSummary {
  pluginId: string
  title: string
  summary: string
}

export interface ContainerConfigRegistry {
  register(contribution: ContainerConfigContribution): () => void
  list(): readonly ContainerConfigContribution[]
  describeBindings(containerId: string): Promise<ContainerBindingSummary[]>
  cleanupBindings(containerId: string): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelContainerConfig: ContainerConfigRegistry
  }
}
```

### 2.3 空间多选 + 子空间/模型/摆放微调（`src/scene-assets-contract.ts` 演进）

```ts
export interface ContainerAssetSelection {
  usesOriginal: boolean
  spaceIds: number[]
  excludeSpaceIds: number[]
  excludeModelIds: number[]
  excludePlacementIds: number[]
  includeModelIds: number[]
  includePlacementIds: number[]
}

export interface ResolvedModelSummary {
  modelId: number
  modelName: string
  versionId: number | null
  placementCount: number
  placementIds: number[]
  spaceIds: number[]
  isDecorative: boolean
  source: 'space' | 'included' | 'mixed'
  vegetationBound?: boolean
}
```

**确定性解析规则**：
1. 初始摆放集合 $S_0$：凡 `placement.spaceId` 的祖先路径命中 `spaceIds`（或 `usesOriginal` 时的默认 `tagRefs`）的摆放；
2. 扣除排除集合：$S_1 = \{ p \in S_0 \mid \text{ancestors}(p) \cap \text{excludeSpaceIds} = \emptyset \land p.\text{modelId} \notin \text{excludeModelIds} \land p.\text{id} \notin \text{excludePlacementIds} \}$；
3. 并入追加集合：$S_{\text{add}} = \{ p \in \text{allPlacements} \mid p.\text{modelId} \in \text{includeModelIds} \lor p.\text{id} \in \text{includePlacementIds} \}$；
4. 按 `placement.id` 去重合并 $S = S_1 \cup S_{\text{add}}$ 并调用 `locateAnchor`：仅成功定位且模型启用、版本有效的摆放进入 `geometries`；未摆放/缺锚点项记入 `issues`，绝不编造坐标；
5. 写入校验：`excludeModelIds ∩ includeModelIds ≠ ∅` 或 `excludePlacementIds ∩ includePlacementIds ≠ ∅` 返回 HTTP 400。

### 2.4 正式大屏槽位贡献者（S4，`src/slot-contributor-contract.ts`）

```ts
export const sceneSlotContributorService = 'tunnelSceneSlotContributors'

export type SlotReloadMode = 'hot-update' | 'rebuild-slot'

export interface SceneSlotContributor {
  key: string
  /**
   * 声明变更后的大屏刷新策略：
   * - 'hot-update'：保留 GPU 模型缓冲与相机位姿原地热更新（环境、图像调整、视口交互）
   * - 'rebuild-slot'：按需重建槽位几何与扩展（地形、空间资产）
   */
  reloadMode: SlotReloadMode
  /** 对应浏览器的 BroadcastChannel 名称（用于跨标签页联动）。 */
  broadcastChannel?: string
  resolveForLayout(containerIds: readonly string[]): Promise<{
    layoutState?: unknown
    byContainer: Record<string, {
      data?: unknown
      extensionModuleUrl?: string | null
      assets?: Record<string, { url: string; bytes: number }>
      geometries?: unknown[]
      issues?: { modelId?: number; placementId?: number; message: string }[]
    }>
  }>
}
```

---

## 3. 各插件「对内配置」与「对外绑定」完全对称表

| 插件 | `multiInstance` | 「插件管理 → 插件配置项」（对内自治：实例 CRUD + 孤儿清理） | 「场景容器 → 插槽 Tab」（对外纯引用绑定） | 左侧独立菜单页 |
| --- | --- | --- | --- | --- |
| **formal-scene** | `false` | 部署级 Profile（`storageConfigFile`、`stateFile`、`catalogFile` 种子） | 宿主自身：容器 CRUD、预置栅格布局、默认镜头、空间多选与微调 + 模型清单预览 | 保留「场景运维 → 场景容器」及大屏入口 |
| **assets** | `false` | 拓扑、架构图与 Profile 概览 | 参与「空间与模型」Tab：空间树、模型/摆放候选与解析摘要 | 保留「资源管理」4 页 |
| **environment** | `true` | **环境实例** CRUD（新建/复制/命名/删除）+ 复用 `mountEnvironmentEditor`（总览/详情与深浅主题、验证预览）+ 孤儿清理 | **环境 Tab**：启用开关 + 下拉选环境实例（显示实例名）+ 参数只读摘要 + 跳转配置链接 | **S3 取消菜单**，`/twin/environment-presets` 302 重定向至 `/twin/plugins?plugin=environment&tab=config`（透传 `?id=`） |
| **terrain** | `true` | 共享地形 GLB 模型与版本库 + **地形实例** CRUD（名称/模型/网格前缀/位姿/弯曲）+ 孤儿清理 | **地形 Tab**：启用开关 + 下拉选地形实例 + 参数只读摘要 + 跳转配置链接 | 无独立菜单（全留插件管理） |
| **image-adjustments** | `true` | **画质实例** CRUD（名称、SMAA、Bloom）+ 孤儿清理 | **图像调整 Tab**：启用开关 + 下拉选画质实例 + 效果只读摘要 + 跳转配置链接 | **S3 取消菜单**，`/twin/image-adjustments` 302 重定向至 `/twin/plugins?plugin=image-adjustments&tab=config` |
| **viewport-interaction** | `true` | **交互实例** CRUD（名称、模式、粒度、拾取规则、聚焦参数）+ 孤儿清理 | **视口交互 Tab**：启用开关 + 下拉选交互实例 + 策略只读摘要 + 跳转配置链接 | 无独立菜单（全留插件管理） |
| **vegetation** | 模型面模型 | 不变（按模型/地形版本逐面绑定） | 在「空间与模型」预览清单中只读标出植被绑定状态 | 保留「场景运维 → 植被配置」 |

---

## 4. 存储表结构与无损迁移（PG 独立表 + SQLite 双驱动）

所有表严禁触碰 `tunnel_view.catalog`，由 `test/storage-isolation.test.js` 持续守护。

### 4.1 正式容器与布局表（`formal-scene`，S2）

```sql
CREATE TABLE IF NOT EXISTS scene_containers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  template_kind TEXT NOT NULL DEFAULT 'custom',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  deleting BOOLEAN NOT NULL DEFAULT FALSE,      -- 墓碑两阶段删除标记（防止分布式部分失败）
  cameras TEXT NOT NULL DEFAULT '[]',           -- PG: JSONB
  asset_selection TEXT NOT NULL DEFAULT '{}',   -- PG: JSONB (ContainerAssetSelection)
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS scene_layouts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  builtin BOOLEAN NOT NULL DEFAULT FALSE,       -- layout-overview / layout-work 为 TRUE，禁止删除
  grid_template TEXT NOT NULL DEFAULT 'single', -- single | dual-h | dual-v | triple-work | quad
  slots TEXT NOT NULL DEFAULT '[]',             -- PG: JSONB: [{ id, name, rect, sortOrder, containerId }]
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

- **预置栅格模板（消除非法 `rect` 风险）**：自定义布局创建/编辑时从 `single`（单格）、`dual-h`（左右双格）、`dual-v`（上下双格）、`triple-work`（作业三格）、`quad`（四格矩阵）中选择，服务端按模板生成合法无重叠 `rect`。
- **容器停用护栏**：停用容器前检查是否仍被任何布局槽位引用；若仍被引用返回 HTTP 409 提示先换绑槽位；大屏遇到停用或不存在容器时，在槽位内渲染明确状态提示而非 HTTP 500。
- **动态对话路由修正**：[formal-viewport-clients.ts](../../src/formal-viewport-clients.ts) 改为通过回调读取实时 `scene_layouts`，`listen()` 允许合法自定义布局；自定义布局在 `/twin/scene?layout=<id>` 复用 [formal-scene.html](../../web/formal-scene.html) 与 [formal-scene.js](../../web/formal-scene.js)。

### 4.2 四大能力插件 100% 同构表结构（S2）

```sql
-- 1. 环境插件（自持路由与数据，原预设 UUID 原样作为 instance id）
CREATE TABLE IF NOT EXISTS environment_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  config TEXT NOT NULL,     -- PG: JSONB（完整环境参数，保持与既有 schemaVersion 1/2 兼容）
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS environment_container_bindings (
  container_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES environment_instances(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. 地形插件（共享 terrain_models / terrain_versions）
CREATE TABLE IF NOT EXISTS terrain_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  model_id BIGINT REFERENCES terrain_models(id) ON DELETE RESTRICT,
  mesh_pattern TEXT,
  position TEXT NOT NULL,   -- PG: JSONB
  rotation TEXT NOT NULL,   -- PG: JSONB
  bend TEXT NOT NULL,       -- PG: JSONB
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- terrain_container_bindings 演进为：(container_id PK, instance_id REFERENCES terrain_instances(id) ON DELETE RESTRICT, enabled BOOLEAN, revision, updated_at)

-- 3. 图像调整插件
CREATE TABLE IF NOT EXISTS image_adjustment_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  smaa BOOLEAN NOT NULL DEFAULT FALSE,
  bloom BOOLEAN NOT NULL DEFAULT FALSE,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS image_adjustment_container_bindings (
  container_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES image_adjustment_instances(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 4. 视口交互插件
CREATE TABLE IF NOT EXISTS viewport_interaction_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  config TEXT NOT NULL,     -- PG: JSONB: { mode, selectionGranularity, rules, focus }
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS viewport_interaction_container_bindings (
  container_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES viewport_interaction_instances(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

**无损迁移与向后兼容**：
- **`environment`**：库空时优先从 `editableCatalogFile`、次选 `catalogFile` 原样按原 UUID 导入 `environment_instances`；同时读取 `formalScene.environmentBindingsFile`（或目录默认 `presetId`）导入 `environment_container_bindings`；清理 `src/legacy-bundle-plugin.ts` 中原有的环境页面注册、保存接口与正式离线 `PresetReferenceProvider`，仅保留 `registerReferenceProvider` 兼容验证场景 `stage` 的删除保护；
- **`terrain` / `image-adjustments` / `viewport-interaction`**：库空或旧表升级时，自动初始化默认实例 `default`，并对历史存在差异化的容器配置按唯一组合自动生成具名迁移实例并回填 `*_container_bindings`；
- **管理态与运行态接口分离**：各插件新增 `/instances`、`/bindings`、`/orphans/cleanup` 等管理接口，同时保持大屏现有的只读生效快照接口（如 `GET /twin/api/image-adjustments` 返回 resolved `containers: [{ id, name, smaa, bloom }]`）完全向后兼容，保障无闪烁热更新不断链。

---

## 5. 墓碑两阶段删容器、删实例与孤儿清理时序

### 5.1 删除容器（墓碑先落盘 + 幂等并发清理）

```mermaid
sequenceDiagram
  participant U as 用户（场景容器页）
  participant F as formal-scene API
  participant DB as formal-scene DB
  participant CC as tunnelContainerConfig
  participant P as 在线能力插件（环境/地形/画质/交互）

  U->>F: DELETE /twin/api/formal-scene/containers/:id (expectRevision, confirmCascade=false)
  F->>DB: 检查 scene_layouts.slots 是否引用该容器
  alt 仍被布局槽位引用
    F-->>U: 409 Conflict（须先换绑对应布局槽位）
  else 无布局引用
    F->>CC: describeBindings(containerId)
    CC->>P: 并行调用 describeContainerBinding(containerId)
    P-->>CC: 返回带自定义实例名的绑定摘要
    alt 存在在线绑定且 confirmCascade=false
      F-->>U: 409 { requiresConfirmation: true, bindings: [...] }
      U->>F: 二次确认 DELETE ... (expectRevision, confirmCascade=true)
    end
    F->>DB: 单事务：校验无布局引用 + UPDATE scene_containers SET deleting = TRUE WHERE id = ? AND revision = ?
    alt revision 冲突或新增了布局引用
      F-->>U: 409 Conflict（此时尚未清理任何下游插件绑定，零撕裂）
    else 墓碑提交成功
      F->>CC: cleanupBindings(containerId)
      CC->>P: 并行调用幂等 cleanupContainerBinding(containerId)
      F->>DB: DELETE FROM scene_containers WHERE id = ? AND deleting = TRUE
      F-->>U: 200 OK（若某插件清理临时失败，保留墓碑并在下次启动/重试时续跑）
    end
  end
```

### 5.2 删除插件实例与孤儿绑定处理

1. **删除插件实例**：检查本插件 `*_container_bindings`（环境插件另加检查验证场景 `stage` 的引用守卫），存在有效引用时严格返回 **HTTP 409** 并列明引用容器；
2. **孤儿绑定清理**：插件重启或刷新面板时，调用 `tunnelFormalContainerDirectory.listContainers()` 核对 `*_container_bindings`，将已不存在的 `container_id` 标为孤儿绑定，在插件配置面板提供「一键清理孤儿绑定」按钮（`POST /twin/api/<plugin>/orphans/cleanup`）。

---

## 6. 明确不做（Out of Scope）与后续独立演进项

1. **不做 Cordis 同名多 Fiber 装配**：所有多逻辑实例均由单 Cordis 代码包宿主托管，不破坏 `plugin-manager-runtime.ts` 的同名 Fiber 冲突拦截。
2. **不做容器级参数覆盖（Override）**：严格纯引用逻辑实例，避免容器页与插件配置项出现重复参数表单与三层合并复杂度。
3. **验证场景（`scene-verification`）独立归位、不混表改造**：S3 将原混排在 `/twin/scene-containers` 中的验证容器与验证布局剥离回 `scene-verification` 插件自有入口维护（`/twin/scene-verification` 或其插件配置项），消除 `web/scene-containers.js` 对 `/twin/api/scene-stage` 的硬编码耦合，继续沿用独立验证基线目录不与正式仓储混表；环境插件通过保留原 UUID 与 `registerReferenceProvider` 保持对验证场景的完全兼容。
4. **后续独立专项 — 植被插件（`vegetation`）同构化演进**：植被存在与环境预设类似的耦合（双菜单页混排配方与 Mesh 绑定、`admin-pages.ts` 残留转发路由、单行大 JSON SQLite 存储且未接 `tunnelPluginDetails`），但因其绑定对象是「模型/地形版本的 Mesh 几何面」而非「场景容器」且编辑器体量较大，记作后续独立演进专项（拆分为 `vegetation_instances` + `vegetation_mesh_bindings` PG/SQLite 双驱动 + 配方与网格绑定分离），不阻塞当前 S1～S4 交付。
