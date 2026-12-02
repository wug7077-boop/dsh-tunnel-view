# T4：Open Design 容器装配总控台与剥离验证容器混排

- **Status**: Draft
- **Blocked by**: T3
- **Design Ref**: [spec.md](../spec.md)（D1、D3、D9）· [design.md §1, §5, §6](../design.md)

## 目标与范围

按仓库 Open Design 规范重设计 `/twin/scene-containers` 为**正式场景容器装配总控台**，并将原混排其中的**验证容器与验证布局（`scene-stage`）**彻底归还 `scene-verification` 插件：
1. **Open Design 原型先行**：先产出 `/twin/scene-containers` 的 Open Design HTML/CSS 原型并落盘至 `docs/explanation/design/scene-containers-prototype/`，作为后续实现与尺寸对照底稿；
2. **重构正式容器总控台（`/twin/scene-containers`）**：
   - 左侧：可筛选正式容器列表（含「新建容器」弹窗/表单）+ 正式大屏布局管理区（编辑 `layout-overview`/`layout-work` 槽位、按预置栅格模板新建/编辑/删除自定义布局、直达 `/twin/scene?layout=<id>`）；
   - 右侧：容器头部（改名、启停开关、打开大屏、删除容器及二次确认级联解绑弹窗）+ Tab 导航；
   - 固定内建 Tab：`基础与镜头`（镜头预设增删改）+ `空间与模型`（沿用并优化 T1 的空间多选、微调与实时模型清单预览）；
   - 动态插槽 Tab：读取 `GET /twin/api/formal-scene/container-slots`（源自 `tunnelContainerConfig.list()`），按 `order` 动态挂载每个在线能力插件的 ESM `panelModuleUrl`（切换容器/Tab 时中止 `AbortSignal` 并执行清理函数）；
   - **彻底移除** `web/scene-containers.js` 中对 `data-verification-enabled`、`/twin/api/scene-stage` 与 `/twin/api/scene-stage/save` 的硬编码调用；
3. **验证容器与验证布局归位 `scene-verification`**：
   - 在 `/twin/scene-verification`（或 `scene-verification` 自有子面板/插件配置项）承接验证容器（名称、启停、环境预设、灯光区域、镜头坐标）与验证显示布局的编辑及「查看验证大屏」入口，保持验证能力零丢失。

## 允许修改路径

- `docs/explanation/design/scene-containers-prototype/**`（新增 Open Design 原型）
- `src/formal-scene.ts`（暴露 `GET /twin/api/formal-scene/container-slots` 等容器台辅助接口）
- `web/scene-containers.html`
- `web/scene-containers.js`
- `web/scene-containers.css`
- `web/scene-verification.html`
- `web/scene-verification.js`
- `web/scene-verification.css`
- `scripts/verify/verify-open-design.mjs`（更新就绪选择器 `#container-list` 与原型对照）
- `scripts/verify/verify-scene-stage.mjs`（将验证容器与验证布局表单校验迁至 `scene-verification` 新入口）
- `scripts/verify/verify-container-spaces.mjs`（移除等待「验证」行的硬编码断言）
- `test/scene-verification.test.js`、`test/environment-editor.test.js`、`test/plugin.test.js`
- `e2e/specs/02-workspace-shell.spec.mjs`
- `e2e/specs/07-scene-verification.spec.mjs`

## B 阶段取证硬约束

- `e2e/specs/07-scene-verification.spec.mjs:267-274`、`scripts/verify/verify-scene-stage.mjs:122-184` 与 `test/plugin.test.js:363-368` 强依赖原 `/twin/scene-containers` 上的验证容器/布局表单，剥离验证容器时**必须同批迁移这些用例与验证脚本**至 `scene-verification` 自有入口。
- `scripts/verify/verify-open-design.mjs:28,51-52` 严格断言原型 `#nav a` 链接数与实际页面一致，且用 `#container-list input[type="radio"]` 作为就绪选择器，须同步更新原型与脚本。

## 验收项（AC）

- **AC10（Open Design 原型对照）**：保留原型来源，在桌面与窄屏尺寸下对照原型与 `/twin/scene-containers` 实际页面，无溢出、无菜单遮挡、交互流程完整。
- **AC11（验证剥离与插槽宿主就位）**：`/twin/scene-containers` 源码与运行态不再请求 `/twin/api/scene-stage`；验证容器与验证布局可在 `scene-verification` 自有入口正常编辑保存并打开验证大屏；注册测试用模拟 `ContainerConfigContribution` 时，容器页动态出现对应 Tab，停用后自动消失且不报错。

## 验证命令

- `npm test`
- `node scripts/verify/verify-open-design.mjs`
- 针对性 E2E：`02-workspace-shell.spec.mjs`、`07-scene-verification.spec.mjs`、`06-formal-boards.spec.mjs`
