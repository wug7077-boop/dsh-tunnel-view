# 分层自动化测试用例库（Test-as-Code）建设规格

> **本文回答什么问题**：在 `dsh-tunnel-view` 完成 P0～P2 架构解耦后，如何将隔离实包端到端验收脚本与仓库现有零散的 `verify-*.mjs` 整合为规范的「四层测试职责架构 + Test-as-Code 隔离实包 E2E 用例库」，在零污染本地数据、低维护成本的前提下建立可重复回归能力，并为其他项目提供可直接复用的分层测试参考蓝图。
>
> **用途**：本页固定两期实施的范围与验收要求。实施票、依赖及进度由 GitHub 工单维护。
>
> **盘点基线**：`ea9b6564ad0f7327d6de35421e6527c60241e486`（PR #19 合入后的 `main`）；实包端到端验收原型参见 [PR #19 验收评论](https://github.com/wug7077-boop/dsh-tunnel-view/pull/19#issuecomment-7216777130) 与保留目录 `/tmp/dsh-e2e-00bd7b5/bin/`。

---

## Problem Statement

随着 P0～P2 合入 `main`，本仓底层静态门禁与单元测试已形成强保障，但**端到端回归与跨插件整合验证层**依然呈碎片化形态。基于基线 `ea9b6564ad0f7327d6de35421e6527c60241e486` 的实际盘点，现状呈现明显的「**底盘强、中上层散**」：

1. **L0 静态门禁与 L1 单元/契约测试已完备（49s CI 全绿）**
   - L0 门禁覆盖 4 项快速校验：`check:architecture`（427 模块 L0–L4 默认拒绝白名单）、`check:types`（根端 `src/` + `frontend/src/` + 渲染包 `src/frontend/`）、`check:dead-modules`（206 文件）与 `check:shared-sync`（6 份跨包共享源码哈希同步）。
   - L1 测试包含根仓 `test/`（33 个文件、151 项测试）与渲染包 `packages/dsh-seedthree-renderer/test/`（3 个文件、27 项测试），在 GitHub Actions `Xieshu delivery checks / candidate-test` 中无需 DSH 实例或浏览器即可稳定通过。
2. **仓库 `scripts/` 堆积了 55+ 个非门禁脚本，职责混杂且无法统一执行**
   - [scripts/](../../scripts) 目录下目前已累积超过 55 个文件（含 30+ 个 `verify-*.mjs` 与 5 个 `diagnose-*.mjs`），把轻量回归、实包 HTTP 检查、浏览器功能验证、重资产 GPU 压力复测以及历史临时排查探针混在同一目录。
   - 各脚本各自启动 Playwright、各自实现报错收集与截图，缺少统一配置、标签筛选、失败 Trace 留存与汇总报告。
3. **缺少自包含的最小测试种子（Minimal Seed），隔离实包验收高度依赖本机人工环境**
   - 如 `scripts/verify-container-spaces.mjs`（第 46 行）与 `scripts/verify-environment-editor.mjs`（第 117 行）假定容器内已预先挂载真实发布资产；`scripts/verify-vegetation-admin-menu.mjs` 强依赖外部 `VEGETATION_ADMIN_LOGIN_URL` 与真实模型（`modelId 1` / `versionId 9779` / `mesh 1001822`），导致在纯净隔离 DSH 实例上直接超时或失败。
   - PR #19 实包端到端验收期间虽通过临时目录 `/tmp/dsh-e2e-00bd7b5/bin/` 跑通了全部验证并实现用户数据零写入，但相关能力目前只以 11 个硬编码路径/端口的临时脚本形式存在，未工程化进仓库。
4. **存在真实的端到端回归盲区与跨插件联动缺口**
   - **打包与装配契约**：缺少一键复现「`npm pack` 双包 → `dsh plugin add` → 显式拆分（A）/ `legacy-bundle`（B）/ 重复挂载守卫（C）→ 验证视口产物零正式代码泄漏」的标准回归入口。
   - **图像调整（`/twin/image-adjustments`）**：仓内已有单元测试，但 `scripts/` 中针对浏览器保存、过期修订 `409` 及与正式大屏 `BroadcastChannel` 就地联动的端到端测试脚本为 `0`。
   - **跨页工作台菜单一致性**：`scripts/verify-open-design.mjs` 依赖外部原型 HTML 文件，缺少独立于外部原型的跨 6 管理页 + 大屏 DOM/样式一致核查。

