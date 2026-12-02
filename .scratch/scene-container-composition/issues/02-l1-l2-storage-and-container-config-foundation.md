# T2：L1/L2 底座——双驱动存储基座、容器插槽登记表与动态容器目录契约

- **Status**: Draft
- **Blocked by**: None（可立即开工，与 T1 并行）
- **Design Ref**: [spec.md](../spec.md)（D6、D7、D8）· [design.md §1.1, §2.1, §2.2](../design.md)

## 目标与范围

在改动任何业务插件前，先立好 L1/L2 公共契约、双驱动存储基座与架构门禁白名单，确保后续 T3～T7 零重复造轮子、零越界耦合：
1. **L2 双驱动存储基座（`src/plugin-storage.ts`）**：从 [src/terrain-storage.ts](../../../src/terrain-storage.ts) 抽取通用的 PostgreSQL 独立表（`storageConfigFile` → `DSH_TUNNEL_STORAGE_CONFIG` → `${DSH_HOME}/storage-config.json`）+ 本地 SQLite 回退（`stateFile`）连接与事务封装，严守 ADR 0003（绝不触碰 `tunnel_view.catalog` 与目录咨询锁）；
2. **L1 容器配置插槽契约（`src/container-config-contract.ts`）**：定义 `tunnelContainerConfig`、`ContainerConfigContribution`（`id`、`title`、`order`、`panelModuleUrl`、`describeContainerBinding`、`cleanupContainerBinding`）并在 `package.json` 新增公开导出 `./container-config-contract`；
3. **L2 容器配置登记表（`src/container-config-registry.ts`）**：实现根作用域单例 `ensureContainerConfigRegistry(ctx)`，支持 `ctx.effect` 托管注销、防重登记、`describeBindings` 并发汇总与 `cleanupBindings` 幂等清理；
4. **演进 `src/formal-scene-contract.ts`**：将 `FormalContainerDirectoryService` 从启动期静态数组扩展/升级为异步实时接口 `listContainers()` / `hasContainer(id)`（过渡期在实现侧兼容过渡直至 T5～T7 全部切换完成）；
5. **插件目录元数据准备**：在 `src/plugin-manager-catalog.ts` 为 `PluginDefinition` 增加 `multiInstance?: boolean` 声明字段；
6. **门禁与全景图同步**：更新 `scripts/checks/check-architecture.mjs` 的 L1/L2 白名单与 [非插件模块全景图](../../../docs/explanation/design/non-plugin-modules-panorama.html)（含 `#panorama-manifest`）。

## 允许修改路径

- `package.json`（仅 `exports` 新增 `./container-config-contract`）
- `src/plugin-storage.ts`（新增）
- `src/container-config-contract.ts`（新增）
- `src/container-config-registry.ts`（新增）
- `src/formal-scene-contract.ts`
- `src/formal-scene-plugin.ts`（同步提供 `listContainers` / `hasContainer`）
- `src/plugin-manager-catalog.ts`（增加 `multiInstance` 字段）
- `scripts/checks/check-architecture.mjs`
- `docs/explanation/design/non-plugin-modules-panorama.html`
- `test/container-config-registry.test.js`（新增）
- `test/plugin-storage.test.js`（新增）
- `test/architecture.test.js`

## B 阶段取证硬约束

- **导出命名红线**：`test/plugin-manager.test.js:69-75` 与 `check-architecture.mjs:302` 强制非 `-contract` 导出全部视为插件入口并须登记 catalog；本票新增公开导出**必须以 `-contract` 结尾**（`./container-config-contract`），并同步登记 `srcLayers`、`publicExports` 与 `moduleId`。
- **异步目录过渡**：`formalContainerDirectoryService` 现为同步 `.containers` 数组，被 4 个 `src/` 模块及 `test/legacy-bundle.test.js:183`、`test/viewport-interaction.test.js:103` 直接读取；本票扩展异步 `listContainers()` / `hasContainer(id)` 时，须与消费点同步升级或在 T3/T5～T7 切换前保持过渡兼容，避免半路断链。
- **存储隔离红线**：`test/storage-isolation.test.js:9-12` 严禁 `pg_advisory_lock(20261123, 4178)` 与 `tunnel_view.catalog` 出现在 `src/management/storage.ts` 之外。

## 验收项（AC）

- **AC4（双驱动与存储隔离）**：`plugin-storage.ts` 在 `:memory:` SQLite、本地文件 SQLite 与模拟/真实 PG 配置下均可执行事务与行级乐观锁更新；`test/storage-isolation.test.js` 持续通过，确认无任何 `tunnel_view.catalog` 或目录咨询锁引用。
- **AC5（插槽登记表生命周期）**：重复注册同 `id` 抛明确错误；注销后自动移除；`describeBindings` 与 `cleanupBindings` 在单个插件抛错或返回 `null` 时行为确定、支持重试；`check:architecture` 拦截任何 L1 反向依赖 L2/L3 或 L3 横向互引。
- **AC6（门禁与全景图绿灯）**：`npm run check:architecture`、`test/panorama-docs.test.js` 与 `npm test` 全部通过。

## 验证命令

- `npm test`
- `node --test test/container-config-registry.test.js test/plugin-storage.test.js test/architecture.test.js test/storage-isolation.test.js test/panorama-docs.test.js`
