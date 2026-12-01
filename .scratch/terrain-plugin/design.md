# 地形独立插件化与动态启停 — 详细设计草稿（Design）

> **本文档定位**：配套需求澄清草稿 [spec.md](./spec.md)（分支 `xieshu/clarification/terrain-plugin`），记录独立地形插件 `dsh-tunnel-view/terrain` 的详细架构、表结构、接口契约、关键风险对策与各关联插件边界。
>
> **逐项确认进度（全部已确认 ✅）**：
> - ✅ 基础决策（`D1`–`D7`）：已确认
> - ✅ 专题 1（`D8` · 地形弯曲与视口适配）：已确认
> - ✅ 专题 2（`D9` · 地形插件存储、上传与配置面板）：已确认
> - ✅ 专题 3（`D10` · 正式场景对接与无地形 `autoFrame`）：已确认
> - ✅ 专题 4（`D11` · 资产管理解耦与历史字段清理）：已确认
> - ✅ 专题 5（`D12` · 植被插件与森林渲染包协作）：已确认
> - ✅ 专题 6（`D13` · 视口交互、插件管理目录与测试门禁）：已确认

---

## 一、如何设计：将地形拆为可动态启停的独立插件

### 1.1 总体协作与单向依赖边界

```text
                       ┌───────────────────────────────────────────────┐
                       │    dsh-tunnel-view/terrain  (L3:terrain)      │
                       │  • 独立地形 GLB 上传 / 版本 / MinIO / PG       │
                       │  • 容器绑定与远距弯曲配置（内置插件配置项 Tab）  │
                       │  • 受保护 ESM: 远距弯曲扩展 + 配置面板          │
                       │  • 提供 Cordis 服务: tunnelTerrain (L1 契约)   │
                       └──────────┬────────────────────────┬───────────┘
                                  │ optional               │ optional
                                  ▼                        ▼
        ┌──────────────────────────────────┐   ┌─────────────────────────────────┐
        │ dsh-tunnel-view/formal-scene     │   │ dsh-tunnel-view/vegetation      │
        │ (L3:formal)                      │   │ (L3:vegetation)                 │
        │ • 工程主体只查 tunnelSceneAssets  │   │ • 同时聚合两个可选发布源：       │
        │ • terrain 在线时合并地形轨与扩展  │   │   1) tunnelSceneAssets(工程模型) │
        │ • terrain 离线时 autoFrame 主体   │   │   2) tunnelTerrain(地形模型)     │
        └─────────────────┬────────────────┘   └─────────────────────────────────┘
                          │ required
                          ▼
        ┌──────────────────────────────────┐   ┌─────────────────────────────────┐
        │ dsh-tunnel-view/assets           │   │ dsh-tunnel-view/                │
        │ (L3:assets)                      │   │ viewport-interaction            │
        │ • 彻底剥离地形概念与 meshPrefixes │   │ • 地形无 placementId，天然不参与 │
        │ • 仅管工程元模型 / 模型 / 空间    │   │   工程对象拾取、描边与候选列表   │
        └──────────────────────────────────┘   └─────────────────────────────────┘
```

### 1.2 五层架构落点（遵循 ADR 0003 默认拒绝白名单）

