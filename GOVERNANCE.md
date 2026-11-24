# 文档治理

本页回答：dsh-tunnel-view 的约束、用法、技术债、任务与证据各放在哪里，新会话按什么顺序读，谁负责更新和结档。本页沿用协枢 V2 的[资料落点与维护规则](https://github.com/wug7077-boop/xieshu-v2/blob/13485e01018c8a5fd4b37d000af0215b83644f2e/docs/document-governance.md)，把主落点映射到本仓；只记规则，不保存运行记录。

## 落点表

| 要查什么 | 主落点 | 什么时候写 |
| --- | --- | --- |
| 稳定规则与插件边界 | [AGENTS.md](AGENTS.md)、[DSH 插件约定](docs/plugins.md) | 命令、入口、跨模块服务、路由、profile 或架构检查约束改变时，随对应改动更新。 |
| 用法与现行迁移规则 | [README.md](README.md) | 安装、页面用法、每批迁移规则、验收命令发生变化时更新；旧批次交付记录保留。 |
| 当前技术债 | [TECH_DEBT.md](TECH_DEBT.md) | 新增延期项、取得新证据或恢复条件变化时更新；恢复并验收后结档。 |
| 需求、验收和任务依赖 | [GitHub Issues](https://github.com/wug7077-boop/dsh-tunnel-view/issues) | 工单正文记录目标、范围、方案和验收条件；由协枢维护，返修结论回到同一 Issue。 |
| 运行与交付证据 | [GitHub PR](https://github.com/wug7077-boop/dsh-tunnel-view/pulls)、[Actions Run](https://github.com/wug7077-boop/dsh-tunnel-view/actions)、Temporal 工作流记录 | 由协枢的交付动作生成，存于外部系统；本仓只引用，不复制日志或截图。 |
| 历史结档 | Issue 关闭记录、对应 PR 与 Run、[README 迁移清单](README.md#迁移清单) | 工单验收后由协枢关闭 Issue；迁移批次保留提交与结果，历史证据不再日常更新。 |

## 读取顺序

1. [AGENTS.md](AGENTS.md)：实际命令与仓库级约束。
2. [GOVERNANCE.md](GOVERNANCE.md)：确认落点、读序和更新责任。
3. [README.md](README.md)：安装、页面用法、现行迁移规则与批次。
4. [DSH 插件约定](docs/plugins.md)：改插件、服务、路由或 profile 前核对边界与架构检查。
5. [TECH_DEBT.md](TECH_DEBT.md)：评估延期项与恢复条件，不把历史债当成当前需求。
6. 从 Issue 读需求与验收，从 PR、Actions Run 或 Temporal 记录读执行结果；仓库内不重复保存这些记录。

## 维护规则

- 先查主落点，再更新已有记录；其他文档需要同一事实时写简短摘要并链接主记录。
- 改行为只改对应主落点，跨类信息用链接引用，不复制正文。
- 本仓提交保存可复查的文档与代码；工单、PR、Actions 和 Temporal 的记录由协枢落盘。
- 新增或实质改写文档时，开头说明它回答什么问题；按读者的问题组织，沿用现有目录。
- 资料职责或路径调整时，同步更新本表和受影响的查阅入口；链接必须指向真实文件或地址。

## 证据引用与结档

- 仓库统一写 `https://github.com/wug7077-boop/dsh-tunnel-view`；该仓为私有仓，入口需授权访问。
- 候选版本用完整 40 位提交 SHA 定位，不用分支名或短 SHA；提交后在 Issue 或回报中记录。
- PR 写完整地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/pull/<编号>`。
- Actions 写具体 Run 地址，例如 `https://github.com/wug7077-boop/dsh-tunnel-view/actions/runs/<Run ID>`；验收记录注明工作流 `Xieshu delivery checks` 中的作业 `candidate-test`。
- Temporal 引用运行记录时附工作流标识和运行编号，载荷不写入仓库。
- 本期试点的证据链接落在对应 Issue、PR、Actions Run 与 Temporal 记录中；本仓只保留本页约定，不新增证据附件。
- 结档时由协枢确认验收条件、关闭 Issue，并在迁移清单或对应文档留下提交与结果；未完成项转入 [TECH_DEBT.md](TECH_DEBT.md) 并注明恢复条件。
