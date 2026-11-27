# 分层自动化测试用例库（Test-as-Code）详细设计与跨项目参考指南

> **本文回答什么问题**：为 [spec.md](./spec.md) 提供具体到目录骨架、沙箱底座接口契约、存量脚本治理规则、文档追溯机制的实施设计，并抽象出一套可直接提供给其他工程项目参考的四层 Test-as-Code 落地模板。

---

## 一、跨项目通用的四层职责架构与分诊决策

业界成熟插件平台与全栈应用（如大型 Web 工作台、微内核宿主系统）采用「**宽底盘、窄顶尖**」的四层金字塔替代传统人工测试表格与巨型 E2E 脚本集：

### 1.1 各层边界定义

| 层级 | 核心目标 | 隔离级别与替身策略 | 允许数量比例（经验） |
| --- | --- | --- | --- |
| **L0 静态门禁** | 在代码运行前拦截架构越界、类型断链、死代码与双真源漂移 | 静态 AST / 模块依赖图 / 文件哈希 | 无上限（每次改动毫秒～秒级执行） |
| **L1 单元与进程内契约** | 验证纯算法、并发锁顺序、错误处理信封、插件内存装配、路由状态码与渲染内核生命周期钩子 | 内存对象、临时目录 `mkdtemp`、HTTP inject / 内存 mock | **主力（~70%）**，毫秒级完成 |
| **L2 隔离实包 E2E 用例库** | 验证**单测测不到的真实集成边界**：打包后真实产物路径、宿主 CLI 装配与互斥守卫、浏览器多页 DOM/CSS 一致性、WebGL2 首帧、跨标签页通道联动 | `mkdtemp` 全新宿主 Home + `npm pack` 真产物 + **极简自包含测试种子（Minimal Seed）** + 真实浏览器 | **聚焦核心（~20%）**，1–2 分钟闭环 |
| **L3 专项性能与真库验收** | 满载模型 GPU 压测、高保真像素画质回归、真实外部 DB/对象存储迁移演练 | 真实硬件 GPU、完整测试资产库或独立 DB 快照副本 | **极少且专项（~10%）**，按需执行 |

### 1.2 新测试放哪一层？决策规则（通用）

团队每次准备新增一条测试用例时，按顺序自上而下匹配第一条命中即落盘：

1. 属于「模块不能导入另一个模块」「必须有类型声明」「未引用文件必须报错」「两个包复制的文件必须逐字节一致」 → **L0 静态门禁**。
2. 属于「给定输入必得某输出」「异常输入返回 `400/404/409`」「并发写入不能丢失更新」「禁用某个插件时不注册某路由」「某 React/JS 状态机触发某回调」 → **L1 单元测试**。
3. 需要**真实打包产物（`dist/`、`.tgz`）**、**真实宿主 CLI 装配次序**、**真实浏览器样式/像素/DOM 布局**、**真实 WebGL 上下文**或**跨标签页浏览器通信（`BroadcastChannel` / `localStorage` / 重定向）**，且可用轻量种子完成 → **L2 隔离实包 E2E**。
4. 需要 **GB 级资产、数千摆放、真实 GPU 驱动压力或真实数据库存量数据迁移** → **L3 专项验证**。

> **防雪糕筒反模式铁律**：绝不为了“凑 E2E 覆盖率”把本该在 L1 用 5 ms 跑完的字段边界组合搬进 Playwright；E2E 一旦超过 5 分钟或频繁受外部环境抖动影响，团队很快就会跳过运行，导致用例库形同虚设。

---

## 二、`dsh-tunnel-view` `e2e/` 仓库工程设计与模块契约

### 2.1 Runner 与隔离原则

- 选用仓内已锁版本的 `playwright`（`1.64.1`，支持 `@playwright/test` Runner 或基于共享 Runner harness 封装的原生并发/报告能力；**一期建议直接使用 Playwright Test Runner 或零新增依赖的轻量 Runner 封装，确保 CI 与本地安装依赖兼容**）。
- **循环地址强制守卫**：所有测试基底地址必须校验 `hostname` 属于 `127.0.0.1`、`localhost` 或 `[::1]`，严禁脚本误打外部地址。
- **静音启动策略**：浏览器统一附加 `--mute-audio`（继承本次 `/tmp/dsh-e2e-00bd7b5/bin/google-chrome-muted` 经验）与可选 SwiftShader / 硬件 WebGL 参数，避免音频测试外放噪音。

