# 文档治理

本页规定 dsh-tunnel-view 的约束、用法、技术债、任务与证据的固定落点，以及读取、更新和结档顺序，回答「某类资料放在哪里、什么时候更新、需求和证据从哪里读」。协枢按本页及下列项目约定检查仓库文档。

## 落点表

| 要查什么 | 主落点 | 什么时候写 |
| --- | --- | --- |
| 稳定规则与插件边界 | [AGENTS.md](../AGENTS.md)、[DSH 插件约定](reference/plugins.md) | 命令、入口、跨模块服务、路由、profile 或架构检查约束改变时，随对应改动更新。 |
| 术语、ADR 与拒绝提案 | [术语与 ADR 布局](agents/domain.md)；术语表、`docs/adr/` 和 `.out-of-scope/` 按需写入 | 领域边界或 ADR 约定变化时更新布局；出现统一术语、已确认的长期取舍或明确拒绝的提案时，按该页约定写入。 |
| 用法、接口与现行迁移规则 | [README.md](../README.md) | 安装、页面用法、HTTP 接口、每批迁移规则、验收命令发生变化时更新；旧批次交付记录保留。 |
| 测试覆盖与复用 | [产品流程索引](reference/product-flows.md)、[Test-as-Code 设计](explanation/design/test-as-code.md) | 测试入口或专项去留变化时更新索引；分层、宿主、种子和断言契约变化时同步更新设计与离线图。 |
| 迁移实施进度与批次验收 | [README 迁移清单](../README.md#迁移清单) | 开工前说明本批来源、范围、依赖与验收方式；验收后补记提交号、结果和已知边界，清单更新可单独提交。 |
| 当前技术债 | [TECH_DEBT.md](other/TECH_DEBT.md) | 新增延期项、取得新证据或恢复条件变化时更新；恢复并验收后结档。 |
| 脚本目录、运行位置与路径约定 | [脚本目录索引](../scripts/README.md) | 脚本新增、移动或改名时随对应改动更新。 |
| 结构与测试全景图（HTML 离线版） | [非插件模块全景图](explanation/design/non-plugin-modules-panorama.html)、[插件、服务与业务域依赖全景图](explanation/design/plugins-and-domains-panorama.html)、[脚本与测试体系全景图](explanation/design/scripts-and-testing-panorama.html) | 增删 `src/` L0～L2 模块、前端隔离域、3D 视口分层或双包同步文件时同步更新非插件全景图；增删 DSH 插件入口、`pluginDirectory` 依赖/服务/多实例声明、`src/` L3～L4 模块或两包公开 `*-contract` 导出时同步更新插件与业务域依赖全景图；增删或移动 `scripts/*`、`test/*.test.js`、`e2e/specs/*.spec.mjs`、渲染包脚本或调整 `npm test` 门禁链时同步更新脚本与测试全景图；由 `test/panorama-docs.test.js` 在 `npm test` 自动校验，仅改内部实现不触发更新。 |
| 需求、验收和任务依赖 | [GitHub Issue 与方案约定](agents/issue-tracker.md) | 工单正文记录目标、范围、方案和验收条件。返修结论回到同一 Issue。 |
| 分诊角色与标签 | [分诊标签映射](agents/triage-labels.md) | 标签改名或分诊职责调整时同步更新。 |
| 开工与执行 | [任务卡要求](agents/task-card.md) | 登记时固定工单版本、执行范围、允许路径和验收项。 |
| 运行与交付证据 | [GitHub PR](https://github.com/wug7077-boop/dsh-tunnel-view/pulls)、[Actions Run](https://github.com/wug7077-boop/dsh-tunnel-view/actions)、Temporal 工作流记录 | 由协枢的交付动作生成，存于外部系统；本仓只引用，不复制日志或截图。 |
| 历史结档 | Issue 关闭记录、对应 PR 与 Run、[README 迁移清单](../README.md#迁移清单)；仓库内的结档资料归入 `docs/history/` 并注明现行入口 | 工单验收后由协枢关闭 Issue；迁移批次保留提交与结果，历史证据不再日常更新。 |

## 读取顺序

1. [AGENTS.md](../AGENTS.md)：实际命令与仓库级约束。
2. 本页的落点表与更新责任。
3. [README.md](../README.md)：安装、页面用法、现行迁移规则与批次。
4. [DSH 插件约定](reference/plugins.md)：改插件、服务、路由或 profile 前核对边界与架构检查。
5. [TECH_DEBT.md](other/TECH_DEBT.md)：评估延期项与恢复条件，不把历史债当成当前需求。
6. 从 Issue 读需求与验收，从 PR、Actions Run 或 Temporal 记录读执行结果；仓库内不重复保存这些记录。

## 项目维护约定

- 本页两行 `governance` 注释标记之间是协枢共用段，以协枢版本为准同步；本项目细则写在标记之外。
- 改行为只改对应主落点，跨类信息用链接引用，不复制正文。
- 本仓提交保存可复查的文档与代码；工单、PR、Actions 和 Temporal 的记录由协枢落盘。
- 资料职责或路径调整时，同步更新本表和受影响的查阅入口；链接必须指向真实文件或地址。

## 证据引用与结档

- 仓库统一写 `https://github.com/wug7077-boop/dsh-tunnel-view`；该仓为私有仓，入口需授权访问。
- 候选版本用完整 40 位提交 SHA 定位，不用分支名或短 SHA；提交后在 Issue 或回报中记录。
- PR 写完整地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/pull/<编号>`。
- Actions 写具体 Run 地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/actions/runs/<Run ID>`；验收记录注明工作流 `Xieshu delivery checks` 中的作业 `candidate-test`。
- Temporal 引用运行记录时附工作流标识和运行编号，载荷不写入仓库。
- 本期试点的证据链接落在对应 Issue、PR、Actions Run 与 Temporal 记录中；本仓只保留本页约定，不新增证据附件。
- 结档时由协枢确认验收条件、关闭 Issue，并在迁移清单或对应文档留下提交与结果；未完成项转入 [TECH_DEBT.md](other/TECH_DEBT.md) 并注明恢复条件。

<!-- xieshu:governance:start -->
## 维护规则

- 先查主落点，再更新已有记录。其他文档需要同一事实时，写简短摘要并链接主记录。按实际资料创建文件。
- 受管项目采用下方固定目录。既有资料迁入对应路径，无法归入其他目录的文档迁入 `docs/other/`。
- 在项目治理页登记已有资料的主落点和更新时机。需求、验收和依赖由项目选定的 tracker 维护。用法、接口和约束随实现更新。术语和已确认的长期取舍分别写入术语表和 ADR。
- 主题材料从 `.scratch/<feature-slug>/spec.md` 进入。跨任务说明与调研归入 `docs/explanation/`。明确拒绝的提案记录理由和重议条件。阶段变化时更新当前进度，里程碑验收时追加结论并链接原始证据。结档资料归入 `docs/history/`，注明现行入口。

### 文档用途

新增或实质改写文档时，在开头说明它回答什么问题。教程带读者完成一次学习目标，操作指南给出完成具体工作的步骤，参考说明列出接口或约束，解释说明设计的原因。实施进度按当前基线和历史验收维护。 [Diátaxis](https://diataxis.fr/)

### 证据引用

长期规则、决策和验收摘要用 Markdown 随仓库版本维护。GitHub、Temporal 和试验归档保存原始记录。验收摘要应能定位到仓库、完整候选 SHA，以及相关 PR、试验轮次或 Run ID。有具体判断事件时附事件号。确认合并时附合并回执或合并提交。各层文档引用同一份原件。长期回读优先使用固定到提交的归档链接，工作台链接用于定位场景和事件。 [GitHub 固定版本链接](https://docs.github.com/en/repositories/working-with-files/using-files/getting-permanent-links-to-files)

## 固定目录

全景图列出约定落点和本仓示例。其中标记为「例」的文件按接入项目的实际内容选用。标记「按需」的内容在有实际资料时写入。

```text
/
├── AGENTS.md                          Agent 入口，技能三节指向 docs/agents/
├── README.md                          项目目标、边界与用法
├── GLOSSARY.md                        Matt 术语表，一词一义，按需创建
├── .out-of-scope/                     Matt 拒绝提案档案，一概念一文件，按需写入
├── .github/ISSUE_TEMPLATE/            GitHub tracker 的工单模板
├── docs/
│   ├── document-governance.md         全景图与资料维护规则
│   ├── agents/                        Matt 技能配置与协枢交付约定
│   │   ├── issue-tracker.md           tracker 选择与方案登记方式
│   │   ├── task-card.md               协枢开工简报与执行证据
│   │   ├── triage-labels.md           分诊角色与标签映射
│   │   └── domain.md                  术语与 ADR 布局及维护约定
│   ├── adr/                           Matt 长期决策，按需写入 NNNN-主题.md
│   ├── tutorials/                     带读者完成一次学习目标
│   ├── how-to/                        完成具体工作的步骤
│   ├── reference/                     接口、约束与登记表
│   │   ├── architecture.md            例：三层职责与约束
│   │   ├── dsh-plugins.md             例：DSH 插件装配与验收
│   │   └── product-flows.md / .json    例：流程登记，Markdown 由脚本生成
│   ├── explanation/                  原因、设计取舍及跨任务调研
│   │   ├── design/                    既有设计与跨任务设计说明
│   │   └── research/                  跨任务调研
│   ├── history/                      已结档的提案、试点和任务资料
│   └── other/                        其他文档，如当前实施进度
└── .scratch/                         主题草稿，或本地 Markdown tracker
    ├── <feature-slug>/                一个需求或功能
    │   ├── spec.md                    主题入口，记录目标、范围、方案与验收
    │   ├── research/<主题>.md         协枢扩展，记录专题调研与证据
    │   ├── design.md                  协枢扩展，详细设计按需创建
    │   └── issues/NN-<slug>.md        本地实施票，含 Status、Blocked by、Comments
    └── <effort>/                      本地 tracker 的一次 Wayfinder 规划
        ├── map.md                     地图索引，含 Notes、Decisions-so-far、Fog
        └── issues/NN-<slug>.md        决策票，含 Type、Status、Blocked by、Answer
```

每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：

- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。
- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。

固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。

先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。
<!-- xieshu:governance:end -->
