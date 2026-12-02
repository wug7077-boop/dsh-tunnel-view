# T0（父议题）：场景容器可写化与统一逻辑插件实例路线图

- **Type**: Wayfinder Map / Parent Epic（标签：`wayfinder:map`）
- **Status**: Draft（待发布至 GitHub Issue）
- **Design Document**: [spec.md](../spec.md) · [design.md](../design.md)
- **盘点基线**: `b4f86d9d6eb8da9b9303c46b49c5a73233781931`

## 目标

统筹完成 `dsh-tunnel-view` 场景容器配置与四大场景能力插件（环境、地形、图像调整、视口交互）的架构重构，实现：
1. 容器模型绑定透明化（空间多选 + 子空间/模型/摆放微调 + 实时预览）；
2. 正式容器与布局目录可写化（PG/SQLite 双驱动 + 预置栅格模板 + 墓碑两阶段删除）；
3. 四大能力插件 100% 同构的「单宿主多逻辑实例」模型（插件管理配内部实例，场景容器按插槽纯引用绑定）；
4. 验证容器剥离归位 `scene-verification`、`legacy-bundle` 环境寄宿清理、大屏槽位贡献者解耦与 ADR 0004 收口。

## 子工单清单与依赖

| 子票 | 标题 | Blocked by | 状态 |
| --- | --- | --- | --- |
| [T1](./01-container-model-preview-and-asset-tuning.md) | 容器模型清单透明化与空间多选/微调规则 | — | Draft |
| [T2](./02-l1-l2-storage-and-container-config-foundation.md) | L1/L2 底座：双驱动存储基座、容器插槽登记表与动态容器目录契约 | — | Draft |
| [T3](./03-writable-formal-containers-layouts-and-tombstone.md) | `formal-scene` 可写容器/布局目录、预置栅格、墓碑删除与动态大屏路由 | T1, T2 | Draft |
| [T4](./04-open-design-container-console-and-decouple-verification.md) | Open Design 容器装配总控台与剥离验证容器混排 | T3 | Draft |
| [T5](./05-image-adjustments-and-viewport-interaction-instances.md) | 标杆插件：`image-adjustments` 与 `viewport-interaction` 逻辑实例自治 + 容器插槽 | T2, T4 | Draft |
| [T6](./06-terrain-plugin-instances-and-container-slot.md) | 地形插件（`terrain`）逻辑实例自治 + 容器插槽 | T2, T4 | Draft |
| [T7](./07-environment-plugin-autonomy-instances-and-legacy-cleanup.md) | 环境插件（`environment`）自治化、逻辑实例改造与清理 `legacy-bundle` 寄生 | T2, T4 | Draft |
| [T8](./08-slot-contributors-adr-0004-and-full-e2e-closure.md) | 大屏槽位贡献者解耦（`SceneSlotContributor`）与文档/门禁全量收口 | T5, T6, T7 | Draft |

## 结档标准

- T1～T8 全部合入并通过 `npm test` 与 `npm run test:e2e:packed`；
- ADR 0004、[plugins.md](../../../docs/reference/plugins.md)、[README.md](../../../README.md)、[product-flows.md](../../../docs/reference/product-flows.md) 与两张全景图全部更新并通过门禁；
- 明确记入后续独立专项的 `vegetation` 同构化改造不阻塞本父议题结档。