| 层级 | 文件路径 | 职责与边界 |
| --- | --- | --- |
| **L1 契约与纯规则** | `src/terrain-contract.ts` | 导出 `terrainService = 'tunnelTerrain'`、HTTP 前缀 `/twin/api/terrain`、浏览器扩展模块地址 `/twin/terrain/assets/viewport-extension.js`、配置面板模块地址 `/twin/terrain/assets/config-panel.js`、核心 DTO 与 `declare module '@deepseek-ai/cordis'`。 |
| **L1 纯规则** | `src/terrain-rules.ts` | 远距弯曲参数校验与归一化（`enabled`、`bendStart`、`radius`、`fadeStart`、`fadeEnd`）、位姿与 `meshPattern` 校验、默认参数；零 Node I/O、零 Cordis，可供浏览器面板复用于前端校验。 |
| **L2 公共设施（下沉复用）** | `src/glb-inspect.ts` | 从 `src/management/assets.ts` 与 `src/management/model-bounds.ts` 下沉纯流式 GLB JSON 头解析与包围盒计算（提取 `meshes`、`primitives` 的 `gltfNodeIndex/gltfMeshIndex/primitiveIndex`、顶点数、三角数、包围盒），供 `L3:assets` 与 `L3:terrain` 共同复用，避免 L3 横向互引。 |
| **L3:terrain 插件入口** | `src/terrain-plugin.ts` | `export const name = 'dsh-tunnel-terrain'`，`export const inject = ['webServer']`，`export async function apply(ctx, config)`（防同作用域重复挂载）；注册受保护 HTTP 接口与静态 ESM 资源、提供 `tunnelTerrain` 服务、经 `ensurePluginDetailRegistry(ctx)` 注册插件详情（拓扑图、架构图、配置面板、诊断事件）。 |
| **L3:terrain 存储层** | `src/terrain-store.ts` | 抽象 `TerrainStore`，实现 PostgreSQL + MinIO 远端仓储与本地 SQLite + 本地文件目录回退仓储；统一行级 `revision` 乐观锁与流式上传落盘。 |
| **L3:terrain 详情图** | `src/terrain-detail-diagrams.ts` | 生成插件详情页「架构拓扑」「功能架构」SVG/HTML 片段。 |
| **浏览器端产物** | `web/terrain/viewport-extension.js`、`web/terrain/config-panel.js`、`web/terrain/config-panel.css` | 由 `scripts/build/build-viewport.mjs` 独立打包至 `dist/web/`；不进入 `verification-viewport.js`，也不再静态打进 `scene-viewport.js`。 |
| **包导出与插件目录** | `package.json`、`cordis.patch.yml`、`src/plugin-manager-catalog.ts` | `package.json` 导出 `./terrain` 与 `./terrain-contract`；`cordis.patch.yml` **默认不装配**；`plugin-manager-catalog.ts` 登记 `id: 'terrain'`、`layer: '可选'`、`bootstrap: true`，并在 `formal-scene` 与 `vegetation` 的 `optional` 中加入 `tunnelTerrain`。 |

### 1.3 L1 公开服务契约草案（`src/terrain-contract.ts`）

```ts
export const terrainService = 'tunnelTerrain'
export const terrainApiPath = '/twin/api/terrain'
export const terrainExtensionModuleUrl = '/twin/terrain/assets/viewport-extension.js'
export const terrainConfigPanelModuleUrl = '/twin/terrain/assets/config-panel.js'

export interface TerrainBendConfig {
  enabled: boolean
  /** 平直安全半径（米，以世界原点 (0,0,0) 为圆心）；dist <= bendStart 完全不变形 */
  bendStart: number
  /** 远距下弯曲率半径（米，必须 > 0） */
  radius: number
  /** 远距边缘透明淡出起始半径（米，>= 0） */
  fadeStart: number
  /** 远距边缘透明淡出结束半径（米，>= fadeStart） */
  fadeEnd: number
}

export interface ResolvedContainerTerrain {
  containerId: string
  revision: number
  extensionModuleUrl: string
  bend: TerrainBendConfig
  asset: {
    terrainModelId: number
    terrainVersionId: number
    name: string
    assetKey: string      // GLB SHA-256
    url: string           // /twin/api/terrain/assets/:versionId
    bytes: number
    position: [number, number, number]
    rotation: [number, number, number]
    transform: { upAxis: string; forwardAxis: string; scale: number; offset?: [number, number, number] }
    /** 缺省/空串表示整模型全部网格均视为地形；非空时按前缀过滤 */
    meshPattern?: string
  }
}

export interface TerrainReferenceGuard {
  id: string
  /** 删除地形模型前检查是否仍存在外部引用（如植被绑定），返回可读阻塞原因 */
  hasReferences(terrainModelId: number): Promise<string | null>
}

export interface SceneTerrainService {
  /** 正式场景组装时调用：未启用或未绑定有效地形时返回 null */
  resolveForContainer(containerId: string): Promise<ResolvedContainerTerrain | null>
  /** 供植被插件聚合已发布地形模型清单（具体身份映射在专题 5 敲定） */
  listPublishedModels(): Promise<PublishedTerrainModel[]>
  /** 反向引用守卫（如植被插件在线时登记，删除地形前拦住） */
  registerReferenceGuard(guard: TerrainReferenceGuard): () => void
}
```

---

## 二、专题 1 详细设计：地形弯曲与视口适配（✅ 已确认 · `D8`）

### 2.1 数学模型与作用范围

