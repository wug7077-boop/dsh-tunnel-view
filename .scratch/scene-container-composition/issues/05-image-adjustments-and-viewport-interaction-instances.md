# T5：标杆插件——`image-adjustments` 与 `viewport-interaction` 逻辑实例自治 + 容器插槽

- **Status**: Draft
- **Blocked by**: T2, T4
- **Design Ref**: [spec.md](../spec.md)（D3、D4、D5、D6、D7）· [design.md §3, §4.2](../design.md)

## 目标与范围

以 `image-adjustments` 和 `viewport-interaction` 作为首批标杆插件，打通「PG/SQLite 双驱动逻辑实例 + 插件详情内部实例面板 + 容器纯引用插槽 + 构建/打包/架构图锚点 + 侧栏收敛重定向」全链路：
1. **`image-adjustments` 升级**：
   - 基于 `plugin-storage.ts` 建双驱动表 `image_adjustment_instances(id, name, smaa, bloom, revision)` + `image_adjustment_container_bindings(container_id, instance_id, enabled, revision)`，自动无损迁移旧 `image_adjustments` 表（差异组合自动生成具名迁移实例）；
   - 移除 `catalogFile` 兜底，改为实时消费 `FormalContainerDirectoryService`；
   - 新增管理接口（`/instances` CRUD + 复制 + 删除 409 引用保护、`/bindings/:containerId`、`/orphans/cleanup`），同时保持 `GET /twin/api/image-adjustments` 只读生效快照（`containers: [{ id, name, smaa, bloom }]`）完全向后兼容大屏 15 秒无闪烁热更新；
   - 接入 `tunnelPluginDetails`（提供内部实例管理面板）与 `tunnelContainerConfig`（提供容器纯引用插槽 + `describeContainerBinding` + `cleanupContainerBinding`）；
   - **取消「场景运维 → 图像调整」左侧顶级菜单**，原 `/twin/image-adjustments` 改为 302 重定向至 `/twin/plugins?plugin=image-adjustments&tab=config`；
   - 修改被引用实例或容器绑定后广播 `tunnel-image-adjustments`，触发同源大屏原地热更新。
2. **`viewport-interaction` 升级**：
   - 基于 `plugin-storage.ts` 建双驱动表 `viewport_interaction_instances(id, name, config, revision)` + `viewport_interaction_container_bindings(container_id, instance_id, enabled, revision)`，自动无损迁移原全局配置与 `containerOverrides`；
   - 移除 `catalogFile` 兜底；
   - `web/viewport-interaction/config-panel.js` 剥离全部容器覆写表单，升级为纯内部交互实例 CRUD + 孤儿绑定一键清理；
   - 新增容器插槽面板 `web/viewport-interaction/container-panel.js` 并注册至 `tunnelContainerConfig`；
   - 保持 `tunnelViewportInteraction.read(containerId)` 与大屏热更新接口向后兼容。
3. **打包、元数据与功能图同步**：
   - 更新 `scripts/build/build-viewport.mjs` 与 `package.json` 的 `files` 白名单；
   - 更新 `src/plugin-manager-catalog.ts`（标记 `multiInstance: true`，更新页面/API 描述）与 `src/plugin-detail-diagram-specs.ts` / `src/viewport-interaction-detail-diagrams.ts` 代码锚点。

## 允许修改路径

- `src/image-adjustments-plugin.ts`、`src/image-adjustments-store.ts`（新增）、`src/image-adjustments-contract.ts`
- `src/viewport-interaction-plugin.ts`、`src/viewport-interaction-store.ts`、`src/viewport-interaction-contract.ts`、`src/viewport-interaction-detail-diagrams.ts`
- `src/admin-pages.ts`（移除 `imageAdjustments` 菜单项，保留 `/twin/image-adjustments` 302 重定向）
- `src/plugin-manager-catalog.ts`、`src/plugin-detail-diagram-specs.ts`
- `web/image-adjustments/**`（内部配置面板 + 容器插槽面板）、`web/viewport-interaction/**`
- `scripts/build/build-viewport.mjs`、`scripts/checks/check-architecture.mjs`、`package.json`（仅 `files`）
- `test/image-adjustments.test.js`、`test/viewport-interaction*.test.js`、`test/plugin-manager.test.js`、`test/workspace-shell.test.js`、`test/plugin.test.js`、`test/legacy-bundle.test.js`
- `docs/explanation/design/*prototype*/*.html`（同步原型导航栏移除「图像调整」链接，及更新视口交互原型）
- `scripts/verify/verify-open-design.mjs`
- `e2e/harness/seed-minimal.mjs`
- `e2e/specs/01-packed-assembly.spec.mjs`、`e2e/specs/02-workspace-shell.spec.mjs`、`e2e/specs/04-image-adjustments.spec.mjs`、`e2e/specs/13-viewport-interaction.spec.mjs`

## B 阶段取证硬约束

- **构建产物隔离**：`scripts/build/build-viewport.mjs:23-26` 中每个插件面板须落独立子目录（`dist/web/image-adjustments/`、`dist/web/viewport-interaction/`），禁止复用根 `config-panel` 名冲突；同步更新 `src/admin-pages.ts:152-166` 的 `built` 集合与 `package.json` 的 `!web/<plugin>` 排重。
- **302 与菜单全等同步**：`e2e/specs/01-packed-assembly.spec.mjs:39-42,73`（`redirect: 'manual'` 判 200）、`02-workspace-shell.spec.mjs:9-20,49-51`、`test/workspace-shell.test.js`、`test/legacy-bundle.test.js:91-104,127-133`、`test/plugin.test.js:66-78` 与 `scripts/verify/verify-open-design.mjs:28,58-60` 必须同批更新为期望 302 及新菜单。
- **架构图代码锚点**：`test/plugin-manager.test.js:482-523` 逐符号校验 `plugin-detail-diagram-specs.ts` 中的 `file#symbol` 锚点（含 `src/admin-pages.ts#/twin/image-adjustments`、`src/image-adjustments-plugin.ts` 等），改动符号须同批更新图规格。

## 验收项（AC）

- **AC12（双驱动逻辑实例与无损迁移）**：两插件均支持逻辑实例新建/复制/独立命名/编辑/删除（删除被引用实例返回 409），SQLite 与 PG 模式均通过 `storage-isolation.test.js`；旧库差异配置迁移后零丢失；删容器后支持幂等清理、停用期间删容器重启用后可一键清理孤儿绑定。
- **AC13（边界收口与无闪烁热更新）**：侧栏不再出现「图像调整」，访问 `/twin/image-adjustments` 302 跳转插件配置页；两插件的插件配置项均无容器表单；在 `/twin/scene-containers` 换绑实例或在插件配置项修改被引用实例后，同源已打开大屏保留模型与镜头原地热更新；打包 E2E `01-packed-assembly` 全通。

## 验证命令

- `npm test`
- 针对性 E2E：`01-packed-assembly.spec.mjs`、`02-workspace-shell.spec.mjs`、`04-image-adjustments.spec.mjs`、`13-viewport-interaction.spec.mjs`
