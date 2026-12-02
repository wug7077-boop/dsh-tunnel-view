# 场景容器可写化、统一逻辑插件实例与容器装配插槽重构

## 用户、场景与当前困难
当前场景容器配置分散在 5 处入口（场景容器页、环境预设页、图像调整页、插件管理地形/视口交互配置项），且正式容器与布局目录只读、模型进容器路径不透明、环境插件寄宿在 legacy-bundle、验证容器与正式容器混排在 /twin/scene-containers。

## 产品目标
在严守 ADR 0003 五层架构与持久化隔离红线的前提下，建立「四大场景能力插件（环境/地形/图像调整/视口交互）100% 同构的单宿主逻辑插件实例（对内自治） + 可写场景容器总控台按 L1 插槽纯引用装配（对外绑定） + 空间多选与子空间/模型/摆放微调 + 大屏槽位贡献者解耦」的统一架构，按 T1～T8 八张单一职责工单分阶段交付。

## 调查边界
- 覆盖 T1～T8：空间多选与微调模型预览、L1/L2 双驱动存储与容器插槽契约、formal-scene 可写容器/预置栅格布局与墓碑两阶段删除、Open Design 容器总控台与验证容器剥离归位、四大能力插件（图像调整/视口交互/地形/环境）逻辑实例自治与清理 legacy-bundle 环境寄宿、大屏槽位贡献者解耦与 ADR 0004 收口
- 严守 ADR 0003：L3 插件严禁横向互引，所有新增持久化按插件独立建表（PostgreSQL tunnel_view.* + 本地 SQLite 双驱动），严禁写入 tunnel_view.catalog 单行 JSONB
- 不做 Cordis 同名多 Fiber 装配：多逻辑实例由单 Cordis 代码包宿主托管
- 不做容器级参数局部覆写（Override）：容器插槽严格纯引用逻辑实例
- 植被插件（vegetation）同构化改造（配方与 Mesh 绑定分离及双驱动建表）记作后续独立专项，不阻塞 T1～T8
- 验证场景（scene-verification）保持独立基线目录，不与正式容器仓储混表，仅将验证容器/布局编辑入口从 /twin/scene-containers 归还 scene-verification

## 关键例子
- 正例-空间多选与微调：在 /twin/scene-containers 选中正式容器，选择多个空间节点并排除某个子段或指定模型、从其他空间追加已定位摆放，预览区实时列出命中模型清单与摆放数，且与 /twin/api/formal-scene 返回 geometries 完全一致
- 正例-四大能力插件同构实例：在「插件管理 → 插件配置项」中为环境、地形、图像调整、视口交互分别新建/复制/重命名多个独立命名的逻辑实例（如全线高清画质、性能画质、晴天环境、夜间环境），再在「场景容器」对应 Tab 中纯引用绑定，同源大屏按 hot-update 或 rebuild-slot 刷新
- 正例-删除容器墓碑级联与停用孤儿清理：删除容器前检查布局槽位引用（有引用返回 409）；确认后先落 deleting=TRUE 墓碑再并发幂等清理在线插件绑定最后物理删行；停用插件不阻断删容器，重启用后检出失效 container_id 孤儿绑定并一键清理
- 反例-删除被引用实例与内建布局：尝试删除仍被容器（或验证场景）引用的插件实例，或尝试删除内建 layout-overview / layout-work 布局，或停用仍被布局槽位引用的容器，均返回 HTTP 409
- 反例-未摆放模型不编造坐标：追加一个没有有效定位锚点或未摆放的模型时，不生成假坐标，只在预览与诊断区报告资产问题
- 正例-菜单收敛与 302 重定向：取消「场景运维 → 图像调整」与「场景运维 → 环境预设」左侧菜单；访问 /twin/image-adjustments 302 跳至插件管理图像调整配置 Tab，访问 /twin/environment-presets?id=<uuid> 302 跳至环境配置 Tab 并定位该实例