1. **弯曲圆心固定为世界坐标 `(0, 0, 0)`**（`originXZ = (0, 0)`），避免随相机移动或地形中心变动产生抖动。
2. **地形 Mesh（逐顶点着色器下弯 + 远距边缘淡出）**：
   - 仅注入地形资产中命中地形的 Mesh 材质（未填 `meshPattern` 时为地形模型全部 Mesh；填写时为 `mesh.name.startsWith(meshPattern)`）：
   - 顶点着色器：
     ```glsl
     float r = length(formalPoint.xz);
     float d = max(0.0, r - formalBendStart);
     if (formalBendActive > 0.5 && d > 0.0) {
       formalPoint.y -= (d * d) / (2.0 * formalBendRadius);
       transformed = (inverse(formalWorld) * vec4(formalPoint, 1.0)).xyz;
     }
     ```
   - 片元着色器（淡出）：
     ```glsl
     if (formalBendActive > 0.5 && formalFadeEnd > formalFadeStart) {
       float coverage = 1.0 - smoothstep(formalFadeStart, formalFadeEnd, length(formalTerrainWorld));
       gl_FragColor.a *= coverage;
       if (gl_FragColor.a < 0.01) discard;
     }
     ```
3. **非地形工程模型 + 实例模型（`InstancedMesh`）做刚性 Y 轴位移**：
   - 不侵入任何工程模型材质的着色器，不建额外 `customDepthMaterial`；
   - 对非地形的单个摆放根 Group：取摆放世界中心 `(cx, cz)`，计算 `d = Math.max(0, Math.hypot(cx, cz) - bendStart)`，若 `d > 0` 则将摆放矩阵沿世界 Y 轴刚性下移 `dy = -(d * d) / (2 * radius)`；在 `bendStart` 以内 `dy = 0`，坐标零改动。
   - 对非地形的 `InstancedMesh`：逐实例读取 `instanceMatrix` 的世界坐标 `(ix, iz)`，对 `r > bendStart` 的实例直接沿世界 Y 轴刚性下移 `dy`，并刷新 `instanceMatrix.needsUpdate = true` 与包围球。
   - **收益**：刚性位移直接落在 Three.js 场景图矩阵上，射线拾取、包围盒、选中线框、阴影渲染与双击聚焦天然精准对齐，远看贴合地面、近处零变形。
4. **远裁剪面保底**：仅当槽位启用了地形时保留 `minFar: 45000`；无地形时 `minFar: 0`。

### 2.2 明确移除的旧项目复杂度

以下旧逻辑从 `web/formal-scene-terrain.js`、`web/scene-viewport.js`、`web/formal-scene-selection.js` 中彻底移除：
- 高度自适应滞回状态机（`mode: 'altitude' | 'static'`、`altitude.enterHeight`、`altitude.exitHeight`）；
- 给全场景工程模型与 `outline.material` 注入弯曲着色器（`styleOutline`）及 `customDepthMaterial`；
- 选中线框弯曲包围盒与视锥球补偿（`web/formal-scene-selection.js` 的 `bendBox`、`outline.beforeDraw(bend)`）；
- 聚焦跨越高度阈值的二次重算与落位修正（`web/scene-viewport.js` 的 `frameOutline()` 二次分支、`correctLanding()`）；
- 阴影相机注视点覆盖与每帧强制刷新（`terrain.shadowTarget()`、`invalidateShadow()`）；
- `raycast()` 弯曲态特判（地形不再属于资产管理、无 `placementId`，天然不会进入工程对象拾取）。

---

## 三、专题 2 详细设计：独立存储、流式上传与配置面板（✅ 已确认 · `D9`）

### 3.1 存储隔离与数据库表结构（PostgreSQL + MinIO）

严格遵守 ADR 0003 与 `test/storage-isolation.test.js` 红线：独立连接池、独立建表、行级 `revision` 乐观锁，**严禁读写 `tunnel_view.catalog` 或使用 `pg_advisory_xact_lock(20261123, 4178)`**。

