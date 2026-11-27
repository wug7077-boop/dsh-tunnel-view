# 架构约束与模块解耦收口规格草稿（P0～P2 全量推进）

> **本文回答什么问题**：在继续迁入设备、看板、联动、AI 中枢等 30+ 个后续功能入口前，如何分阶段补齐 `dsh-tunnel-view` 的架构静态门禁、微内核扩展点、跨包边界与存储/视口隔离，使新插件真正做到「即插即用、零越界耦合」。
>
> **状态**：主题草稿（`.scratch/architecture-decoupling-constraints/spec.md`），待维护者审阅确认后，按 [工单与正式方案](../../docs/agents/issue-tracker.md) 通过 `/to-spec` 发布至 GitHub Issue，并按需通过 `/to-tickets` 拆分为三阶段实施工单。
>
> **盘点基线**：`41a22655f006251dab955b34df5fe1ed7beaf072`（含最新接入的 `dsh-tunnel-view/image-adjustments` 插件）。

---

## Problem Statement

仓库目前已完成 7 个 DSH 插件入口（主入口、`formal-scene`、`assets`、`scene-verification`、`environment`、`vegetation`、`image-adjustments`）及独立渲染包 `dsh-seedthree-renderer` 的初步拆分，但实查基线 `41a22655f006251dab955b34df5fe1ed7beaf072` 暴露出以下结构性耦合与隔离缺口——最新新增 `image-adjustments` 插件时已再次复现多处散弹式改动：

1. **静态门禁与类型检查存在大面积真空**
   - `scripts/check-architecture.mjs` 遗漏 `src/vegetation-plugin.ts` 与子包 `packages/dsh-seedthree-renderer`；其 `moduleId()` 未解析无扩展名导入及 `@shared/*`、`@admin/*`、`legacy/*` 别名，导致 `frontend/src` 139 个模块在依赖图中实际断链（0 条有效内部边）。
   - 根 `tsconfig.json` 仅包含 `src/`，渲染包 `tsconfig.json` 仅包含 3 个 Node 入口文件；`frontend/src`（139 文件）与渲染包 `src/frontend`（72 文件）共 211 个 TS/TSX 模块无 `tsc` 编译期校验，且 `frontend/` 中滞留 62 个（44.6%）未被任何入口引用的历史死代码。
   - 根仓 `test/` 与 `scripts/` 多处通过相对路径穿透导入 `packages/dsh-seedthree-renderer/src/**` 私有实现，破坏 ADR 0001 的独立包封装。
2. **主插件与 Admin 导航壳层呈「中心辐射耦合」**
   - `src/index.ts` 静态导入并默认隐式拉起 `assets` 与 `formal-scene`，易与显式 Profile 重复初始化冲突。
   - `src/admin-pages.ts` 集中硬编码全部 15 个页面与 6 个 `adminScopes`；`src/vegetation-admin-pages.ts` 另写一套正则替换菜单，每新增一个插件（如 `image-adjustments`）都要同时改两处菜单文件，且页面间侧边栏仍不一致。
   - `src/environment-preset-admin.ts` 跨插件直读验证插件私有的 JSON 文件执行离线引用保护。
3. **业务插件与特定隧道项目夹具、隐式宿主路径耦合**
   - `src/formal-scene-directory.ts` 模块加载期同步读取 `fixtures/formal-scene/catalog.json` 并硬编码 `scene-s0` 路由；如今 `formal-scene`、`index`、`image-adjustments` 三处依赖该静态夹具，无法通过配置复用至第二座隧道项目。
   - `src/vegetation-plugin.ts` 与 `src/image-adjustments-plugin.ts` 在未传配置时隐式回退到 `$HOME/.local/state/dsh-tunnel-view` 与内置快照，与其他插件显式路径隔离策略不一致。
4. **前端契约分裂、视口双模混写与请求期同步 I/O**
   - `web/vegetation-admin.js` 通过无类型全局变量 `window.vegEditor` 调用 IIFE 产物，引发 `import.meta.env` 打包空值告警。
   - 主包与渲染包逐字复制了 6 份共享配置/色彩源码，缺少单一真源校验。
   - `web/scene-viewport.js` 通过 `Array.isArray(run.geometries)` 混写正式与验证双模逻辑，且每次新增渲染效果（如 `image-adjustments`）都必须侵入修改视口主文件。
   - `src/vegetation-admin-pages.ts` 在 HTTP 请求期执行同步 `readFileSync` 阻塞事件循环。
