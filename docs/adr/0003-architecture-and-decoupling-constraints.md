# 0003 架构分层、微内核解耦与跨包隔离约束

> **本文回答什么问题**：为了在后续持续迁入设备、实时看板、联动与 AI 中枢等能力时保持高拓展性，`dsh-tunnel-view` 采用哪些可机检的架构分层约束、插件解耦协议与持久化隔离红线。

## 背景

在完成前 43 批迁移及 4 轮插件拆分后，项目已具备 7 个业务插件入口与独立渲染包 `dsh-seedthree-renderer`。但在新增 `image-adjustments` 等插件时暴露出中心化菜单双轨硬编码、前端与渲染包 `tsc` 真空、跨包测试穿透子包私有源码、正式容器目录硬编码包内夹具、全局写锁串行化与单行 JSONB 扩展瓶颈。因此确立本 ADR 固化长期架构约束，并在 [工单 #15](https://github.com/wug7077-boop/dsh-tunnel-view/issues/15)（子工单 #16、#17、#18）分阶段实施。

## 决定

### 1. 五层单向依赖模型（默认拒绝白名单）

`src/` 全部模块必须归属于以下五层之一，由 `scripts/checks/check-architecture.mjs` 默认拒绝校验（未登记层级的新增模块直接报错）：

| 层级 | 职责 | 允许导入的 `src/` 层级 |
| --- | --- | --- |
| **L0 纯领域核心** | 线路里程、桩号、段投影、参考点等纯计算 | 仅 L0（零 Node I/O、零 Cordis、零 DOM） |
| **L1 公开契约与领域错误** | `*-contract.ts`、`domain-error.ts`、`scene-types.ts`、Cordis `Context` 强类型声明 | L0、L1 |
| **L2 壳层与宿主基础设施** | `web-resource.ts`、`workspace-shell.ts`、`admin-pages.ts`、`scene-config-write.ts`、只读目录解析与渲染服务发现 | L0、L1、L2 |
| **L3 独立业务插件** | `line`、`assets`、`environment`、`formal`、`verification`、`vegetation`、`imageAdjustments` 各自私有实现 | L0、L1、L2 与**本插件私有模块**（严禁横向跨导入其他 L3 插件） |
| **L4 组合兼容入口** | `index.ts`、`legacy-bundle-plugin.ts` | L0、L1、L2、允许组合的 L3 入口、L4；禁止任何下层反向导入 L4 |

### 2. 全栈可机检门禁（全部串入 `npm test`）

1. **架构边界门禁（`npm run check:architecture`）**：覆盖 `src/`、`web/`、`frontend/`、`test/`、`scripts/` 与渲染包入口；使用 TypeScript 等价相对路径与前端别名（`@shared`、`@admin`、`legacy`）解析；禁止管理页跨领域内部互引；禁止主仓穿透 `packages/dsh-seedthree-renderer/src/` 私有源码；禁止渲染包回依赖主仓源码。
2. **全栈类型门禁（`npm run check:types`）**：对根 `frontend/src` 与渲染包 `src/frontend` 执行 `tsc --noEmit`。
3. **孤儿模块门禁（`npm run check:dead-modules`）**：结合 esbuild 运行时图与 TypeScript 类型导入图扫描 `frontend/` 与渲染包 `src/frontend/`，拦截未引用源码。
4. **双包共享源码同步门禁（`npm run check:shared-sync`）**：对主包与渲染包共享的 6 份配置/色彩模块执行 SHA-256 逐字节一致校验。

### 3. 插件解耦与微内核协议

1. **微内核工作台导航（`tunnelWorkspaceShell`）**：各业务插件在 `apply(ctx)` 中用 `ctx.effect` 向根作用域共享壳层登记自身菜单与页面；新增插件无需修改既有插件或中心菜单表。
2. **反向引用守卫（`PresetReferenceProvider`）**：消费环境预设的插件主动向 `tunnelSceneEnvironment` 注册在线引用与绑定保存提供方，停用态由只读离线提供方兜底，预设管理页不认识具体场景插件。
3. **Cordis 强类型与安全生命周期**：所有跨插件服务在对应 `*-contract.ts` 通过 `declare module '@deepseek-ai/cordis'` 声明；返回 Promise 的 `apply` 必须声明为 `async`（规避 Cordis 4.0.5 `isConstructor` 误判）；各插件入口检查同作用域重复挂载并阻断；容器目录通过 `catalogFile` 与 `tunnelFormalContainerDirectory` 外置解耦。
4. **前端 ESM 契约与新增 API 规范**：禁止使用 `window.*` 全局变量拼接 React 组件与原生页面，统一以 ESM 具名导出交互；新增 HTTP 接口统一采用 `{ code, data, message }` 信封，已有历史接口保持向后兼容。

### 4. 并发写锁与高频新域持久化红线

1. **按文件分桶写锁**：本地 JSON 写入由 `serializeFileWrite(filePath, fn)` 按规范化路径分桶串行，跨文件引用完整性操作严格遵守「先全局锁 `serializeSceneWrite`，后文件锁 `serializeFileWrite`」次序，杜绝死锁与并发覆盖。
2. **异步非阻塞静态资源**：禁止在 HTTP 请求处理器中调用 `readFileSync`。
3. **高频新域独立建表红线**：PostgreSQL `tunnel_view.catalog`（`id = 1` 单行 JSONB）冻结为仅服务现有静态资产/空间目录，后续新增设备台账、测点绑定、实时状态、联动与批量控制等高频实体必须独立建表（`tunnel_view.<domain>_*`）并采用行级 `revision` 乐观锁，严禁继续写入 `tunnel_view.catalog` 或复用全局 advisory lock `pg_advisory_xact_lock(20261123, 4178)`。
4. **行级乐观锁 Repository 参考规范**：新域表带 `revision` 列，写入以调用方读到的修订为条件，影响行数为 0 即判定冲突并返回 HTTP 409，由调用方重新读取后重试；读写都由领域自己的 Repository 承担，不经过目录连接池。参考接口：

    ```ts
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

   现有目录的 `State` 顶级字段冻结为 `schemaVersion`、`nextId`、`templates`、`models`、`resources`、`placements`、`spaces`；锁键与目录表只允许出现在 `src/management/storage.ts`，由 `test/storage-isolation.test.js` 在 `npm test` 中拦截。

### 5. 视口内核与扩展拆分

`web/scene-viewport.js` 原先以 `Array.isArray(run.geometries)` 在单模型验证与正式场景之间分流，同一文件混放通用渲染能力与正式地形、模型合批、植被、图像后处理、拾取，验证入口因此也携带全部正式实现。P2 拆为三层：

1. **纯内核 `web/viewport-core.js`**：`createViewportCore(host, run, onContextLost, options)` 负责 WebGLRenderer、PerspectiveCamera、OrbitControls、ResizeObserver、GLB 解析、基础环境栈、取景、环境切换与上下文丢失恢复。内核不得导入 `formal-*`、`scene-image-adjustments.js`、`gltf-primitive-identity.js` 或任何森林实现，也不含按运行参数分流的双模分支；`check:architecture` 按导入链拦截，`test/architecture.test.js` 附反例。
2. **入口装配**：`web/scene-viewport.js` 保留为正式场景入口，新增 `web/verification-viewport.js` 为单模型验证入口，两者都导出 `createSceneContainerInstance` 与原有实例方法，HTTP 路径不变（验证作用域继续读 `/twin/scene-verification/assets/scene-viewport.js`，构建产物换成 `verification-viewport.js`）。差异以选项和两个策略注入：`mountModel(signal)` 决定模型怎么装，`frameDistance(view)` 决定镜头取多远。
3. **ViewportExtension 钩子**：`onInit`、`canDraw`、`beforeDraw`/`afterDraw`、`render`、`onResize`、`onEnvironmentChanged`、`onCameraChange`、`survivesContextLoss`、`onContextLost`/`onContextRestored`、`dispose`。扩展在首帧之前就位，随内核一起释放；正式地形、植被、图像后处理与拾取改为扩展或策略，正式入口的逐帧证据字段保持不变。

扩展约定与钩子表见 [DSH 插件约定 §视口内核与扩展](../reference/plugins.md#视口内核与扩展)。验证产物不得携带正式实现：`test/viewport-core.test.js` 以压缩后仍保留的标识符对照两个构建产物，并断言内核与验证入口源码不含正式场景概念。

## 后果

- **正面**：新增业务插件与新隧道项目接入成本大幅降低；前端类型错误、架构越界、跨包穿透与共享 Schema 漂移在本地 `npm test` 即时拦截。
- **代价**：新增 `src/` 文件必须在 `scripts/checks/check-architecture.mjs` 的层级表中声明归属；双包新增共享配置模块须在 `scripts/checks/check-shared-sync.mjs` 登记并双侧同步；新增视口入口须在视口边界的架构规则与 [`scripts/build/build-viewport.mjs`](../../scripts/build/build-viewport.mjs) 的双入口构建里登记。