```sql
CREATE SCHEMA IF NOT EXISTS tunnel_view;

-- 1. 地形资产主表
CREATE TABLE IF NOT EXISTS tunnel_view.terrain_models (
  id                 BIGSERIAL PRIMARY KEY,
  name               TEXT NOT NULL,
  current_version_id BIGINT,
  revision           INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 地形版本与 GLB 元数据表（允许自由切换版本，保留历史版本元数据供植被按版本匹配）
CREATE TABLE IF NOT EXISTS tunnel_view.terrain_versions (
  id            BIGSERIAL PRIMARY KEY,
  model_id      BIGINT NOT NULL REFERENCES tunnel_view.terrain_models(id) ON DELETE CASCADE,
  version       TEXT NOT NULL,
  file_size     BIGINT NOT NULL,
  sha256        TEXT,
  object_key    TEXT NOT NULL,
  upload_token  TEXT,
  meshes        JSONB NOT NULL DEFAULT '[]'::jsonb,
  bounds        JSONB,
  transform     JSONB NOT NULL DEFAULT '{"upAxis":"y","forwardAxis":"z","scale":1,"offset":[0,0,0]}'::jsonb,
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (model_id, version)
);

-- 3. 正式容器地形绑定与弯曲规则表
CREATE TABLE IF NOT EXISTS tunnel_view.terrain_container_bindings (
  container_id  TEXT PRIMARY KEY,
  enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  model_id      BIGINT REFERENCES tunnel_view.terrain_models(id) ON DELETE RESTRICT,
  mesh_pattern  TEXT,
  position      JSONB NOT NULL DEFAULT '[0,0,0]'::jsonb,
  rotation      JSONB NOT NULL DEFAULT '[0,0,0]'::jsonb,
  bend          JSONB NOT NULL,
  revision      INTEGER NOT NULL DEFAULT 1,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### 3.2 MinIO 对象存储与流式上传规范

- **对象键隔离**：统一使用 `terrain/<uuid>.glb` 前缀，与资产管理 `glb/<id>` 物理隔离，共用 bucket 零冲突。
- **上传流程（沿用两阶段流式校验，上限 1 GB 可配置）**：
  1. `POST /twin/api/terrain/models/:id/versions`：校验 `.glb` 后缀与文件大小（默认上限 `1024 * 1024 * 1024` 字节，支持 `config.maxUploadBytes` 覆盖），预留版本记录并返回带一次性 `uploadToken` 的 `uploadUrl`。
  2. `PUT /twin/api/terrain/assets/:versionId?upload=<token>`：校验同源与 token → 流式写入临时文件并同步计算 SHA-256 与字节长度校验 → 调用 L2 `inspectGlbStream` 校验 GLB 头（拒绝外链纹理/缓冲）并提取 `meshes/primitives/bounds` → `fPutObject` 推送 MinIO（或本地模式原子移动至 `terrain-assets/`）→ 事务落库写入 `sha256`、`meshes`、`bounds`、清空 `upload_token`，并将该版本置为 `current_version_id`。
  3. 临时文件在 `finally` 中必删；异常或中断不留脏发布记录。

### 3.3 动态启用时的 `storageConfigFile` 三级解析

由于插件默认不写入 `cordis.patch.yml`（注：Cordis/插件管理中若写 `disabled: true` 会阻止运行时手动启用），首次在「插件管理」点击启用时 `config` 可能为空。存储配置按以下三级解析：
1. 插件自身 `config.storageConfigFile`（显式 Profile 装配时优先）；
2. 环境变量 `DSH_TUNNEL_STORAGE_CONFIG` 指向的文件，或默认路径 `${DSH_HOME}/storage-config.json`（文件存在时自动使用 PG + MinIO）；
3. 以上皆不存在时自动降级到本地 `${DSH_HOME}/data/terrain.sqlite` + `${DSH_HOME}/data/terrain-assets/`（测试支持 `stateFile: ':memory:'`）。

### 3.4 HTTP API 与版本/删除守卫规则

所有接口经 `webServer` 受保护鉴权，响应采用 `{ code, data, message }` 信封与 `Cache-Control: no-store`，写接口做同源校验与 `expectRevision` 乐观锁（冲突返回 409）：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /twin/api/terrain` | 返回地形模型与版本列表、正式容器列表（优先 `tunnelFormalContainerDirectory`，降级 `catalogFile`）、各容器绑定及全局修订。 |
| `POST /twin/api/terrain/models` | 新建地形模型条目（名称唯一性/非空校验）。 |
| `POST /twin/api/terrain/models/:id/versions` | 预留版本上传位，返回 `uploadUrl` 与 `versionId`。 |
| `PUT /twin/api/terrain/assets/:versionId?upload=…` | 流式上传 GLB 并解析网格，成功后设为当前版本。 |
| `GET /twin/api/terrain/assets/:versionId` | 受保护流式下载 GLB（供正式大屏与植被预览加载）。 |
| `PUT /twin/api/terrain/models/:id/current-version` | **自由切换生效版本**（带 `expectRevision`；旧版本元数据与历史植被绑定保留，切回即恢复）。 |
| `DELETE /twin/api/terrain/models/:id` | 删除地形前先检查：① 是否仍被任意容器绑定；② 调用全部在线 `TerrainReferenceGuard.hasReferences(id)`（如植被绑定）；任一命中返回 409 拒绝删除。 |
| `PUT /twin/api/terrain/containers/:containerId` | 保存容器的 `enabled`、绑定 `modelId`、可选 `meshPattern`、`position/rotation` 与 `bend` 参数（`expectRevision` 409 校验）。 |
| `GET/POST/DELETE /twin/api/terrain/telemetry` | 内存环形缓冲区（最近 200 条）记录上传、切换与视口地形诊断事件，接入插件详情「运行诊断」Tab。 |