5. **契约、错误信封与持久化锁作用域不统一**
   - 除 `tunnelLineSnapshots` 外，其余 Cordis 服务均未做 `declare module '@deepseek-ai/cordis'` 强类型声明；全仓跨模块反向依赖 `src/scene-baseline.ts` 中的 `VerificationError` 与 `record()`；HTTP 错误响应分裂为 `{ code, data, message }`、`{ error }`、`{ message }` 三种格式。
   - `src/scene-config-write.ts` 使用模块级全局单锁串行化不同文件写入，且 `src/scene-environment-bindings.ts` 的 `save()` 自身未加锁。
   - PostgreSQL `tunnel_view.catalog` 单行 `id = 1` 大 JSONB + 全局 `pg_advisory_xact_lock(20261123, 4178)` 无法承载后续高频设备状态与实时控制域。

---

## Solution

按「**先立门禁与止血（P0） → 再建微内核壳层与契约解耦（P1） → 最后按新业务批次推进视口插件化与存储演进（P2）**」三阶段全量落地 `A1～A5`（架构硬门禁）与 `D1～D5`（解耦设计规范）。

详细技术设计与子工单切分见配套草稿 [design.md](./design.md)。待本方案提交后，在正式 GitHub Issue 的 `Design Document` 段填入 `spec.md` 与 `design.md` 的 40 位完整提交永久链接。

### 拟建 GitHub 工单与依赖拓扑（对应协枢 Wayfinder / 子工单流程）

| 序号 | 拟建工单 | 覆盖条目 | 阻塞关系 | 交付粒度 |
| --- | --- | --- | --- | --- |
| **父议题** | 架构约束与解耦收口路线图（`wayfinder:map` 或主跟踪 Issue） | 全量 `A1～A5`、`D1～D5` | 统筹 P0→P1→P2 | 规划与结档入口 |
| **工单 P0** | 补齐静态架构门禁、全栈类型检查、跨包黑盒与写锁/IO 隔离 | `A1(解析与补盲)` `A2` `A3(测试解耦)` `A4(锁)` `A5` | 无前置阻塞，立即开工 | 1～2 个独立 PR，零破坏性变更 |
| **工单 P1** | 落地微内核工作台壳层、反向引用守卫、强类型契约与配置外置 | `A1(默认拒绝白名单)` `A3(单一真源)` `A4(去夹具)` `D1` `D2` `D3` `D4(1~3)` | `Blocked by: P0` | 可按后端壳层/契约（切片 A）与前端 ESM/去夹具（切片 B）并行或顺序推进 |
| **工单 P2** | 3D 视口内核插件化与高频新域独立存储契约 | `D4(4)` `D5` | `Blocked by: P1` | 随设备/看板等首个高频新域迁入前实施 |

---

## User Stories

- **作为插件开发者**，我希望新增一个业务插件（如设备管理、看板、图像调整）时，只需在自身目录内实现功能并向工作台壳层注册菜单/路由，无需修改其他业务插件、主入口或中心菜单表，且 `npm test` 能自动拦截任何越界导入与类型错误。
- **作为运维与部署人员**，我希望不同隧道项目与隔离 Profile 能通过显式配置文件复用同一套 `formal-scene`、`vegetation`、`image-adjustments` 插件，不再隐式读包内田东/梧桐山夹具或写入宿主 `$HOME`，也不必担心新旧 Profile 组合装配时发生重复挂载冲突。
- **作为架构维护者**，我希望主包与独立渲染包 `dsh-seedthree-renderer` 保持严格黑盒边界与单一配置真源，重构渲染包内部目录不会击穿主仓测试，且后续接入高频设备状态与 3D 实时图层时不会受限于单文件视口与单行 JSONB 锁。

---

## Implementation Decisions

### 1. 五层单向依赖模型（A1）
仓库源码强制划分为 L0～L4 五层，只允许上层依赖下层，同层 L3 插件禁止静态互引：
- **L0 纯领域核心**：`mileage.ts`、`linear-span*.ts`、`chainage.ts`、`reference-point.ts` 及纯几何算法（零 I/O、零宿主、零 DOM）。
- **L1 公开契约与共享 Schema**：`*-contract.ts`、统一 `HttpDomainError`、Cordis `Context` 强类型声明、双包共享配置 Schema（仅允许 `import type` 引用 Cordis）。
- **L2 壳层与宿主基础设施**：`web-resource.ts`、动态工作台导航壳层 `WorkspaceShell`、按路径分桶原子写工具、纯 3D `ViewportCore`（不含具体业务域与项目夹具）。
- **L3 独立业务/渲染插件**：线路、`assets`、`environment`、`vegetation`、`image-adjustments`、`formal-scene`、`scene-verification`、`dsh-seedthree-renderer`（仅允许依赖 L0/L1/L2 与本插件私有目录）。
- **L4 组合与兼容装配**：独立 `dsh-tunnel-view/legacy-bundle` 兼容入口、`cordis.patch.yml` 与 Profile 配置（不可被任何下层反向依赖）。

