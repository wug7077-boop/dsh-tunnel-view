# 文档治理

本页规定 dsh-tunnel-view 的约束、用法、技术债、任务与证据的固定落点，以及读取、更新和结档顺序。协枢按本页及下列项目约定检查仓库文档。

## 落点表

| 要查什么 | 主落点 | 什么时候写 |
| --- | --- | --- |
| 稳定规则与插件边界 | [AGENTS.md](../AGENTS.md)、[DSH 插件约定](reference/plugins.md) | 命令、入口、跨模块服务、路由、profile 或架构检查约束改变时，随对应改动更新。 |
| 用法与现行迁移规则 | [README.md](../README.md) | 安装、页面用法、每批迁移规则、验收命令发生变化时更新；旧批次交付记录保留。 |
| 当前技术债 | [TECH_DEBT.md](other/TECH_DEBT.md) | 新增延期项、取得新证据或恢复条件变化时更新；恢复并验收后结档。 |
| 需求、验收和任务依赖 | [GitHub Issue 与方案约定](agents/issue-tracker.md) | 工单正文记录目标、范围、方案和验收条件。返修结论回到同一 Issue。 |
| 开工与执行 | [任务卡要求](agents/task-card.md) | 登记时固定工单版本、执行范围、允许路径和验收项。 |
| 运行与交付证据 | [GitHub PR](https://github.com/wug7077-boop/dsh-tunnel-view/pulls)、[Actions Run](https://github.com/wug7077-boop/dsh-tunnel-view/actions)、Temporal 工作流记录 | 由协枢的交付动作生成，存于外部系统；本仓只引用，不复制日志或截图。 |
| 历史结档 | Issue 关闭记录、对应 PR 与 Run、[README 迁移清单](../README.md#迁移清单) | 工单验收后由协枢关闭 Issue；迁移批次保留提交与结果，历史证据不再日常更新。 |

## 读取顺序

1. [AGENTS.md](../AGENTS.md)：实际命令与仓库级约束。
2. 本页的落点表与更新责任。
3. [README.md](../README.md)：安装、页面用法、现行迁移规则与批次。
4. [DSH 插件约定](reference/plugins.md)：改插件、服务、路由或 profile 前核对边界与架构检查。
5. [TECH_DEBT.md](other/TECH_DEBT.md)：评估延期项与恢复条件，不把历史债当成当前需求。
6. 从 Issue 读需求与验收，从 PR、Actions Run 或 Temporal 记录读执行结果；仓库内不重复保存这些记录。

## 维护规则

- 先查主落点，再更新已有记录；其他文档需要同一事实时写简短摘要并链接主记录。
- 改行为只改对应主落点，跨类信息用链接引用，不复制正文。
- 本仓提交保存可复查的文档与代码；工单、PR、Actions 和 Temporal 的记录由协枢落盘。
- 新增或实质改写文档时，开头说明它回答什么问题；按读者的问题组织，按本页固定目录归档。
- 资料职责或路径调整时，同步更新本表和受影响的查阅入口；链接必须指向真实文件或地址。

## 证据引用与结档

- 仓库统一写 `https://github.com/wug7077-boop/dsh-tunnel-view`；该仓为私有仓，入口需授权访问。
- 候选版本用完整 40 位提交 SHA 定位，不用分支名或短 SHA；提交后在 Issue 或回报中记录。
- PR 写完整地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/pull/<编号>`。
- Actions 写具体 Run 地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/actions/runs/<Run ID>`；验收记录注明工作流 `Xieshu delivery checks` 中的作业 `candidate-test`。
- Temporal 引用运行记录时附工作流标识和运行编号，载荷不写入仓库。
- 本期试点的证据链接落在对应 Issue、PR、Actions Run 与 Temporal 记录中；本仓只保留本页约定，不新增证据附件。
- 结档时由协枢确认验收条件、关闭 Issue，并在迁移清单或对应文档留下提交与结果；未完成项转入 [TECH_DEBT.md](other/TECH_DEBT.md) 并注明恢复条件。

## 固定目录

- AGENTS.md · Agent 入口
- README.md · 项目目标、边界与用法
- GLOSSARY.md · 领域术语
- .out-of-scope · 明确拒绝的提案
- docs/agents · 技能与交付规则
- docs/agents/issue-tracker.md · 工单、方案与 Matt 技能
- docs/agents/task-card.md · 任务卡要求
- docs/agents/triage-labels.md · 分诊标签
- docs/agents/domain.md · 术语与 ADR 约定
- docs/adr · 长期决策
- docs/tutorials · 教程
- docs/how-to · 操作指南
- docs/reference · 接口、约束与登记
- docs/explanation · 解释与设计取舍
- docs/explanation/design · 独立方案
- docs/explanation/research · 跨任务调研
- docs/history · 历史归档
- docs/other · 其他文档
- .github/ISSUE_TEMPLATE · GitHub Issue 模板
- .scratch · 主题草稿或本地 Markdown tracker

每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：

- **GitHub tracker。** `/to-spec` 把已确认的规格发布到 GitHub Issue。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。
- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。

固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。

先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。