---

## Solution

按 **Test-as-Code** 管理四层测试职责，将隔离实包 E2E 用例纳入 `e2e/`，并在二期建立产品流程索引 `docs/reference/product-flows.md`。两期实施从 PR #19 的隔离实包验收脚本提取可复用能力。L0–L3 编号用于测试职责。应用包的 L0–L4 依赖约束见 [ADR 0003](../../docs/adr/0003-architecture-and-decoupling-constraints.md)。

配套架构与跨项目复用蓝图见：
- 详细设计与模块契约：[design.md](./design.md)
- 交互式四层职责与 Test-as-Code 架构图：[architecture-and-design.html](./architecture-and-design.html)

### GitHub 工单与实施顺序

| 序号 | 工单 | 范围摘要 | 阻塞关系 |
| --- | --- | --- | --- |
| **父议题** | 分层自动化测试用例库建设（Test-as-Code） | 确立 L0–L3 分层职责及 `e2e/` 用例库总路线 | 统筹一期 → 二期 |
| **一期（MVP）** | 构建隔离实包 E2E 沙箱底座与核心盲区用例库 | 落地 `e2e/harness/`、`01/02/04/06` 四个 spec、`npm run test:e2e:packed` 与 `test:e2e:smoke` | 无前置实施票，由维护者确认开工 |
| **二期（收编）** | 收编存量 `verify-*`、建立流程索引并退场重复脚本 | 收编 `03-environment-presets`、`05-vegetation-admin`、`07-scene-verification`，建立 `docs/reference/product-flows.md` 双向索引，逐步退场被替代的 `verify-*.mjs` | `Blocked by: 一期` |

---

## User Stories

- **作为插件开发者**，我希望平时改代码或提 PR 时依然能在 1 分钟内靠纯 Node 的 `npm test`（L0 + L1）拿到快速反馈；当改动涉及插件入口、打包清单、管理页壳层或 3D 视口行为时，能运行一条确定性命令在 `mkdtemp` 隔离沙箱中对真实 `.tgz` 产物与 Chrome 执行闭环验收，而不必手工起停 DSH 或担心污染我的 `~/dsh-tunnel-view-data`。
- **作为发布与质量维护者**，我希望全部关键端到端流程统一受管于 `e2e/specs/` 并按标签分级执行，任何失败自动输出 JSON/HTML 报告、截图与 Trace，且能在 `docs/reference/product-flows.md` 中一目了然查到每个业务流程对应的 L1 单测与 L2 E2E 用例。
- **作为其他项目的技术负责人**，我希望通过本项目沉淀的 `spec.md`、`design.md` 与 `architecture-and-design.html`，直接复用「L0–L3 四层职责边界 + `Artifact + Minimal Seed + Ephemeral Harness`」模式，避免测试库出现慢、脆、难维护的「雪糕筒反模式」。

---

## Implementation Decisions

### 1. 四层职责架构（跨项目通用）

严格守住“底部厚实快速、中层聚焦契约、顶部狭窄专项”的分层金字塔，**严禁把能在 L1 覆盖的参数组合与逻辑分支塞进 L2 浏览器测试**：

| 层级 | 职责定位 | 目标耗时 & 环境 | 触发时机 | 禁止放入项 |
| --- | --- | --- | --- | --- |
| **L0 静态门禁** | 依赖层级、全栈类型、死代码图、双包共享源码同步 | ~5s，纯 Node | 本地预检 & 每次 PR 必选 | 业务功能逻辑、网络或进程启停 |
| **L1 单元与进程内契约** | 算法、状态机、写锁队列、Cordis 内存装配、HTTP 状态码、ViewportCore 钩子 | ~15s，纯 Node | 本地预检 & 每次 PR 必选 | 真实打包命令行、真实浏览器渲染与耗时像素断言 |
| **L2 隔离实包 E2E 用例库** | `npm pack` 实包装配、CLI 生命周期、跨页 DOM/样式一致性、WebGL2 首帧、跨页 `BroadcastChannel` 联动 | ~1–2 min，`mkdtemp` 隔离 DSH + Chrome | 改入口/打包/跨页壳层/视口/发版前必跑 | 穷举表单验证细节、百万面真资产压力测试 |
| **L3 专项性能与真库验收** | 满载 3,675 摆放 GPU 稳定性、真实植被画质像素比对、真实 PG/MinIO 迁移演练 | 5–20 min，特定 GPU 与独立真实数据副本 | 渲染/性能调优专项、大版本发版前 | 日常高频主分支回归门禁 |

