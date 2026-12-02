# T3：`formal-scene` 可写容器/布局目录、预置栅格、墓碑删除与动态大屏路由

- **Status**: Draft
- **Blocked by**: T1, T2
- **Design Ref**: [spec.md](../spec.md)（D1、D6、D7、D8）· [design.md §4.1, §5.1](../design.md)

## 目标与范围

解除正式场景目录只读限制，修复 `formal-viewport-clients.ts` 静态快照与自定义大屏路由缺口：
1. **可写仓储（`src/formal-scene-store.ts`）**：基于 T2 的 `plugin-storage.ts` 建独立表 `scene_containers`（含 `deleting` 墓碑列、`enabled`、`cameras`、`asset_selection`、`revision`）与 `scene_layouts`（含 `builtin`、`grid_template`、`slots`、`revision`）；
2. **首次库空种子迁移**：表均为空时一次性从 `catalogFile`（未配置则读随包默认夹具）及历史 `spaceBindingsFile` 导入容器、布局、镜头与空间绑定；旧文件只读保留、不再双写；
3. **容器 CRUD + 墓碑两阶段删除 + 停用护栏**：
   - 支持新建、改名、启停、编辑镜头预设、编辑空间与模型微调；
   - 停用或删除仍被任一布局槽位引用的容器返回 HTTP 409；
   - 删除容器走「查询 `tunnelContainerConfig.describeBindings` 二次确认 → 单事务落 `deleting = TRUE` 墓碑 → 并发幂等 `cleanupBindings` → 物理删行」，进程重启自动续跑未清理墓碑；
4. **预置栅格布局 CRUD 与动态大屏路由**：
   - `layout-overview` 与 `layout-work` 标记 `builtin = true`（禁止删除，可改槽位容器）；
   - 支持按预置栅格模板（`single`、`dual-h`、`dual-v`、`triple-work`、`quad`）增删改自定义布局，服务端生成合法 `rect`；
   - 新增页面路由 `/twin/scene`（支持 `?layout=<id>`），升级 `web/formal-scene.js` 与 `web/formal-scene.css` 按 `data-grid-template` 响应桌面与窄屏，遇到停用容器渲染明确占位提示而非 HTTP 500；
5. **动态目录与对话客户端修复**：
   - `FormalContainerDirectoryService.listContainers()` / `hasContainer(id)` 实时读取数据库；
   - `src/formal-viewport-clients.ts` 改为动态读取当前布局表，`listen()` 放行任意有效布局，不因静态闭包读到过期槽位。

## 允许修改路径

- `src/formal-scene-store.ts`（新增，须同步登记 `check-architecture.mjs` 为 `L3:formal`）
- `src/formal-scene-plugin.ts`
- `src/formal-scene.ts`
- `src/formal-scene-directory.ts`
- `src/formal-viewport-clients.ts`
- `src/admin-pages.ts`（注册 `/twin/scene` 路由）
- `web/formal-scene.js`
- `web/formal-scene.css`
- `scripts/checks/check-architecture.mjs`
- `test/formal-scene-store.test.js`（新增）
- `test/formal-scene-tombstone.test.js`（新增）
- `e2e/specs/06-formal-boards.spec.mjs`
- `e2e/specs/09-assembly-dialogue.spec.mjs`

## 验收项（AC）

- **AC7（可写目录与种子导入）**：空库启动自动导入 `catalogFile` + `spaceBindingsFile` 种子且不修改原文件；重启读取持久化修订；在线 CRUD 容器与按预置栅格模板创建的自定义布局均可用；删除 `layout-overview`/`layout-work` 返回 409；`FormalContainerDirectoryService` 实时反映新建/删除容器。
- **AC8（墓碑删除与停用护栏）**：停用或删除被布局引用的容器返回 409；删除带在线绑定的容器首次返回 `requiresConfirmation: true` 与绑定摘要；模拟并发 `expectRevision` 冲突时返回 409 且下游插件绑定完好无损；模拟某插件清理临时失败时保留 `deleting = TRUE` 墓碑并在重启后自动补清。
- **AC9（自定义大屏与对话回归）**：访问 `/twin/scene?layout=<customId>` 正常渲染对应栅格布局；停用容器在大屏槽位展示明确提示；`/twin/scene-overview`、`/twin/scene-triple` 及 `tw_assembly_view` 对话回执全量无回归。

## 验证命令

- `npm test`
- `node --test test/formal-scene-store.test.js test/formal-scene-tombstone.test.js`
- 针对性 E2E：`06-formal-boards.spec.mjs`、`09-assembly-dialogue.spec.mjs`、`11-dialogue-workbench.spec.mjs`