### 3.5 配置面板落点（方案 B）

- 不新增一级侧栏菜单；通过 `tunnelPluginDetails` 在「系统管理 → 插件管理 → 地形 → 插件配置项」Tab 挂载 `/twin/terrain/assets/config-panel.js`（导出 `mountPluginConfigPanel(container, { pluginId, values, signal })`）：
  - **区块 1 · 地形 GLB 管理**：新增地形、选择 `.glb` 文件流式上传（带进度反馈，组件卸载/切换 Tab 时沿 `signal` 中止上传）、查看版本列表（体积、Mesh 数、SHA-256）、一键切换生效版本、删除未引用地形；
  - **区块 2 · 容器绑定与远距弯曲**：按容器选择地形与启用开关、可选填写 `meshPattern`、配置位姿和 `{ enabled, bendStart, radius, fadeStart, fadeEnd }`，保存后发送 `BroadcastChannel('tunnel-terrain')`。

### 3.6 专题 3 详细设计：正式场景对接与无地形 `autoFrame`（✅ 已确认 · `D10`）

1. **后端双轨组装（`src/formal-scene.ts`）**：
   - **工程主体轨**：`tunnelSceneAssets.resolve(...)` 仅查询工程空间摆放与非地形历史资产；
   - **地形轨（可选）**：调用 `ctx.get(terrainService)?.resolveForContainer(containerId)`。插件未启用、容器未开启或未上传 GLB 时返回 `null`；启用时合并地形资产条目（下载 URL `/twin/api/terrain/assets/:versionId`、`assetKey: sha256`、位姿、可选 `meshPattern`，**不带 `placementId`**）、远距弯曲参数 `{ enabled, bendStart, radius, fadeStart, fadeEnd }` 及浏览器扩展路径 `/twin/terrain/assets/viewport-extension.js`。
   - **空容器兜底**：容器既无工程主体又无地形时给出清晰提示（区分「未绑定工程主体且地形未启用」）。
2. **浏览器视口按需加载（`web/scene-viewport.js`）**：
   - 不再静态 `import` 地形弯曲实现；仅当 `slot.terrain` 存在时按需动态 `import(terrainModuleUrl)`；
   - 地形 Mesh 仅扩大远裁剪球 `loadedBounds`，不计入工程主体 `focusBounds`；启用地形时设置 `minFar: 45000`，无地形时 `minFar: 0`；
   - 地形加载后挂载远距弯曲着色器，并对非地形模型/实例模型执行超过 `bendStart` 的 Y 轴刚性位移。
3. **无地形 `autoFrame` 与渐进补取景**：
   - 未启用地形的槽位强制 `autoFrame: true`，忽略依赖大地形的旧高空「总览」初始镜头；
   - 多批次渐进加载期间，只要用户尚未手动操作镜头或切换预设（`core.autoFrame === true`），后续批次扩大 `focusBounds` 时自动补调 `core.frameBounds()`，确保最终镜头完整贴边框住全部工程主体；
   - 顶部视角预设下拉保留已有预设（如「恩上大桥」），无地形时首项增加并默认选中「主体自动取景」。
4. **已打开大屏的热重载通知（`web/formal-scene.js`）**：
   - 地形配置面板保存或「插件管理」启停 `terrain` 插件时，发送 `BroadcastChannel('tunnel-terrain')`；
   - 大屏监听该频道并辅以切回前台（`visibilitychange`）核对最新地形状态/修订；检测到地形开关、版本或弯曲参数变化即调用 `requestScene()` 干净重载布局，零显存/着色器残留。