### 2. `e2e/` Test-as-Code 目录蓝图

```text
e2e/
├── README.md                          # 用例库索引、标签约定与隔离执行命令
├── playwright.config.mjs              # 统一配置：静音 Chrome、循环地址守卫、失败自动截图/Trace、报告输出
├── harness/                           # 完全参数化、零硬编码路径与端口的通用沙箱底座
│   ├── dsh-sandbox.mjs                # git archive/工作树打包 -> npm pack -> mkdtemp -> dsh plugin add -> PGID 进程回收
│   ├── seed-minimal.mjs               # 自包含极简测试数据（轻量 GLB + 最小线路快照 + 空间节点）
│   └── assertions.mjs                 # 0 pageerror、0 4xx/5xx 守卫、静态产物 SHA-256 逐字节比对、PNG 像素 Diff
├── specs/                             # 按业务域拆分的正式端到端用例（带 @packed / @smoke / @cross-page / @webgl 标签）
│   ├── 01-packed-assembly.spec.mjs    # 【一期】打包清单 + 场景 A/B/C 装配矩阵 + 验证视口零正式代码泄漏
│   ├── 02-workspace-shell.spec.mjs    # 【一期】6 管理页 + 大屏侧栏 DOM/计算样式一致与窄屏抽屉
│   ├── 03-environment-presets.spec.mjs # 【二期】环境预设 CRUD + 绑定 formal/stage + 409 引用守卫 + 预览
│   ├── 04-image-adjustments.spec.mjs  # 【一期】SMAA/Bloom 保存回读 + 409/404 + BroadcastChannel 大屏就地生效
│   ├── 05-vegetation-admin.spec.mjs   # 【二期】ESM 导出零全局污染 + 草稿/保存回读 + 窄屏（合并去重旧脚本）
│   ├── 06-formal-boards.spec.mjs      # 【一期】空目录态 + 注入最小 GLB 后 WebGL2 渲染 + 视角切换 + 空间绑定同步
│   └── 07-scene-verification.spec.mjs # 【二期】衔接 verify-scene / verify-scene-stage 主验证链路
└── artifacts/                         # .gitignore 忽略；统一保存报告与失败现场
```

### 3. 两期实施拆分

- **第一期（MVP 隔离实包闭环）**：
  1. 从 `/tmp/dsh-e2e-00bd7b5/bin/` 提炼 `e2e/harness/{dsh-sandbox.mjs, seed-minimal.mjs, assertions.mjs}`，消除硬编码路径与固定端口（动态分配空闲回环端口、动态清理 `DSH_HOME`、按 `-PGID` 安全回收）。
  2. 补齐当前仓内真正缺失的 4 个核心 spec：`01-packed-assembly`、`02-workspace-shell`、`04-image-adjustments`、`06-formal-boards`。
  3. 在 `package.json` 增加 `test:e2e:packed` 与 `test:e2e:smoke` 入口；确保 `npm run check:architecture`、`npm run check:dead-modules` 与 `npm test` 不受 `e2e/` 新增影响，依然保持纯 Node 零外部环境通过。
- **第二期（存量收编与轻索引追溯）**：
  1. 在隔离实例支持最小发布模型夹具的前提下，将 `03-environment-presets`、`05-vegetation-admin`、`07-scene-verification` 收编进 `e2e/specs/`。
  2. 落地 `docs/reference/product-flows.md`，按 `Flow ID -> L1 test/ -> L2 e2e/specs/ -> L3 scripts/` 建立机器可核验的双向流程索引。
  3. 对已被完全替代的 `scripts/verify-*.mjs` 与历史一次性探针执行归档或退场清理。

