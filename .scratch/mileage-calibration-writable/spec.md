# 线路里程标定可写域（mileage-config）与 Open Design 编辑页

## 用户、场景与当前困难
当前 dsh-tunnel-view 的线路里程标定完全依赖启动期只读 JSON 快照文件（lineSnapshotFiles），/twin/mileage-calibration 页面仅支持只读查看。工程阶段从设计进入竣工/实测、新线路补录标定或现场排查 mileage-mismatch 诊断告警时，均需停机手改快照文件并重启进程。同时主仓正在推进 #81（T1～T8 场景容器与四大视觉插件重构），需另开独立需求并完全避开 #81 冲突热区。

## 产品目标
在不新增独立插件的前提下，于现有主插件 dsh-tunnel-view 的 L3:line 线路域中建立按 lineTagId 独立存储的双驱动可写里程标定仓储（PG tunnel_view.mileage_calibrations + SQLite 回退），实时覆盖供给全部 4 条下游读链（段里程投影、桩号查询、线路诊断、资产按桩号定位），保持原只读 /twin/api/mileage-calibration 向后兼容并新增 /twin/api/mileage-config 读写与零落库试算接口，同时按 Open Design 规范重设计 /twin/mileage-calibration 页面。

## 调查边界
- 归属现有主插件 dsh-tunnel-view 的 L3:line 模块（src/mileage-config-store.ts 等），不新增独立插件、不新增 package.json 导出、不改 cordis.patch.yml、不新增或改名左侧顶级菜单
- 严守 ADR 0003：复用 L2 src/plugin-storage.ts 建独立表 mileage_calibrations，绝不触碰 tunnel_view.catalog 与目录咨询锁，只读线路快照原文件绝不回写
- 按线路 lineTagId 独立存储标定与容差，不采用旧仓全局单行单例 id=1
- 保持只读 GET /twin/api/mileage-calibration（registerProtectedResource）100% 向后兼容；新增受保护读写/试算路由 /twin/api/mileage-config（registerProtectedHandler，支持 GET/PUT/DELETE 及 POST /preview）
- loadLineSnapshots(files) 无存储参数时保持同步返回兼容既有单测；传入 mileageStore 时实时异步读库叠加，保障多进程 PG 一致性
- 前端 /twin/mileage-calibration 先产出 Open Design HTML/CSS 原型并留档于 docs/explanation/design/mileage-calibration-prototype/，保留 #calibration-line、open-design.css 与 web/mileage-calibration.js#showCalibration 锚点，按桌面（1440×900）与窄屏（390×844）对照验收
- 不触碰 #81（T1～T8）范围内的 formal-scene、scene-containers、scene-verification、environment、terrain、image-adjustments、viewport-interaction 与 legacy-bundle
- 不在本需求中改造段序（segment-layout）、参考点（reference-point）或线性弯曲（linear-bend）为可写存储

## 关键例子
- 正例-在线更新与下游即时联动：对线路 6035 经 PUT /twin/api/mileage-config?lineTagId=6035 提交竣工实测原点与 revision（带 expectRevision=0），不重启进程，立即访问 /twin/api/linear-spans、/twin/api/chainage、/twin/api/mileage-calibration、/twin/line-diagnostics 及资产空间按桩号定位 locateAnchor，均按新标定实时计算
- 正例-零落库试算预览：在 /twin/mileage-calibration 修改草稿参数触发 POST /twin/api/mileage-config/preview，右侧实时显示首尾段桩号区间变化与 mileage-mismatch/mileage-gap 诊断对比，刷新页面前数据库保持原修订不变
- 正例-显式无标定与恢复默认：对某线路保存 calibration: null 后，线路目录状态变为 mileage-unavailable、诊断报 mileage-source-absent（绝不编造默认原点）；执行 DELETE /twin/api/mileage-config?lineTagId=6035（带当前 expectRevision）后，清除覆写并重新回落至只读快照中的原始标定
- 反例-并发修订冲突（CAS）：两个标签页同时读取 revision=1，A 保存成功后版本升为 2，B 以 expectRevision=1 保存或恢复默认均返回 HTTP 409，数据库保持 A 的结果且 B 页面保留草稿提示刷新
- 反例-非法参数与越权写入：提交未知字段、负数 mismatchMeters、非法 axis/increasesToward/source、不完整 calibration 字段或缺失/非整数 expectRevision 返回 HTTP 400（零落库）；跨源写入返回 403；未知 lineTagId 返回 404；无写仓储返回 503

## 澄清条目
### D1 · 已确认
不新增独立插件，作为现有主插件 dsh-tunnel-view 的 L3:line 线路域模块加入，保持现有菜单与路由路径不变，与 #81（T1～T8）完全解耦并行。
类型：product
影响调查边界：是

### D2 · 已确认
按线路 lineTagId 独立存储里程标定与容差，复用 src/plugin-storage.ts 实现 PG（tunnel_view.mileage_calibrations）与本地 SQLite 双驱动独立表。
类型：product
影响调查边界：是

### D3 · 已确认
前端 /twin/mileage-calibration 按仓库规范先产出 Open Design 原型并保留来源，再接入正式接口并做桌面/窄屏对照验收。
类型：product
影响调查边界：是

### D4 · 已确认
覆盖与回退规则：数据库无该线路记录时回落读取只读快照；保存后（含显式 calibration: null）以数据库为唯一真源覆盖快照；支持 DELETE 清除数据库覆写以恢复快照默认。
类型：product
影响调查边界：是

### D5 · 已确认
存储配置与只读降级：主插件 Config 增补可选 mileageStorageConfigFile / mileageStateFile（默认 ${DSH_HOME}/data/mileage-calibration.sqlite）；仅注入内存只读数据源或显式关闭写入时，读面返回 editable: false，写入返回 503。
类型：product
影响调查边界：否

### D6 · 已确认
严格校验与强制 CAS：PUT/DELETE 必填非负整数 expectRevision（0 表示首次从快照覆写，>0 精确匹配当前行 revision），不开放无版本强制覆盖；6 字段闭集与非负 mismatchMeters 校验失败返回 400 零落库。
类型：product
影响调查边界：是

### D7 · 已确认
Open Design 页面形态：保持 /twin/mileage-calibration 路径与侧栏标题不变，重设计为桌面双栏（左：线路选择与标定/容差编辑表单 + 显式无标定开关 + 恢复默认；右：基于当前草稿的零落库试算预览与诊断变化摘要 + 联查跳转）、窄屏纵向堆叠。
类型：product
影响调查边界：是

### D8 · 已确认
工单粒度：作为单张独立 GitHub Issue 交付（内含 AC1～AC4 验收项与新增独立 e2e/specs/15-mileage-calibration.spec.mjs），不拆多张子工单。
类型：product
影响调查边界：否

### D9 · 已确认
接口划分与兼容：保留只读 GET /twin/api/mileage-calibration（registerProtectedResource）100% 向后兼容；新增受保护读写/试算路由 /twin/api/mileage-config（registerProtectedHandler，支持 GET/PUT/DELETE 及 POST /preview）；loadLineSnapshots 无仓储参数时保持同步返回。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：已在 A 阶段完成全部 4 项关键事实只读核验，无未决分叉，经用户确认走选项 A 直接定稿并创建独立工单
- 权限：只读本仓源码、测试、E2E、验证脚本与文档
- 待查问题：
- （待明确）

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