### 3.7 专题 4 详细设计：资产管理解耦与历史字段清理（✅ 已确认 · `D11`）

1. **契约与实现彻底去地形化**：
   - 从 `src/scene-assets-contract.ts` 移除 `SceneAssetQuery.meshPrefixes` 与 `SceneAsset.terrainPattern`；
   - 从 `src/management/scene-assets.ts` 移除地形前缀匹配及「地形资源中缺少网格前缀」报错逻辑；
   - `dsh-tunnel-view/assets` 与 `dsh-tunnel-view/terrain` 双向零依赖。
2. **随包目录清理 + 外部旧 `catalogFile` 兼容防漏**：
   - 清理随包 `fixtures/formal-scene/catalog.json`：移除 `scene-s0` 的 `meshRefs`、`legacyAssets` 中的地形项（`modelId: 1`，保留其余非地形 `legacyAssets` 如林带 `9757`），`terrainRules` 置空；
   - `src/formal-scene-directory.ts` 的 `loadFormalCatalog` 将 `terrainRules` 设为可选数组（缺省按 `[]`）；
   - `src/formal-scene.ts` 对外部旧 `catalogFile` 做防漏兜底：若仍残留 `assetRefs.meshRefs`（如 `role: 'terrain'`），自动从 `legacyAssets` 排除对应 `modelId`，杜绝旧地形经资产通道漏出。
3. **存量资产库数据零自动删改**：
   - 不自动删除或静默迁移历史资产库里的旧地形模型记录；验收地形时由操作员在地形插件配置面板独立上传。

### 3.8 专题 5 详细设计：植被插件与森林渲染包协作（✅ 已确认 · `D12`）

1. **双源发布清单聚合与 `assetSource` 身份隔离**：
   - `dsh-tunnel-view/terrain` 通过 `tunnelTerrain.listPublishedModels()` 暴露已发布地形模型与逐面 primitive 清单（`glbUrl` 为 `/twin/api/terrain/assets/:versionId`）；
   - `dsh-tunnel-view/vegetation` 在 `GET /twin/api/vegetation/admin` 同时可选聚合 `tunnelSceneAssets`（`assetSource: 'assets'`）与 `tunnelTerrain`（`assetSource: 'terrain'`），两者均声明为可选依赖；
   - 植被契约与存储引入可选来源域 `assetSource?: 'assets' | 'terrain'`（缺省视为 `'assets'`，完全向后兼容已有 SQLite 快照与旧 API），内部键升级为 `${assetSource}:${modelId}/${versionId}`，`hasBindings` / `resolve` 与 `/twin/api/vegetation` / `POST /admin` 均支持该域，彻底消除与资产库自增 ID 的主键碰撞；管理端对地形模型显示「地形」标识。
2. **反向引用守卫与停用降级**：
   - 植被插件经 `ctx.inject([terrainService], ...)` 可选向 `tunnelTerrain.registerReferenceGuard()` 登记守卫：切换地形版本自由放行（按新旧版本独立匹配，历史绑定保留），删除地形模型前若仍有植被绑定则拦截返回 409；
   - 停用地形插件时：正式大屏普通工程模型（如林带）植被照常渲染；植被后台保留历史地形绑定不丢失，该地形模型 `glbUrl` 为 `null` 并提示地形插件未启用（暂不可预览或新建地形绑定），重新启用后立即恢复。
3. **森林渲染包 `dsh-seedthree-renderer` 零改动**：
   - 正式视口传给 `mountSeedthreeCover` 的 `terrainBend` 回调直接传 `null`（平直种植），不改渲染包、不增加双包联动发版；近中景平直区（`dist <= bendStart`）树木完全贴地，极远 `bendStart` 以外背景淡出区不做额外树位弯曲适配。

### 3.9 专题 6 详细设计：视口交互、插件管理目录与测试/门禁收口（✅ 已确认 · `D13`）

1. **插件管理目录与启停通知**：
   - `src/plugin-manager-catalog.ts` 新增 `id: 'terrain'`（`name: '地形'`、`entry: 'dsh-tunnel-view/terrain'`、`runtimeName: 'dsh-tunnel-terrain'`、`layer: '可选'`、`bootstrap: true`、`services: ['tunnelTerrain']`、`required: ['webServer']`、`optional: ['tunnelFormalContainerDirectory']`）；
   - `formal-scene` 与 `vegetation` 的 `optional` 中均加入 `'tunnelTerrain'`，停用地形仅提示失去可选能力，绝不卸载两插件；
   - `web/plugin-manager.js` 在启用或停用 `terrain` 插件后发送 `BroadcastChannel('tunnel-terrain')`，驱动已打开大屏即时重载。
