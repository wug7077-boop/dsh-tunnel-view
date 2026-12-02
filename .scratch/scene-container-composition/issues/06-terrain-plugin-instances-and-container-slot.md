# T6：地形插件（`terrain`）逻辑实例自治 + 容器插槽

- **Status**: Draft
- **Blocked by**: T2, T4（可与 T5、T7 并行，建议参考 T5 标杆模式）
- **Design Ref**: [spec.md](../spec.md)（D3、D4、D5、D6、D7）· [design.md §3, §4.2](../design.md)

## 目标与范围

将独立地形插件改造为与 T5 完全同构的「共享地形 GLB 模型库 + 多地形逻辑实例 + 容器纯引用插槽」结构：
1. **数据表演进与无损迁移（`src/terrain-store.ts` / `src/terrain-storage.ts`）**：
   - 保留共享 `terrain_models`、`terrain_versions` 与现有 `TerrainReferenceGuard`（保障植被插件对地形模型的删除守卫零回归）；
   - 新增 `terrain_instances(id, name, model_id, mesh_pattern, position, rotation, bend, revision)`，演进 `terrain_container_bindings(container_id, instance_id, enabled, revision)`；
   - 无损迁移既有 `terrain_container_bindings` 行（不同模型/位姿/弯曲组合自动生成具名迁移实例）；
   - 删除地形模型时校验 `terrain_instances` 外键/引用及在线 `TerrainReferenceGuard`（如植被），被引用返回 409；删除地形实例时校验 `terrain_container_bindings`，被引用返回 409；
   - 移除 `catalogFile` 兜底，改为实时调用 `FormalContainerDirectoryService`。
2. **对内/对外面板拆分**：
   - `web/terrain/config-panel.js`（挂载于插件管理「插件配置项」）：剥离全部容器绑定卡片，保留共享地形 GLB 模型/版本上传与切换，新增**地形逻辑实例 CRUD**（新建/复制/独立命名/选用模型/网格前缀/位姿/远距弯曲/删除）与**孤儿绑定一键清理**；
   - 新增 `web/terrain/container-panel.js` 并注册至 `tunnelContainerConfig`：在 `/twin/scene-containers` 的「地形」Tab 提供启用开关 + 地形实例下拉选择（显示自定义实例名）+ 参数只读摘要 + 跳转配置链接，实现 `describeContainerBinding` 与 `cleanupContainerBinding`；
   - 保存实例或绑定后继续经 `BroadcastChannel('tunnel-terrain')` 触发同源大屏按需重载。
3. **打包、元数据与图规格同步**：
   - 更新 `scripts/build/build-viewport.mjs`（加入 `web/terrain/container-panel.js`）、`src/plugin-manager-catalog.ts`（`multiInstance: true`）与 `src/terrain-detail-diagrams.ts`。

## 允许修改路径

- `src/terrain-plugin.ts`、`src/terrain-store.ts`、`src/terrain-storage.ts`、`src/terrain-contract.ts`、`src/terrain-rules.ts`、`src/terrain-detail-diagrams.ts`
- `src/plugin-manager-catalog.ts`（仅 `terrain` 条目）
- `web/terrain/**`
- `scripts/build/build-viewport.mjs`
- `test/terrain.test.js`、`test/formal-scene-terrain.test.js`、`test/plugin-manager.test.js`
- `docs/explanation/design/terrain-prototype/**`（同步原型对照）
- `e2e/specs/14-terrain.spec.mjs`

## B 阶段取证硬约束

- `scripts/build/build-viewport.mjs:28-31` 沿用 `dist/web/terrain/` 落点新增 `container-panel.js`，`package.json` 已排除 `!web/terrain`。
- `e2e/specs/14-terrain.spec.mjs:155-171,282-320` 强依赖 `form[data-container="scene-s0"]` 与地形原型对照、`test/plugin-manager.test.js:482-523,542-592` 校验地形图锚点与启停 200/404，须同批更新。

## 验收项（AC）

- **AC14（地形逻辑实例与引用完整性）**：支持创建多个不同名称、选用不同 GLB 模型或弯曲参数的地形实例并分别绑定到不同容器；旧地形绑定数据迁移零丢失；删除被地形实例引用或被植被绑定的地形模型返回 409；删除被容器引用的地形实例返回 409；停用期间删容器重启用后可一键清理孤儿绑定。
- **AC15（对内/对外边界与大屏联动）**：`/twin/plugins?plugin=terrain&tab=config` 不再出现容器绑定表单；在 `/twin/scene-containers` 的「地形」Tab 换绑实例或在插件配置项修改被引用地形实例后，同源大屏正确更新地形与弯曲效果；`14-terrain.spec.mjs` 与植被地形守卫单测全通。

## 验证命令

- `npm test`
- `node --test test/terrain.test.js test/formal-scene-terrain.test.js`
- 针对性 E2E：`14-terrain.spec.mjs`、`05-vegetation-admin.spec.mjs`
