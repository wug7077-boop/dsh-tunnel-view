# T1：容器模型清单透明化与空间多选/微调规则

- **Status**: Draft
- **Blocked by**: None（可立即开工，与 T2 并行）
- **Design Ref**: [spec.md](../spec.md)（D2）· [design.md §2.2](../design.md#23-空间多选--子空间模型摆放微调srcscene-assets-contractts-演进)

## 目标与范围

解决“看不到模型如何进入场景容器、只能单选空间且无法微调”的痛点：
1. 升级 `SceneAssetQuery` 与 `ContainerAssetSelection`，支持空间节点**多选**，并支持按**子空间（段）/ 整类模型（Model）/ 单个摆放（Placement）**排除，以及从全库追加**已定位的摆放或模型**（不给未摆放模型编造坐标）；
2. 在 `assets` 插件实现确定性解析顺序与模型清单摘要统计（模型名、版本、摆放数、来源空间、装饰件标记、植被绑定标记及诊断告警）；
3. 升级 `formal-scene` 的 `scene-space-bindings.ts` 与 `/twin/api/formal-scene/containers` 接口：无损兼容旧 `.spaces.json` 中纯 `number[]` 格式，新增解析预览响应与微调保存；
4. 在当前 `/twin/scene-containers` 正式容器表单中增加「命中的模型清单预览 + 空间多选与微调编辑 + 跳转空间与对象/装配管理快捷链接」（保持与 T4 重构平滑衔接）。

## 允许修改路径

- `src/scene-assets-contract.ts`
- `src/management/scene-assets.ts`
- `src/scene-space-bindings.ts`
- `src/formal-scene.ts`
- `web/scene-containers.html`
- `web/scene-containers.js`
- `web/scene-containers.css`
- `test/formal-scene-models.test.js`（及新增 `test/container-asset-selection.test.js`）
- `scripts/verify/verify-container-spaces.mjs`
- `e2e/specs/06-formal-boards.spec.mjs`

## B 阶段取证硬约束

- `e2e/harness/seed-minimal.mjs:243-251` 的 `bindSpaces`（`POST /twin/api/formal-scene/containers` 传 `{ id, spaceIds, expectRevision }`）被 E2E `03/06/09/11/13` 及 `dialogue-runner` 共用：本票 API **必须向后兼容纯 `spaceIds: number[]` 载荷**，排除/追加字段作为可选扩展，不得破坏旧调用方。
- `scripts/verify/verify-container-spaces.mjs:15,27-79` 依赖容器页空间控件与 409 修订冲突断言，需同步核对。

## 验收项（AC）

- **AC1（解析确定性与预览一致）**：对任意容器配置多选 `spaceIds`、`excludeSpaceIds`、`excludeModelIds`、`excludePlacementIds`、`includeModelIds`、`includePlacementIds` 后，预览接口返回的模型/摆放清单与 `GET /twin/api/formal-scene` 返回的 `slots[].geometries` 逐项一致；未摆放或锚点失效的模型不生成假坐标，并在诊断列表中明确提示。
- **AC2（兼容与校验）**：旧 `.spaces.json` 的 `byContainer: Record<string, number[]>` 格式自动归一化读取无回归；`excludeModelIds ∩ includeModelIds ≠ ∅`、`excludePlacementIds ∩ includePlacementIds ≠ ∅` 或引用不存在的空间/模型/摆放 ID 返回 HTTP 400；`expectRevision` 过期返回 HTTP 409。
- **AC3（前端透明展示与联动）**：在 `/twin/scene-containers` 选中正式容器后可直观查看当前命中的模型清单与摆放计数，保存微调后经 `BroadcastChannel` 触发同源大屏刷新。

## 验证命令

- `npm test`
- `node --test test/container-asset-selection.test.js test/formal-scene-models.test.js`
- `npm run test:e2e:smoke`（至少覆盖 `06-formal-boards.spec.mjs`）
