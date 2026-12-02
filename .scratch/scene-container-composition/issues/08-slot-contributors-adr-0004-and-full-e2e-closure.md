# T8：大屏槽位贡献者解耦（`SceneSlotContributor`）与文档/门禁全量收口

- **Status**: Draft
- **Blocked by**: T5, T6, T7
- **Design Ref**: [spec.md](../spec.md)（D8、D9）· [design.md §2.4, §6](../design.md)

## 目标与范围

完成正式大屏装配层最后一块解耦，并做全仓库文档、流程图、全景图与打包 E2E 全量收口：
1. **L1 槽位贡献者契约（`src/slot-contributor-contract.ts`）与 L2 登记表（`src/slot-contributor-registry.ts`）**：
   - 在 `package.json` 新增导出 `./slot-contributor-contract`；
   - 定义 `tunnelSceneSlotContributors`、`SceneSlotContributor`（含 `key`、`reloadMode: 'hot-update' | 'rebuild-slot'`、`broadcastChannel`、`resolveForLayout(containerIds)`）；
2. **重构 `src/formal-scene.ts` 与 `web/formal-scene.js`**：
   - 四大能力插件（环境、地形、图像调整、视口交互）主动向 `tunnelSceneSlotContributors` 登记贡献者；
   - `formal-scene.ts` 改为遍历在线贡献者按批次组装 `/twin/api/formal-scene` 响应，消除对 4 个可选插件服务的硬编码 `ctx.get(...)` 枚举；
   - `web/formal-scene.js` 严格按贡献者声明的 `reloadMode` 调度更新：`hot-update` 保留模型缓冲与相机位姿原地更新，`rebuild-slot` 按需重建槽位；
3. **仓库级文档与门禁收口**：
   - 沉淀长期架构决策：`docs/adr/0004-scene-container-composition-and-plugin-instances.md`；
   - 同步更新 `docs/reference/plugins.md`、`README.md`、`docs/reference/product-flows.json`（并重新生成 `product-flows.md`）；
   - 同步更新 `scripts/checks/check-architecture.mjs`、[非插件模块全景图](../../../docs/explanation/design/non-plugin-modules-panorama.html) 与 [脚本与测试体系全景图](../../../docs/explanation/design/scripts-and-testing-panorama.html)；
   - 运行全量打包 E2E 回归（`npm run test:e2e:packed`）验证 .tgz 产物安装与全套场景。

## 允许修改路径

- `package.json`（仅 `exports` 新增 `./slot-contributor-contract`）
- `src/slot-contributor-contract.ts`（新增）、`src/slot-contributor-registry.ts`（新增）
- `src/formal-scene.ts`、`src/scene-environment-plugin.ts`、`src/terrain-plugin.ts`、`src/image-adjustments-plugin.ts`、`src/viewport-interaction-plugin.ts`
- `web/formal-scene.js`
- `scripts/checks/check-architecture.mjs`
- `docs/adr/0004-scene-container-composition-and-plugin-instances.md`（新增）
- `docs/reference/plugins.md`、`docs/reference/product-flows.json`、`docs/reference/product-flows.md`、`README.md`
- `docs/explanation/design/non-plugin-modules-panorama.html`、`docs/explanation/design/scripts-and-testing-panorama.html`
- `test/slot-contributors.test.js`（新增）、`test/product-flows.test.js`、`test/panorama-docs.test.js`

## 验收项（AC）

- **AC18（装配层彻底插件化）**：`formal-scene.ts` 不再硬编码拉取环境/地形/画质/交互具体服务；单测新增一个模拟 `SceneSlotContributor` 插件，在零修改 `formal-scene.ts` 的前提下可向正式大屏槽位注入数据并正确区分 `hot-update` 与 `rebuild-slot`。
- **AC19（文档、全景图与全量打包 E2E 绿灯）**：ADR 0004、插件参考、产品流程索引与两张全景图全部更新并通过 `npm test`；`npm run test:e2e:packed` 全量通过。

## 验证命令

- `npm test`
- `npm run test:e2e:packed`