### 2.2 `e2e/harness/` 核心模块接口契约

#### A. `e2e/harness/dsh-sandbox.mjs`（实包沙箱生命周期管理器）

替代临时脚本中的 `start-dsh.sh`、`stop-dsh.sh`、`c-variant.mjs`、`c-repeat.sh`：

```ts
export interface SandboxOptions {
  /** 从 git archive(HEAD) 或工作树构建并 npm pack，默认使用当前工作树打包到隔离临时目录 */
  packFrom?: 'working-tree' | 'git-head'
  /** 启动的插件装配条目（如 Scenario A 9条目、Scenario B legacy-bundle、Scenario C 互斥反例） */
  patchEntries: Array<{ id: string; name: string; config?: Record<string, unknown> }>
  /** 可选数据种子初始化回调，只在隔离 mkdtemp dataDir 内写入，绝不触碰 ~/dsh-tunnel-view-data */
  seedData?: (dataDir: string) => Promise<void>
  /** 启动等待策略：'ready-http' 等监听端口就绪；'guard-fail' 校验守卫单行报错且冲突子包未激活 */
  expectMode?: 'ready-http' | 'guard-fail'
}

export interface RunningSandbox {
  baseUrl: string            // 动态分配的空闲回环端口，例如 http://127.0.0.1:43127
  profileDir: string         // DSH_HOME/profiles/<profile>
  dataDir: string            // 完全隔离的临时数据根目录
  tarballs: Record<string, { path: string; bytes: number; sha256: string }>
  logs(): Promise<string>
  dispose(): Promise<void>   // 按 -PGID SIGTERM -> 超时 SIGKILL 安全回收，并 rm -rf 临时根目录
}
```

**关键工程保障**：
1. **动态空闲端口**：通过 `net.createServer().listen(0, '127.0.0.1')` 获取系统分配端口，彻底消除 `14178/14179/14180` 端口抢占冲突，支持多个测试工作树并行跑验收。
2. **PGID 安全回收**：沿用本次验证过的 `setsid` + `kill -TERM -- -<pgid>` + 参数串核对（只允许杀匹配本临时 `DSH_HOME` / `--profile` 的进程），并在 `SIGINT`/`SIGTERM`/测试 `finally` 中注册兜底清理。
3. **打包产物与运行产物闭环比对**：`tarballs` 暴露每份 `.tgz` 与解包产物字节数及 SHA-256，方便断言服务端静态路由下发的 JS 与安装包文件**逐字节一致**。

#### B. `e2e/harness/seed-minimal.mjs`（自包含极简测试种子）

解决 `verify-container-spaces.mjs` 与 `verify-environment-editor.mjs` 因“没有预置真实模型”而在干净环境失败的结构性难题：

1. **极简合成 GLB 生成器**：在内存中按 GLTF 2.0 二进制格式构造约 2 KB 的合法三角形/立方体 `.glb`（包含有效 `POSITION`/`NORMAL` 缓冲），或直接复用仓内已有极简测试夹具经公开资产管理接口导入，确保隔离实例即刻拥有 `geometries.length > 0` 的真实可挂载模型（如 `scene-s0`/`s1`/`s2`/`s3` 均可在不依赖田东 3,675 个摆放的情况下进入 `ready` WebGL2 态）。
2. **极简线路与空间节点夹具**：提供最小自包含 `lineSnapshotFiles` 与 `spaceSeed` 构造器，解除对开发者本机历史 JSON 文件的硬编码引用。

#### C. `e2e/harness/assertions.mjs`（公共 E2E 断言工具）

统一替换各 `verify-*.mjs` 与本次临时脚本里散落的重复检查代码：

- `attachPageMonitors(page, baseOrigin)`：收集 `pageErrors`、`consoleErrors`（统一结构化过滤可选的 `/favicon.ico` 已知项并显式记入报告）、`failedRequests`、`badResponses`（4xx/5xx）与 `externalRequests`（防意外外网访问）。
- `assertServedAssetMatchesFile(responseMeta, installedFilePath)`：逐字节比对 HTTP 下发 JS 与 `profile/node_modules/...` 文件的 SHA-256；支持标记黑名单扫描（例如断言 `verification-viewport.js` 不含 `formal-*`、`seedthree`、`UnrealBloom` 等正式标记）。
- `diffPngRegion(pngBufferA, pngBufferB, ignoreYBands?)`：提供与本次 `e2e-cross-pages.mjs` 同源的 PNG 逐像素比较能力（例如排除 `management.css` 既有的分组标题行差异或确认相机切换前后画面确实产生渲染像素变化）。

