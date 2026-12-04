# dsh-tunnel-view

## 命令

| 任务 | 命令 |
| --- | --- |
| 安装 | `npm ci`（CI 使用 `npm ci --ignore-scripts`） |
| 测试、架构与类型检查及构建 | `npm test` |
| 单独构建 | `npm run build` |
| 单独架构检查 | `npm run check:architecture` |
| 单独前端与渲染包类型检查 | `npm run check:types` |
| 单独孤儿模块检查 | `npm run check:dead-modules` |
| 单独双包共享源码同步检查 | `npm run check:shared-sync` |

## 文档入口

| 需要 | 文件 |
| --- | --- |
| 治理、落点与读序 | [文档治理](docs/document-governance.md) |
| 使用说明与迁移规则 | [README.md](README.md) |
| DSH 插件结构与开发约定 | [插件参考](docs/reference/plugins.md) |
| 技术债与恢复条件 | [TECH_DEBT.md](docs/other/TECH_DEBT.md) |
| 脚本目录、运行位置与路径约定 | [脚本目录索引](scripts/README.md) |
| 非插件模块全景图（服务端底座 + 前端/3D 视口） | [非插件模块全景图](docs/explanation/design/non-plugin-modules-panorama.html) |
| 插件、服务与业务域依赖全景图（19 插件 + 依赖矩阵 + 契约/服务/库表） | [插件、服务与业务域依赖全景图](docs/explanation/design/plugins-and-domains-panorama.html) |
| 脚本与测试体系全景图（`scripts/` + `test/` + `e2e/`） | [脚本与测试体系全景图](docs/explanation/design/scripts-and-testing-panorama.html) |

## 现行约束

- 迁移任务按 [README.md 的每批迁移规则](README.md#每批迁移规则)和[迁移清单](README.md#迁移清单)办理；动手前说明来源、范围、依赖与验收方式。
- 改 DSH 插件入口、跨模块服务、路由或 profile 前，先读 [DSH 插件结构与开发约定](docs/reference/plugins.md)，并运行 `npm run check:architecture`。
- 新建或重设计前端页面时，先用 Open Design 生成该页面的 HTML 和 CSS，再以产物为底稿接入正式接口和交互。保留原型来源，按相同窗口尺寸对照原型与实际页面，并验证受影响的业务流程；核对命令见 [README.md 的工作台导航与窄屏布局](README.md#工作台导航与窄屏布局)。
- 增删 `src/` L0～L4 模块、插件入口/服务/依赖/公开契约、前端隔离域、视口三层结构、双包共享同步清单，或增删/移动 `scripts/*`、`test/*.test.js`、`e2e/specs/*.spec.mjs`、渲染包脚本时，须同步更新对应全景图 HTML（含内嵌 `#panorama-manifest`），由 `test/panorama-docs.test.js` 在 `npm test` 自动校验。
- 按[文档治理](docs/document-governance.md)更新和结档。交付执行按[任务卡要求](docs/agents/task-card.md)，证据挂回对应 Issue、PR、Actions Run 或 Temporal 记录。

## Agent skills

### Issue tracker

[工单与正式方案](docs/agents/issue-tracker.md)。

### Triage labels

[分诊标签映射](docs/agents/triage-labels.md)。

### Domain docs

[术语和 ADR 布局](docs/agents/domain.md)。