### 2. 三阶段实施范围与硬约定

#### P0：门禁止血与安全基线
- **A1 补盲**：改造 `scripts/check-architecture.mjs` 使用 `ts.resolveModuleName` 解析无扩展名导入与 esbuild 别名（`@shared`、`@admin`、`legacy`），纳入 `vegetation-plugin.ts`、`image-adjustments-plugin.ts`、`frontend/src/**` 与 `packages/dsh-seedthree-renderer`。
- **A3 跨包黑盒解耦**：将 `test/` 与 `scripts/` 中直接相对导入 `packages/dsh-seedthree-renderer/src/**` 的白盒测试迁移至渲染包自身测试目录或改为仅通过公开导出/构建产物测试，随后在架构门禁中禁止主仓穿透子包 `src/`。
- **A2 全栈类型与孤儿门禁**：新增根 `tsconfig.frontend.json`（`noEmit: true`）与渲染包前端类型检查并纳入 `npm test`；删除 `frontend/` 下 62 个未引用遗留文件及渲染包内 4 个未引用文件，新增基于构建依赖图的孤儿源码检测。
- **A4 写锁隔离 & A5 异步 I/O**：将 `src/scene-config-write.ts` 的全局单锁改为按 `resolve(filePath)` 分桶的队列锁，在 `src/scene-environment-bindings.ts` 的 `save()` 内显式加锁；消除 `src/vegetation-admin-pages.ts` 请求期同步 `readFileSync`。

#### P1：微内核壳层、强类型契约与配置外置
- **L1 契约统一（D4.1～D4.2）**：从 `src/scene-baseline.ts` 抽离通用 `HttpDomainError` 与 `asRecord`；为全部跨插件服务补齐 `declare module '@deepseek-ai/cordis'` 强类型声明并采用 `inject: { required, optional }`；固化**新增 HTTP 接口统一响应信封**规范（已有接口保持兼容）。
- **A3 单一真源**：消除主包与渲染包重复的 6 份共享配置/色彩源码（通过内部共享包经 esbuild 内联打包，或在 `check:architecture` 强制哈希一致性校验）。
- **D1 微内核工作台壳层**：新增 `tunnelWorkspaceShell` 服务，由各插件在 `apply(ctx)` 中用 `ctx.effect` 注册页面、菜单组与静态资源；统一 `admin-pages.ts` 与 `vegetation-admin-pages.ts`，移除两处硬编码菜单。
- **D3 反向引用守卫**：在 `SceneEnvironmentService` 新增 `registerReferenceProvider` 扩展点，由 `formal-scene` 与 `scene-verification` 主动注册引用检查器（停用离线校验改由对应插件提供纯只读检查器配置），消除 `environment-preset-admin.ts` 跨插件直读 JSON。
- **D2 主入口瘦身**：将 `src/index.ts` 的隐式组合逻辑拆至独立导出 `dsh-tunnel-view/legacy-bundle`，主入口仅承载核心线路能力；各子插件加入同 Context 重复挂载检测，避免新旧 Profile 混配冲突。
- **A4 项目数据外置**：`formal-scene` 容器/布局目录支持由配置注入（`catalogFile`），`image-adjustments` 通过只读容器目录契约获取容器列表而非静态 `import formal-scene-directory.ts`；`vegetation` 与 `image-adjustments` 的 `stateFile` 收口隐式 `$HOME` 行为，明确区分显式部署配置与开发回退。
- **D4.3 前端 ESM 契约化**：将 `scripts/build-vegetation-admin.mjs` 产物由 `iife` 改为 `esm`，移除 `window.vegEditor` 全局对象，改为与 `environment-editor` 一致的显式导出 `mountVegetationEditor(host, props)`。
- **A1 默认拒绝白名单与文档落盘**：将 `scripts/check-architecture.mjs` 升级为 L0～L4 默认拒绝白名单模式；同步更新 `docs/reference/plugins.md` 并沉淀 `docs/adr/0003-architecture-and-decoupling-constraints.md`。

