# Issue tracker: GitHub

本页维护可交付工单的结构和方案落点。模板和验收字段变化时同步更新。

- 项目工单在 https://github.com/wug7077-boop/dsh-tunnel-view/issues。开工和登记使用同一个 Issue。
- 正式方案须使用 Matt Pocock 的 /to-spec 编写并发布到本项目的 tracker。正式方案确认后，须使用 $mattpocock-skills:implement-spec 按工单和依赖推进实现、测试与评审。由协枢管理的登记、派发、PR 和合并沿原交付流程办理。
- 用 Problem Statement、Implementation Decisions 和 Testing Decisions 写清目标、范围和验收条件。
- 短方案写在 Issue 的 Solution 段。需要引用长方案时，在 Design Document 段贴 .scratch/<feature-slug>/spec.md 的本仓完整提交永久链接。
- Wayfinder 地图用带 wayfinder:map 标签的父 Issue，决策票用子 Issue，真实阻塞关系记录在 tracker。
- 同一工单并行切片时，用 AC1、AC2 等编号分配验收项。需要独立跟踪的工作才使用子工单。
- 修改 AGENTS.md 时使用 /agents-md。需要拆独立工单时，可在运行端显式选用 Matt Pocock 的 /to-tickets。