2. **视口交互插件（`dsh-tunnel-view/viewport-interaction`）**：
   - 运行时零改动（地形无 `placementId`，天然不进入拾取过滤与工程对象候选，远距刚性位移直接反映在场景图矩阵中）；
   - 仅更新 `src/viewport-interaction-detail-diagrams.ts` 中旧文案「跳过弯曲地形网格」为「仅拾取带摆放身份的工程模型」。
3. **架构检查、构建与文档全景图同步**：
   - `scripts/checks/check-architecture.mjs` 登记 `L1`（`terrain-contract.ts`、`terrain-rules.ts`）、`L2`（下沉的 `glb-inspect.ts`）、`L3:terrain`（`terrain-plugin.ts`、`terrain-store.ts`、`terrain-detail-diagrams.ts`）及边界隔离规则、`publicExports`、`moduleId`；
   - `package.json` 导出 `./terrain` 与 `./terrain-contract`，`files` 排重 `web/terrain`；`cordis.patch.yml` 保持不默认装配；
   - `scripts/build/build-viewport.mjs` 独立打包 `web/terrain/viewport-extension.js` 与 `web/terrain/config-panel.js`；
   - 同步更新 `docs/reference/plugins.md` 及两张全景图 HTML（含 `#panorama-manifest`，确保 `test/panorama-docs.test.js` 通过）。
4. **测试与验收回归收口**：
   - 新增 `test/terrain.test.js`：覆盖本地 SQLite 与 PG/MinIO 仓储契约、1 GB 限额与两阶段流式上传、`storageConfigFile` 三级解析、乐观锁 409、版本切换与植被删除守卫、远距弯曲/刚性位移数学、`autoFrame` 渐进补取景、旧外部 `catalogFile` 防漏；
   - 更新 `test/viewport-core.test.js` 与 `e2e/specs/01-packed-assembly.spec.mjs`：校验 `scene-viewport.js` 不再静态内置弯曲着色器，弯曲着色器位于独立 `terrain` 扩展产物，且 `verification-viewport.js` 仍绝对纯净；
   - 适配 `e2e/specs/13-viewport-interaction.spec.mjs` 与 `scripts/verify/verify-formal-scene.mjs` 并补齐地形动态启停闭环（默认无地形 `autoFrame` → 插件管理手动启用并上传绑定 → 远距弯曲与刚性位移生效 → 动态停用恢复无地形）。

---

## 四、落地前必须注意的 5 个关键坑点与对策

| # | 关键坑点 | 问题根因 | 本方案对策 |
| --- | --- | --- | --- |
| **1** | **地形资产“双通道”漏出风险** | 此前地形既可经 `catalog.legacyAssets` 强行注入，也可能被挂在资产库 `state.placements` 下；若只关一个通道，停用地形插件后地形会漏出当普通模型渲染（还挡点击、破坏包围盒）。 | 地形彻底脱离资产管理（`D2`），仅在地形插件独立上传存储；地形渲染条目不带 `placementId`；正式场景 `selectSlot` 移除 `terrainModels` 强行注入逻辑；资产契约清理 `meshPrefixes`/`terrainPattern`。 |
| **2** | **停用地形后全线纵览高空镜头与首帧校验失败** | `scene-s0` 在 `catalog.json` 配了高空 1687m「总览」镜头，原先靠大地形保证首帧必画三角面；停用地形后主体可能很小或落出视锥，触发 `web/scene-viewport.js` 抛错「初始镜头未绘制模型三角面」。 | 槽位无地形时强制 `autoFrame: true`（`D6`），忽略高空总览初始位姿，按工程主体 `focusBounds` 贴边取景，并在多批次渐进加载期间（用户未手动动镜头前）自动补取景（`D10` 细化）。 |
| **3** | **已打开大屏动态启停导致的 GPU/着色器/植被残留** | 地形启停牵动大 GLB 显存、地形植被 covers、远距主体刚性位移与裁剪球，原地热插拔极易泄漏显存或导致状态不一致。 | 沿用空间绑定变更成熟模式：地形启停或配置变更通过 `BroadcastChannel('tunnel-terrain')` + 前台可见态核对，触发 `requestScene()` 干净重载当前布局，零残留（`D10` 细化）。 |
| **4** | **默认停用 + 运行时一键启用时拿不到 PG/MinIO 配置** | 经查 `src/plugin-manager-runtime.ts`，Profile 中写 `disabled: true` 会导致插件管理禁止运行时启用；而移出 `cordis.patch.yml` 用 `bootstrap: true` 首次启动时 `config` 为 `undefined`。 | `cordis.patch.yml` 不装配地形插件，目录设 `bootstrap: true`；`storageConfigFile` 采用三级解析（`config.storageConfigFile` → `DSH_TUNNEL_STORAGE_CONFIG` / `${DSH_HOME}/storage-config.json` → 本地回退），确保手动一键启用即自动接入 PG + MinIO（`D9` 已确认）。 |
| **5** | **地形脱离资产管理后与植被插件的 ID 冲突与离线降级** | 植被插件目前用 `(modelId: 正整数, versionId: 正整数)` 唯一索引模型并只读 `tunnelSceneAssets.listPublishedModels()`；地形独立建表后若自增 ID 从 1 起，会与资产库普通模型撞号。 | 地形插件暴露只读清单供植被可选聚合，并设计防碰撞的身份隔离/映射方案；地形停用时植被后台保留历史绑定快照（仅禁用地形预览/新建绑定），大屏普通林带植被照常平直渲染（`D12` 细化）。 |