## 澄清条目
### D1 · 已确认
容器支持自由 CRUD 与启停（被布局槽位引用时停用/删除返回 409，大屏对停用容器渲染明确占位提示）；内建 layout-overview / layout-work 不可删除但可改槽位容器；支持按 5 套预置栅格模板（single/dual-h/dual-v/triple-work/quad）CRUD 自定义布局，经 /twin/scene?layout=<id> 访问并响应式适配桌面与窄屏。
类型：product
影响调查边界：是

### D2 · 已确认
模型绑定以空间多选为主（命中节点及子孙空间），支持排除子空间(段)/整类模型/单个摆放及追加已定位的摆放或模型（不给未摆放模型编造坐标），容器页实时预览命中模型清单与摆放数。
类型：product
影响调查边界：是

### D3 · 已确认
容器页各插件插槽严格「纯引用逻辑实例」（启用开关 + 选择实例 + 只读参数预览 + 跳转编辑链接），不做容器级参数局部覆写表单。
类型：product
影响调查边界：是

### D4 · 已确认
环境、地形、图像调整、视口交互四大能力插件 100% 同构：单 Cordis 宿主托管 *_instances 与 *_container_bindings；environment 自持可选 webServer、复用 mountEnvironmentEditor、支持 bootstrap: true 并清理 legacy-bundle 环境寄宿；取消「图像调整」与「环境预设」左侧菜单并保留 302 重定向。
类型：product
影响调查边界：是

### D5 · 已确认
直接开放逻辑插件实例的新建、复制、独立命名、编辑与删除（删除仍被引用的实例严格返回 409），避免现有容器差异化能力倒退。
类型：product
影响调查边界：是

### D6 · 已确认
删除容器采用墓碑两阶段协议（检查布局引用 → 在线绑定二次确认 → 单事务落 deleting=TRUE 墓碑 → 并发幂等清理在线插件绑定 → 物理删行，重启续跑）；已停用插件不阻断删容器，重启用后检出并一键清理孤儿绑定。
类型：product
影响调查边界：是

### D7 · 已确认
容器目录与四大能力插件统一采用 PG 独立表（storageConfigFile）+ 本地 SQLite 回退（stateFile）双驱动；旧 catalogFile / .spaces.json / .environment.json / 旧预设清单在首次库空时一次性导入为种子（原样保留环境预设 UUID），之后以数据库为单一真源。
类型：product
影响调查边界：是

### D8 · 已确认
FormalContainerDirectoryService 升级为异步实时接口；formal-viewport-clients.ts 动态读取布局并放行自定义布局；管理态接口与运行态生效快照分离，SceneSlotContributor 显式声明 reloadMode（hot-update vs rebuild-slot）。
类型：product
影响调查边界：是

### D9 · 已确认
T4 将混排在 /twin/scene-containers 的验证容器与验证布局剥离归还 scene-verification 自有入口；按 T1～T8 八张细化子工单交付，完整覆盖 package.json 导出与打包、esbuild 构建、plugin-detail-diagram-specs 锚点、Open Design 原型、product-flows、两张全景图及 8 组受影响 E2E。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：如需进入受管 B 阶段只读核验：核对 T1～T8 涉及的既有单测、E2E 用例（01/02/03/04/06/07/13/14）与 Open Design 核对脚本的具体受影响断言与数据夹具依赖，确保拆单后各 PR 边界零遗漏。
- 权限：只读源码、单测、E2E 用例、构建脚本与文档治理配置
- 待查问题：
- Q-I1：e2e/specs/01~14 与 test/*.test.js 中哪些用例强依赖 /twin/image-adjustments、/twin/environment-presets 菜单项或 /twin/scene-containers 中的 scene-stage 表单？
- Q-I2：scripts/build/build-viewport.mjs、package.json files 与 scripts/checks/check-architecture.mjs 在新增四插件内部面板与容器插槽模块时需要哪些精确改动？

## 记录方式
整轮汇总（可切换为逐条记录）

条目确认和保存草稿都不构成整版调查放行。