### 4. 本次 `/tmp/dsh-e2e-00bd7b5/bin/` 11 个脚本去留清单

| 临时脚本 | 处置方式 | 目标归属 / 理由 |
| --- | --- | --- |
| `start-dsh.sh`、`stop-dsh.sh`、`c-variant.mjs`、`c-repeat.sh`、`google-chrome-muted` | **重构参数化** | 合并为 `e2e/harness/dsh-sandbox.mjs` 与 `playwright.config.mjs` |
| `e2e-cross-pages.mjs` | **拆解提炼** | 菜单一致性入 `02-workspace-shell`；图像调整入 `04-image-adjustments`；预设引用保护入二期 `03`；植被部分避免与 `verify-vegetation-admin*` 重复 |
| `e2e-formal-boards.mjs` | **拆解提炼** | 空目录态 + 最小 GLB 渲染 + `BroadcastChannel` 联动与空间绑定同步入 `04` 与 `06` |
| `finish-environment-editor.mjs`、`explore-veg.mjs`、`dump-menu.mjs`、`probe-gl.mjs` | **直接丢弃** | 属于临时探针与特定中断现场续跑脚本，待一期落地后随 `/tmp/dsh-e2e-00bd7b5/` 一并清除 |

---

## Testing Decisions

按实施阶段逐项核验。

- **AC1（`npm test` 与静态门禁零退化 · 一期）**：`npm test` 依然无需 DSH CLI 或 Chrome、在纯 Node 环境下全绿通过；`check:architecture` 与 `check:dead-modules` 对 `e2e/` 边界定义明确且不报错、不误删 `e2e/` 模块。
- **AC2（隔离与幂等性 · 一期）**：连续执行两遍 `npm run test:e2e:packed`，每次均使用独立 `mkdtemp` 临时目录与空闲回环端口；执行前/后扫描 `~/dsh-tunnel-view-data`、`~/.dsh/profiles` 与临时进程/端口，确认零写入、零残留进程。
- **AC3（一期四个 Spec 全绿与反例拦截能力 · 一期）**：`01-packed-assembly`、`02-workspace-shell`、`04-image-adjustments`、`06-formal-boards` 在 `npm pack` 双实包隔离 DSH + Chrome 下全部通过；人工模拟「验证产物混入 `formal-*` 标记」或「页面注入未捕获 `pageerror`」反例时，对应测试能确定性失败并自动落盘截图/Trace 至 `e2e/artifacts/`。
- **AC4（可重复筛选执行 · 一期）**：支持按 `@smoke` 与 `@packed` 标签筛选执行，并在 `e2e/artifacts/` 生成结构化报告摘要；一期合入前保留 PR 与本地日志作为验收证据。
- **AC5（存量脚本收编与轻索引一致 · 二期）**：`03/05/07` 三个 spec 在仅依赖 `seed-minimal` 的隔离 DSH 上稳定通过（不再因缺少模型 `1`/`9758`/`9779` 或外部 `VEGETATION_ADMIN_LOGIN_URL` 中断）；`docs/reference/product-flows.md` 索引的每个文件路径在仓库内真实存在。
- **AC6（跨项目参考可用性 · 一期/二期）**：配套设计文档中的目录骨架与 `harness` 抽象不绑定 `dsh-tunnel-view` 专属业务逻辑，可供其他 DSH/前端插件仓库直接对照搭建。

---

## Out of Scope

- 不将依赖 DSH CLI 与真实 WebGL/Chrome 的 L2 测试强制塞入无浏览器/无 DSH 的公共 `ubuntu-latest` PR CI 工作流（`.github/workflows/xieshu-delivery.yml`）。
- L2 测试库不连接用户本机正在运行的 PostgreSQL/MinIO（`5432`/`9000`/`9001`）或修改 `~/dsh-tunnel-view-data` 任何现有目录。
- 不将已有的 36 个 L1 快速单元测试重构为 Playwright 浏览器测试。
- 不删除仍承担专项任务的 L3 脚本（如 `verify-seedthree-performance*.mjs`、`diagnose-formal-bridge-*.mjs`、`verify-vegetation-leaf-tint*.mjs`）。