---

## 五、建议交付拆解（供建工单与分步实施参考）

全部 6 项专题已确认完备，后续实施可按以下顺序推进（或拆为 2–3 张循序渐进的工单）：

1. **阶段 1 · L2 下沉 + 地形插件底座与存储（`dsh-tunnel-view/terrain`）**
   - 下沉 `src/glb-inspect.ts`（L2）并让 `src/management/assets.ts` 复用；
   - 实现 `src/terrain-contract.ts`、`src/terrain-rules.ts`、`src/terrain-store.ts`（PG + MinIO + 本地 SQLite 回退 + 三级 `storageConfigFile` 解析）、`src/terrain-plugin.ts`、`src/terrain-detail-diagrams.ts`；
   - 实现 `web/terrain/config-panel.js` / `.css`（内置「插件管理 → 地形 → 插件配置项」Tab，含流式上传、版本切换、容器绑定与弯曲配置）与 `web/terrain/viewport-extension.js`（世界原点 `(0,0,0)` 远距下弯 + 淡出 + 非地形模型/实例模型 Y 轴刚性位移）；
   - 完成 `package.json`、`scripts/build/build-viewport.mjs`、`src/plugin-manager-catalog.ts`、`web/plugin-manager.js`、`scripts/checks/check-architecture.mjs` 登记与 `test/terrain.test.js`。
2. **阶段 2 · 正式场景对接、资产解耦与无地形 `autoFrame`**
   - 改造 `src/formal-scene.ts`（双轨组装 + 外部旧 `catalogFile` 地形防漏）、`src/formal-scene-directory.ts`（`terrainRules` 可选）、`fixtures/formal-scene/catalog.json` 清理；
   - 剥离 `src/scene-assets-contract.ts` 与 `src/management/scene-assets.ts` 中的 `meshPrefixes` / `terrainPattern`；
   - 改造 `web/scene-viewport.js`、`web/formal-scene-selection.js`、`web/formal-scene.js`（移除旧高度滞回/线框弯曲/阴影与聚焦补偿，实现按需 `import` 地形扩展、无地形 `autoFrame` 渐进补取景、默认「主体自动取景」与 `BroadcastChannel('tunnel-terrain')` 热重载）。
3. **阶段 3 · 植被双源聚合、文档全景图与全量测试/E2E 收口**
   - 改造 `src/vegetation-contract.ts`、`src/vegetation-store.ts`、`src/vegetation-management.ts`、`src/vegetation-plugin.ts`、`web/vegetation-admin.js`、`web/formal-vegetation.js`（引入 `assetSource` 来源域、双源聚合、反向删除守卫、停用地形降级）；
   - 更新 `src/viewport-interaction-detail-diagrams.ts`、`docs/reference/plugins.md`、两张全景图 HTML；
   - 更新 `test/viewport-core.test.js`、`e2e/specs/01-packed-assembly.spec.mjs`、`e2e/specs/13-viewport-interaction.spec.mjs`、`scripts/verify/verify-formal-scene.mjs`，运行 `npm test` 与 E2E 验证全链路闭环。