#### P2：视口内核插件化与存储演进
- **D4.4 视口内核拆分**：将 `web/scene-viewport.js` 拆为纯粹的 `ViewportCore`（渲染循环、相机、尺寸、上下文恢复、基础环境）与标准 `ViewportExtension` 接口；把正式地形、模型合批、植被覆盖、图像后处理调整、验证回执分别收敛为独立扩展，消除 `if (formal)` 分支，验证插件不再打包正式场景代码。
- **D5 高频域存储隔离规范**：制定新域持久化约束与 Repository 模板——后续新增设备台账、测点绑定、实时状态、批量控制等实体禁止写入 `tunnel_view.catalog` 单行 JSONB，必须按插件独立建表并使用行级 `revision` 乐观锁。

---

## Testing Decisions

每阶段均须通过 `npm test`（含 `check:architecture`、`tsc`、构建与全量单元测试），并在独立 DSH Profile 上完成装配/停用/重装生命周期及关键页面浏览器回归。切片验收项如下：

### P0 验收项
- **AC1（架构门禁全覆盖）**：`scripts/check-architecture.mjs` 的单元测试覆盖以下反例并全部拦截失败：
  1. `src/vegetation-plugin.ts` 反向导入其他业务插件实现；
  2. `frontend/src` 通过无后缀路径或 `@shared`/`legacy` 别名越界导入；
  3. 主仓 `src/`、`web/`、`test/` 相对路径穿透 `packages/dsh-seedthree-renderer/src/**`。
- **AC2（全栈类型与孤儿门禁）**：`npm test` 执行根 `src/`、根 `frontend/src` 与渲染包 `src/frontend` 的 `tsc --noEmit` 零报错；62 个历史未引用文件已清理，故意添加未引用模块可被孤儿检测拦截。
- **AC3（写锁与异步 I/O）**：并发写入两个不同配置文件不互相阻塞，并发写入同一环境绑定文件通过 `save()` 内部串行锁无丢失更新；`src/vegetation-admin-pages.ts` 不再出现请求期同步 `readFileSync`，且既有植被工作台 HTTP/浏览器回归通过。

### P1 验收项
- **AC4（微内核导航一致性）**：在「仅主插件」「主+植被」「主+资产+正式+图像调整+植被」三种装配组合下，访问任意管理页（含 `/twin/vegetation-config`、`/twin/image-adjustments`）渲染出的侧边栏菜单完全一致；卸载任一插件后其菜单项与路由自动消失且重装恢复。
- **AC5（契约与引用守卫）**：全仓 `src/` 无裸字符串 `ctx.get('tunnel...') as ...` 强转；`environment-preset-admin` 不再静态依赖验证目录解析实现；正式/验证容器引用保护与停用场景保护行为与基线一致。
- **AC6（主入口瘦身与配置外置）**：通过 `dsh-tunnel-view/legacy-bundle` 可兼容旧组合 Profile；独立 Profile 重复声明同一插件时给出明确错误而非静默重复注册；用自定义非田东测试容器目录配置启动 `formal-scene` 与 `image-adjustments` 可正常渲染与保存。
- **AC7（前端 ESM 与默认拒绝白名单）**：`window.vegEditor` 不再存在，植被工作台构建无 `empty-import-meta` 告警且草稿/预览/绑定回归全通；`check-architecture.mjs` 启用 L0～L4 默认拒绝白名单；`docs/reference/plugins.md` 与 `docs/adr/0003-*.md` 已同步更新。

### P2 验收项
- **AC8（视口内核解耦）**：`scene-verification` 构建产物不再包含正式地形、合批模型与森林代码；`formal-scene` 与 `scene-verification` 的浏览器回归（含图像调整、环境切换、植被加载与 WebGL 上下文恢复）全部通过。
- **AC9（存储隔离范式）**：产出独立表 + 行级乐观锁 Repository 参考规范并写入架构文档与检查清单，确认 `tunnel_view.catalog` 不新增非资产域字段。

---

## Out of Scope

- 不改变已有公开 HTTP 接口路径及历史响应信封格式（避免破坏现存前端与外部脚本兼容；统一信封仅约束新增接口）。
- 不在本轮迁移 `tunnel-view-dsh` 剩余业务功能（设备、看板、联动、AI 中枢、驾驶舱等按各自独立业务批次推进）。
- 不重做 `tunnel_view.catalog` 现有资产数据的关系型拆表迁移（保持田东隧道已迁移库兼容，仅约束未来高频新域独立建表）。
- 不处理 `docs/other/TECH_DEBT.md` 中的 AMD GPU 桥底性能、植被风场画面对照与 AO/MSAA/SPOM 延期项。
