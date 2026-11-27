# 隔离实包回归

`npm run test:e2e:packed` 与 `npm run test:e2e:smoke` 从当前检出打出主包和渲染包，经 `dsh plugin add` 装进本轮临时 DSH_HOME，再用公开接口和真实浏览器执行四组核心回归。用例不导入两包的源码，数据只在本轮临时根内生成；运行结束后宿主退出、端口释放、临时根回收。

设计与范围见 [两期建设规格](https://github.com/wug7077-boop/dsh-tunnel-view/blob/82192f42d203a218f80e877b8eef1dc11e02fa7b/.scratch/layered-e2e-test-suite/spec.md)、[详细设计](https://github.com/wug7077-boop/dsh-tunnel-view/blob/82192f42d203a218f80e877b8eef1dc11e02fa7b/.scratch/layered-e2e-test-suite/design.md) 和 [架构图](https://github.com/wug7077-boop/dsh-tunnel-view/blob/82192f42d203a218f80e877b8eef1dc11e02fa7b/.scratch/layered-e2e-test-suite/architecture-and-design.html)（单文件离线 HTML，保存到本地即可打开）。

## 运行前提

| 前提 | 取值 |
| --- | --- |
| Node | 24 及以上 |
| 项目依赖 | `npm ci`，其中 `playwright` 负责驱动浏览器 |
| DSH CLI | `dsh --version` 能输出版本 |
| tar | GNU tar，用来读 tarball 的清单和条目 |
| 浏览器 | 依次取 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定的可执行文件、Playwright 自带的 Chromium（`npx playwright install chromium`）、PATH 上的 Chrome 或 Chromium |
| WebGL2 | 预检时在该浏览器里实际创建一次 `webgl2` 上下文，软件渲染即可 |

任一项缺失都不启动宿主，退出码为 2；缺哪一项写在报告的「运行前提」里。

## 两个入口

| 命令 | 装配 | 所选用例 | 整轮用时 |
| --- | --- | --- | --- |
| `npm run test:e2e:smoke` | A | `@smoke` 16 个正向用例 | 约 1.5 到 2.5 分钟 |
| `npm run test:e2e:packed` | A、B、C（core-first 与 assets-first） | `@packed` 全部 24 个用例 | 约 2 到 4 分钟 |

在候选提交的干净检出上运行。tarball 取自工作树，有未提交改动时报告会注明结果不代表该提交。

退出码：0 全部通过；1 用例失败；2 运行前提缺项、运行被打断，或装配、隔离、回收出了故障。

运行中按 Ctrl-C 后要等几秒到二十秒，宿主才会停完、临时根回收并留下报告，本轮按运行被打断记为退出码 2。经 `npm run` 启动时 npm 等回收结束后以 130 退出，本轮的退出码以报告为准。清理途中再按一次则立即强制结束，报告会注明没有做隔离核对。

## 运行过程

1. 预检上表的前提，记下浏览器版本与 WebGL2 渲染器。
2. `npm pack` 打出主包和渲染包，prepack 会先构建。
3. 对每种装配执行一次 `dsh plugin add`，把两份 tarball 装进临时 DSH_HOME 下各自的 profile，并生成最小种子。
4. 写好 `cordis.patch.yml` 后启动宿主，等页面接口返回 200；C 另等重复挂载守卫报错。
5. 执行 Playwright 用例。浏览器用例只连装配 A 的宿主。
6. 停宿主、回收临时根，并比对运行前后调用者目录的摘要。

临时根是 `/tmp/dsh-tunnel-view-e2e-*`。tarball、pnpm 存储、`DSH_HOME`、各插件的 `dataDir` 与状态文件、SQLite 数据库、日志都在其下；`TMPDIR` 也指向它，Playwright 的浏览器用户目录随之落在那里。宿主监听回环地址上的空闲端口，用例拦截并记录发往本轮宿主之外的请求。

运行前后对 `~/dsh-tunnel-view-data` 和 `~/.dsh/profiles` 各做一次只读摘要，逐文件记路径、大小与修改时间。期间若有别的进程写了这两个目录，报告会列出变动的条目，并按故障退出。

## 手工装配与启动

下面是运行器执行的命令，`<临时根>` 换成自己的空目录即可手工复现。

```sh
npm pack --pack-destination <临时根>/pack
(cd packages/dsh-seedthree-renderer && npm pack --pack-destination <临时根>/pack)
DSH_HOME=<临时根>/dsh-home dsh plugin --profile e2e-a add \
  --store-dir <临时根>/pnpm-store \
  <临时根>/pack/dsh-tunnel-view-<版本>.tgz <临时根>/pack/dsh-seedthree-renderer-<版本>.tgz
DSH_HOME=<临时根>/dsh-home dsh --profile e2e-a --no-open
```

`dsh plugin add` 会把 tarball 里声明的装配补丁登记进 profile 的 `dsh.profile.bundles`。四种装配都改为只用自己的条目，启动前要改 `<临时根>/dsh-home/profiles/e2e-a/` 下两处：

- `package.json`：把 `dsh.profile.bundles` 置为 `[]`。
- `cordis.patch.yml`：写入下表的装配条目。每轮运行的 `e2e/artifacts/<运行号>/hosts/<profile>.cordis.patch.yml` 就是当时生效的那份，可直接取用。

| 装配 | profile | 条目 | 用途 |
| --- | --- | --- | --- |
| A | `e2e-a` | `local-web`，主插件（关闭 assets、formal 模块），独立资产、正式场景、场景验证、场景环境、植被、图像调整，渲染器，共 9 条 | 01 的路由矩阵与资源比对；02、04、06 的全部用例 |
| B | `e2e-b` | `local-web` 与 `dsh-tunnel-view/legacy-bundle` | 01 的兼容入口核对 |
| C | `e2e-c-core-first`、`e2e-c-assets-first` | `local-web`，主插件（保留资产模块），独立资产，其余同 A；资产条目排在主插件之后、之前各一次 | 01 的重复挂载守卫核对 |

## 最小种子

种子只在内存和本轮临时数据目录内生成，不读调用者的任何目录。换成自己的数据时改这几处：

| 位置 | 内容 |
| --- | --- |
| `harness/seed-minimal.mjs` 顶部的 `tunnel`、`line`、`segments`、`modelName` | 一座隧道、一条线路的两个段（`YK8_000-010`、`YK8_010-020`）和合成模型的名称 |
| 同文件的 `lineSnapshot()` | 写出的线路快照 `lines/line-6035.json`。段的参考点是段中点，K8+005 对应 z=300 |
| 同文件的 `minimalGlb()` | 12 个三角形的合成 GLB，经公开接口上传、发布并摆放到 K8+005 |
| 同文件的 `writeSeed()` | 从仓库 `fixtures/` 复制环境预设、验证基线和场景目录三份夹具，之后的写入只落在副本上 |
| `harness/dsh-sandbox.mjs` 的 `entries()` | 各装配条目的配置，种子文件的路径在这里接入 |

线路、段和摆放的标识被 02 的线路参数断言与 06 的摆放锚点引用，换线路时一并核对。旧库的固定模型不在种子里，大屏「资产问题」下列出的找不到模型属设计内的诊断。

## 用例

| 文件 | 覆盖 |
| --- | --- |
| `specs/01-packed-assembly.spec.mjs` | 主包九项必备产物齐全，三项视口源码不进包。A 的页面与接口路由矩阵，`/twin/admin` 转到线路查询。下发的验证视口、正式视口与渲染入口同包内文件逐字节一致。验证视口不含五类正式实现标记。B 的线路域 404。C 的两种次序都被守卫拒绝 |
| `specs/02-workspace-shell.spec.mjs` | 六管理页与两块正式大屏的菜单分组、顺序、可访问名称、目的地址、当前项和线路参数。390×844 下抽屉开合、链接可达、无横向溢出。去掉当前项后各管理页的菜单截图一致 |
| `specs/04-image-adjustments.spec.mjs` | UI 保存后刷新回读新值和修订。旧修订 409、未知容器 404，两次拒绝后已存配置不变。预先打开的总览与三屏就地重读新设置，页面与画布身份不变 |
| `specs/06-formal-boards.spec.mjs` | 空目录显示无可绘模型。发布并绑定最小模型后 s0、s1 以 WebGL2 就绪且三角形数大于零。切换视角在原画布产生画面变化。场景容器页更新空间绑定后，已打开的三屏 s2 就绪 |

`@cross-page` 与 `@webgl` 只作标注，不参与选集。架构检查默认拒绝 `e2e/` 的其它导入：只许 `node:*`、`playwright`、`playwright/test`、e2e 内模块和两个包的公开导出。

## 证据与失败排查

每轮运行的证据在 `e2e/artifacts/<运行号>/`，该目录不入库。

| 路径 | 内容 |
| --- | --- |
| `report.md` | 结论、候选提交、运行前提、用例表（所选、结果、证据位置）、沙箱回收与隔离核对 |
| `report.json` | 同上的机器可读版；`sandbox.steps` 另记每条命令的工作目录、退出码、耗时与完整输出 |
| `tests.json`、`tests.log` | 逐用例结果与 Playwright 输出 |
| `hosts/<profile>.cordis.patch.yml`、`hosts/<profile>.host.log` | 各宿主生效的装配补丁与完整日志 |
| `evidence/<用例文件>/<用例>/` | 该用例的 JSON 记录与截图；失败时另有 `trace.zip`、`screenshot*.png`、`error-context.md` |

用例失败时先看 `report.md` 的用例表，再按证据路径打开对应目录。`trace.zip` 用 `npx playwright show-trace <文件>` 回放；`network.json` 列出该用例的脚本异常、控制台错误、失败请求与错误响应。错误响应分三类：

- 预期拒绝：用例声明的 404、409，如 04 的旧修订与未知容器。
- 已知噪声：`/favicon.ico` 的 404，以及页面自己取消的 `net::ERR_ABORTED` 请求（重读场景时中止上一轮、关闭页面时中止未完成的加载）。
- 意外错误：其余错误响应。只有这一类会让用例失败。

装配、启动、隔离或回收出故障时，命令输出与日志在 `report.json` 的 `sandbox.steps` 和 `hosts/`。用例没跑完时另保留 `test-results/`。

## 反例自检

标记核对和页面异常监视只有在出问题时才看得出来，可在一次性副本里各核对一次，不要在候选检出上做：

1. 正式模块标记：在 `web/verification-viewport.js` 末尾追加 `export const marker = 'terrainBend'` 后运行。01 的「验证视口不含正式实现标记」失败，退出码 1。
2. 未捕获异常：在 `web/workspace-menu.js` 末尾追加 `setTimeout(() => { throw new Error('e2e 注入的异常') }, 0)` 后运行。打开管理页的用例报「脚本异常」，退出码 1。

## 已知差异

- 植被配置页沿用自带模板与脚本：「页面导航」开关不带 `aria-expanded`，按 Escape 不收起抽屉。02 因此在各页都用再点开关来核对收起。
- 元模型页加载既有的 `management.css`，菜单分组标题字重是 500，其余五页是 700。02 的截图比对只允许差异落在分组标题所在的行。
- 场景大屏 `/twin/scene-stage` 是验证大屏，不在 02 的页面清单里。