---

## 三、L2 Specs 标签体系与分期范围

### 3.1 标签划分

- `@packed`：必装真实 `.tgz` 包并走 `dsh plugin add` 启动，验证包内资产清单与装配互斥逻辑。
- `@smoke`：5 分钟内的快速主链路冒烟（装配 + 壳层菜单 + 图像调整联动 + 轻量正式大屏首帧）。
- `@cross-page`：跨多个管理页面/大屏页面的联合流与 `BroadcastChannel` 实时同步。
- `@webgl`：需要启用 Chrome WebGL2 / SwiftShader 渲染画布。

### 3.2 一期与二期 Spec 明细

| 阶段 | Spec 文件 | 标签 | 核心断言（精选，不与 L1 重复） | 对应替代的旧入口 |
| --- | --- | --- | --- | --- |
| **一期** | `01-packed-assembly.spec.mjs` | `@packed @smoke` | 双 `.tgz` 清单（9 个必备 `dist/`、根包 `web/` 禁含 3 个视口源文件）；场景 A 15 页 200；场景 B `legacy-bundle` 线路域全部 404；场景 C 双序（`core-first`/`assets-first`）确定性单行报错拦停冲突子包；验证入口 SHA-256 与 0 正式标记泄漏 | 本次临时脚本 `c-variant` / `c-repeat` / `07-a-viewport-asset-check` |
| **一期** | `02-workspace-shell.spec.mjs` | `@cross-page @smoke` | 6 管理页 + 正式大屏在去掉 `aria-current` 与 `lineTagId` 后 `#admin-menu` DOM 逐字节一致；五页侧栏截图逐字节一致（`meta-models` 记录既有的字重 500 差异范围）；`390×844` 窄屏抽屉可展开且无横向滚动 | `e2e-cross-pages.mjs`（AC4 段）、减弱对 `verify-open-design.mjs` 外部原型的硬依赖 |
| **一期** | `04-image-adjustments.spec.mjs` | `@cross-page @smoke @webgl` | `/twin/image-adjustments` UI 保存 SMAA/Bloom → 刷新回读 → `409`/`404` 边界；已打开的 `/twin/scene-overview` 与 `/twin/scene-triple` 经 `BroadcastChannel` 就地重读且不重载页面、不重建 Canvas → 还原状态 | 原 `0` 覆盖的盲区（来自 `e2e-cross-pages` AC6 + `e2e-formal-boards` 联动） |
| **一期** | `06-formal-boards.spec.mjs` | `@webgl @smoke` | 空目录态展示业务提示「没有可绘制的模型。请检查场景资产。」；用 `seed-minimal` 注入测试模型后，`scene-s0`/`s1` WebGL2 `ready` 且绘制三角形 > 0、视角切换就地生效（前后画布像素差异 > 0）；空间绑定保存后已打开三屏 `scene-s2` 就地转为 `ready` | `e2e-formal-boards.mjs` + 补足 `verify-container-spaces.mjs` 在无真资产环境的空白 |
| **二期** | `03-environment-presets.spec.mjs` | `@cross-page @webgl` | 预设新建/编辑/冲突 409 保留草稿 + 复制 + 绑定 `formal`/`stage` 容器 → 409 引用删除保护 → 解绑 → 删除 + 「在场景中预览」跳转验证（使用 `seed-minimal` 提供默认可绑定容器模型） | `e2e-cross-pages`（AC5）+ 收编 `verify-environment-editor.mjs` |
| **二期** | `05-vegetation-admin.spec.mjs` | `@cross-page` | `window.vegEditor === undefined` + ESM 命名导出 `vegEditor` 10 方法齐备 + 草稿刷新保留 + 新建/编辑/删除与修订递增 + 窄屏适配 | `e2e-cross-pages`（AC7）与 `verify-vegetation-admin*` 合并去重 |
| **二期** | `07-scene-verification.spec.mjs` | `@webgl` | 衔接现有 `verify-scene.mjs` 与 `verify-scene-stage.mjs` 的体积云、阴影、雾效、太阳染色及多格切换竞争与删除守卫 | 统一封装 `verify:scene` 与 `verify:scene-stage` 入口 |

---

## 四、轻索引追溯与 `npm test` 隔离兼容

### 4.1 `docs/reference/product-flows.md`（二期建立）

不维护脱节的传统 Excel/Markdown 用例详表，只保留一张极简流程矩阵，**只记录结构化映射，不复制测试步骤**：

```markdown
| Flow ID | 核心业务流程 | L1 契约/单测 | L2 隔离 E2E | L3 真库/GPU 专项 |
| --- | --- | --- | --- | --- |
| FLOW-SHELL-01 | 多插件管理页与大屏工作台统一菜单渲染 | `test/workspace-shell.test.js` | `e2e/specs/02-workspace-shell.spec.mjs` | — |
| FLOW-IMG-01 | 正式容器图像调整保存与大屏实时生效 | `test/image-adjustments.test.js` | `e2e/specs/04-image-adjustments.spec.mjs` | — |
| FLOW-FORMAL-01 | 正式场景装配、视角切换、空间绑定同步 | `test/viewport-core.test.js` | `e2e/specs/06-formal-boards.spec.mjs` | `scripts/verify-formal-scene.mjs` |
```

### 4.2 防止影响已有 L0/L1 门禁

在实施一期 PR 时同步核对：
1. `scripts/check-architecture.mjs`：`e2e/**` 只允许导入 `node:*`、`playwright`、`e2e/harness/**` 与包公开导出（若需读取包版本/清单），**禁止穿透导入 `src/**` 或 `packages/dsh-seedthree-renderer/src/**`**，守住黑盒原则。
2. `scripts/check-dead-modules.mjs`：`e2e/**` 明确归属端到端测试域，不纳入运行时入口死代码误报，但需允许对 `e2e/harness/**` 自身孤儿文件的检测（或随 `test/**` 规则处理）。
3. `package.json`：`npm test` 保持纯 Node 零外部环境通过；新增 `"test:e2e:packed"` 与 `"test:e2e:smoke"` 显式入口。

---

## 五、存量 `scripts/`（55+ 文件）分类治理策略

不搞一刀切全删，按「各司其职」三类渐进治理：

1. **长期保留（L0 构建与门禁工具）**：`build-*.mjs`、`check-*.mjs`、`export-*.mjs`、`migrate-legacy-storage.mjs`、`verify-open-design.mjs`（原型像素比对专职）。
2. **明确降格/归类为 L3 专项**：所有重资产/硬件专项继续留作独立工具并集中写入说明索引——`verify-seedthree-performance*.mjs`、`diagnose-formal-bridge-*.mjs`、`diagnose-vegetation-bridge.mjs`、`verify-vegetation-leaf-tint*.mjs`、`verify-formal-scene.mjs`（真实 3,675 摆放视口验证）。
3. **二期收编后退场**：`verify-container-spaces.mjs`、`verify-environment-editor.mjs`、`verify-vegetation-admin-http.mjs`、`verify-vegetation-admin-menu.mjs`、`verify-seedthree-packages*.mjs` 中与 `e2e/specs/` 重合的用例，经验证全覆盖并保持等价回归能力后退场，让 `scripts/` 重新瘦身聚焦工具与 L3 专项。

---

## 六、跨项目参考：如何把本设计直接搬进其他项目？

对于任意「插件化宿主 / 前后端分离 Web 应用 / 带有打包产物与浏览器视图」的新项目，只需按 **4 步** 套用本设计即可：

1. **先画四层账本，禁止越层堆测试**：确认项目的 L0（Lint/Type/架构依赖图）、L1（Fast Unit / 内存 Contract）、L2（隔离打包 + 真实浏览器）、L3（真库/压测），规定 L2 只测“必须跨进程或跨浏览器才暴露的契约”。
2. **先写一个不到 200 行的 `Sandbox Harness`**：核心只做 4 件事——`build/pack 真产物 → mkdtemp 建隔离 Home & 空闲端口 → 注入 2 KB 级极简种子 → 进程组安全回收`。只要跑完不污染开发者环境，团队就敢天天跑。
3. **先补“痛点最深的那 3～4 个 Spec”，不要一次性迁移老脚本**：优先覆盖打包清单防漏、多插件动态装配互斥、主页面零控制台报错与跨页面实时联动。
4. **维护一张 `Flow ID -> L1 / L2 / L3` 的一页纸索引表**：任何 PR 改动影响某个核心 Flow 时，评审人一眼即可核对是否同步运行了对应的 L1 与 L2 用例。
