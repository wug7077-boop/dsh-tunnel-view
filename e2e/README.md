# 隔离实包回归

`npm run test:e2e:packed` 与 `npm run test:e2e:smoke` 从当前检出打出主包和渲染包，经 `dsh plugin add` 装进本轮临时 DSH_HOME，再用公开接口和真实浏览器执行实包回归。数据只在本轮临时根内生成，运行结束后核对宿主退出、端口释放和临时根回收。

按业务查其他层的测试见 [产品流程索引](../docs/reference/product-flows.md)。宿主、种子和断言的复用方式见 [Test-as-Code 设计](../docs/explanation/design/test-as-code.md)与[离线架构图](../docs/explanation/design/architecture-and-design.html)。

## 运行前提

| 前提 | 取值 |
| --- | --- |
| Node | 24 及以上 |
| 项目依赖 | `npm ci`，其中 `playwright` 负责驱动浏览器 |
| DSH CLI | `dsh --version` 能输出版本 |
| tar | GNU tar，用来读 tarball 的清单和条目 |
| 浏览器 | 依次取 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定的可执行文件、Playwright 自带的 Chromium（`npx playwright install chromium`）、PATH 上的 Chrome 或 Chromium |
| WebGL2 | 预检时在该浏览器里实际创建一次 `webgl2` 上下文，软件渲染即可 |

任一项缺失都不启动宿主，退出码为 2；缺哪一项写在报告的「运行前提」里。缺项目依赖时，浏览器与 WebGL2 两项记为未检查。

## 两个入口

| 命令 | 装配 | 所选用例 |
| --- | --- | --- |
| `npm run test:e2e:smoke` | A | `@smoke` 代表性子集 |
| `npm run test:e2e:packed` | A、B、C（core-first 与 assets-first） | `@packed` 全集 |

在 `--` 后传入一个或多个 spec 文件名去掉 `.spec.mjs` 的部分即可按流程重跑。仍按所选模式打包和装配，再按文件与标签共同筛选用例。

```sh
npm run test:e2e:packed -- 03-environment-presets 05-vegetation-admin 07-scene-verification
```

在候选提交的干净检出上运行。tarball 取自工作树，有未提交改动时报告会注明结果不代表该提交。

退出码：0 全部通过；1 用例失败；2 运行前提缺项、运行被打断，或打包、装配、隔离、回收出了故障。

运行中按 Ctrl-C 后要等几秒到二十秒，宿主才会停完、临时根回收并留下报告，本轮按运行被打断记为退出码 2。经 `npm run` 启动时 npm 等回收结束后以 130 退出，本轮的退出码以报告为准。清理途中再按一次则立即强制结束，报告会注明没有做隔离核对。

## 运行过程

1. 预检上表的前提，记下浏览器版本与 WebGL2 渲染器。
2. `npm pack` 打出主包和渲染包，prepack 会先构建。
3. 对每种装配执行一次 `dsh plugin add`，把两份 tarball 装进临时 DSH_HOME 下各自的 profile，并生成最小种子。
4. 写好 `cordis.patch.yml` 后启动宿主，等页面接口返回 200；C 另等重复挂载守卫报错。
5. 执行 Playwright 用例。各浏览器上下文只连对应装配的宿主。选中会话工作台时额外装配管理宿主、单插件空态宿主和执行用例的隔离运行器；选中数据字典时额外装配仅含数据字典的宿主。
6. 停宿主、回收临时根，并比对运行前后调用者目录的摘要。宿主先收 SIGTERM，10 秒内进程组没退完就整组 SIGKILL，之后各等至多 5 秒确认进程组清空与句柄关闭。

临时根是 `/tmp/dsh-tunnel-view-e2e-*`。tarball、pnpm 存储、`DSH_HOME`、各插件的 `dataDir` 与状态文件、SQLite 数据库、日志都在其下；`TMPDIR` 也指向它，Playwright 的浏览器用户目录随之落在那里。会话工作台的管理、空态和运行宿主各有独立的 `DSH_HOME`。DSH Web 装配使用宿主临时目录登记会话工作区。宿主监听回环地址上的空闲端口，用例拦截并记录发往本轮宿主之外的请求。

运行前后对 `~/dsh-tunnel-view-data` 和 `~/.dsh/profiles` 各做一次只读摘要，逐文件记路径、大小与修改时间。期间若有别的进程写了这两个目录，报告会列出变动的条目，并按故障退出。

## 手工装配与启动

下面是运行器执行的命令，`<临时根>` 换成自己的空目录即可手工复现。

```sh
npm pack --pack-destination <临时根>/pack
(cd packages/dsh-seedthree-renderer && npm pack --pack-destination <临时根>/pack)
DSH_HOME=<临时根>/dsh-home dsh plugin --profile e2e-a add \
  --store-dir <临时根>/pnpm-store \
  <临时根>/pack/dsh-tunnel-view-<版本>.tgz <临时根>/pack/dsh-seedthree-renderer-<版本>.tgz
```

`dsh plugin add` 会把 tarball 里声明的装配补丁登记进 profile 的 `dsh.profile.bundles`。各 profile 改为使用各自的显式入口。在 `<临时根>/dsh-home/profiles/<profile>/` 下准备以下配置。

- A 的 `package.json` 中 `dsh.profile.bundles` 使用 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`，B/C 使用 `[]`。
- 将 `e2e/artifacts/<运行号>/hosts/<profile>.cordis.patch.yml` 复制为 `cordis.patch.yml`，重新生成种子，并更新补丁中的数据和快照路径。B/C 同时更新补丁中的监听端口。
- A 还需将 [脚本模型](harness/assembly-chat-model.mjs) 复制到 profile 根目录。上述装配补丁将它设为默认模型，并关闭其他模型路由。

配置完成后，用 `DSH_HOME=<临时根>/dsh-home dsh --profile <profile> --no-open` 启动。运行 A 时另传 `--host 127.0.0.1 --port <空闲端口>`，从宿主打印的启动地址进入 DSH 对话。

| 装配 | profile | 条目 | 用途 |
| --- | --- | --- | --- |
| A | `e2e-a` | DSH Web 对话与脚本模型，主插件（关闭 assets、formal 模块），独立资产、正式场景、场景验证、场景环境、植被、图像调整、插件管理、数据字典，渲染器 | 01 的路由矩阵与资源比对，02 至 10、12、14 的联动与降级用例 |
| B | `e2e-b` | `local-web` 与 `dsh-tunnel-view/legacy-bundle` | 01 的兼容入口核对 |
| C | `e2e-c-core-first`、`e2e-c-assets-first` | `local-web`，主插件（保留资产模块），独立资产，其余同 A；资产条目排在主插件之后、之前各一次 | 01 的重复挂载守卫核对 |
| 仅数据字典 | `e2e-dictionaries-standalone` | `local-web` 与 `dsh-tunnel-view/dictionaries` | 12 的独立装配与原型对照 |
| 默认视口交互 | `e2e-viewport-default` | 安装得到的默认 bundle，附 DSH Web 与脚本模型。Profile 只给主插件配置合成资产、线路和正式场景目录 | 13 的点击、运镜、真实工具回执与热停用 |

## 最小种子

种子只在内存和本轮临时数据目录内生成，不读调用者的任何目录。换成自己的数据时改这几处：

| 位置 | 内容 |
| --- | --- |
| `harness/seed-minimal.mjs` 顶部的 `tunnel`、`line`、`segments`、`leftLine`、`leftSegments`、`modelName` | 一座隧道，两条线各两个段及一个合成模型。左线两段在 8008–8010 米重叠 |
| 同文件的 `lineSnapshot()` | 写出左右线快照。段的参考点是段中点，K8+005 对应 z=300 |
| 同文件的 `minimalGlb()` | 12 个三角形的合成 GLB，经公开接口上传、发布并摆放到 K8+005，供正式视口读取 |
| 同文件的 `writeSeed()` | 复制环境预设与场景目录。沿用验证夹具的镜头，写出合成 GLB 与包含其 SHA-256 的基线，供环境预览和场景验证读取 |
| `harness/dsh-sandbox.mjs` 的 `entries()` | 各装配条目的配置，种子文件的路径在这里接入 |

线路、段和摆放的标识被 02 的线路参数断言、06 的摆放锚点和 08 的成员与路径核对引用，换线路时一并核对。旧库的固定模型不在种子里，大屏「资产问题」下列出的找不到模型属设计内的诊断。

## 用例

| 文件 | 覆盖 |
| --- | --- |
| `specs/01-packed-assembly.spec.mjs` | 主包九项必备产物齐全，三项视口源码不进包。A 的页面与接口路由矩阵，`/twin/admin` 转到线路查询。下发的验证视口、正式视口与渲染入口同包内文件逐字节一致。验证视口不含五类正式实现标记。B 的线路域 404。C 的两种次序都被守卫拒绝 |
| `specs/02-workspace-shell.spec.mjs` | 九个管理页与两块正式大屏的导航和窄屏抽屉。插件列表及详情四 Tab 对照 1440×900 和 390×844 的 Open Design 原型，核对启停与 Profile 文件一致性、详情 URL 回读、节点与大图、配置栏和诊断。配置模块及专属诊断通过同源浏览器夹具验证 |
| `specs/03-environment-presets.spec.mjs` | 新建、编辑、复制与预览修订，深浅主题覆盖，过期修订保留草稿。正式与验证容器绑定生效，引用阻止删除，解绑后可删除 |
| `specs/04-image-adjustments.spec.mjs` | UI 保存后刷新回读新值和修订。旧修订 409、未知容器 404，两次拒绝后已存配置不变。预先打开的总览与三屏就地重读新设置，页面与画布身份不变 |
| `specs/05-vegetation-admin.spec.mjs` | ESM 命名导出与全局隔离，刷新保留草稿。390×844 工作台中完成预设增删改，校验每次写入的修订和回读 |
| `specs/06-formal-boards.spec.mjs` | 空目录提示、发布摆放后的 WebGL2 首帧、切换视角和空间绑定同步。空间节点树按层级勾选，取消随上级进入的节点记入排除子空间，按目录顺序提交并在重新打开后回填；沿用原场景范围时仍可排除子空间。以真实画布的青色像素核对段成员、同模型异位摆放、换选及清除，并核对指定格聚焦回执、成员范围及其余两格的位姿和画面 |
| `specs/07-scene-verification.spec.mjs` | 合成模型首帧与聚焦轨迹，阴影、雾、体积云及太阳染色的画布与回执，多格切换竞态、转入验证、停用容器引用保护 |
| `specs/08-assembly-management.spec.mjs` | 展开双线及工程段，核对成员范围、待归属回跳和双向定位。从空间表单跨线改段，核对已打开的装配页同步更新、重连补读、定位诊断、修订冲突和稳定摆放 ID。经接口创建自定义层级装配分组，核对按数据渲染的风机的节点、切换空间对象与刷新回读、删除清理。经管理弹窗从默认页新建分组、按设备名搜索勾选并保存，核对页面分组树、删除确认取消不丢编辑、确认删除后 URL 与树回退空间对象。核对带动态分组上下文跨页回跳、修订冲突后在弹窗内载入最新修订，以及空间管理改名后已打开的分组详情同步刷新。记录桌面与窄屏的页面布局 |
| `specs/09-assembly-dialogue.spec.mjs` | 从 DSH Web 对话输入中文操作，通过本地脚本模型生成可重复的工具调用。实际调度、对象解析、正式页面执行和回执使用已安装实包。核对所有对象类型的两种动作、重叠续办、回执串线拒绝、未打开页面、多窗口、三屏选格和越界建议 |
| `specs/10-assembly-business-binding.spec.mjs` | 工程段绑定与失效恢复、逐摆放定型（字典预置类型与自定义类型各一）、同类及唯一绑定、元模型原实例号、移段和解绑后状态资料回读。摆放类实例重绑、删除业务实例、资料逐条删除、状态清除与弹窗内 409 载入重试；资料编辑与添加在载入最新修订后按内容对位，目标被远端删除时提示并禁用保存。记录 1440×1000、390×844 的段和摆放业务详情截图与布局 |
| `specs/11-dialogue-workbench.spec.mjs` | 工作台显式和单插件装配、在线停用、真实浏览器两轮试跑、预期反例、版本入组、批次失败项复跑、逐轮比较，以及两个尺寸的原型对照 |
| `specs/12-dictionaries.spec.mjs` | 仅装配数据字典时的类别与条目维护、内置保护和输入校验；与资产联动时的类型候选、停用条目与已定型摆放、经插件管理停用后的降级与恢复；1440×1000、390×844、320×844 三个尺寸的原型对照 |
| `specs/13-viewport-interaction.spec.mjs` | 默认 bundle 和浏览器模块实包比对、装饰与规则过滤、三档高亮、待归属回退、双击聚焦和真实工具打断。经插件管理验证专属双图、配置冲突和双屏就地生效、调试过滤与清空、停用与一键启用，以及 1440×900、390×844 原型对照 |
| `specs/14-terrain.spec.mjs` | 从插件管理启用地形并上传两个 GLB 版本，切回历史版本、保存绑定，核对删除守卫、启停广播与双尺寸配置面板 |
| `specs/17-physical-workbenches.spec.mjs` | 两个物理工作台在 1440×1000、390×844、320×844 对照归档原型，核对列数、溢出、标题和配色，并留存每尺寸两张截图。由空设备建点至自由配对、装配卡与大屏，再停用模拟器读取本机网关样本。 |
| `specs/16-device-runtime.spec.mjs` | 三插件配置、工作台绑定/控制与修订冲突、装配卡轮询和人工草稿、SSE 切色/旋转与卸载后画布身份；两份底稿与实包的三尺寸截图 |
| `specs/15-mileage-calibration.spec.mjs` | 里程标定页零落库试算预览、1440×900 与 390×844 Open Design 原型对照、保存与联查段布局/线路诊断、并发 409 保留草稿、显式无标定、恢复快照默认与真实宿主重启持久化 |

`@cross-page` 与 `@webgl` 只作标注，不参与选集。架构检查默认拒绝 `e2e/` 的其它导入：只许 `node:*`、`playwright`、`playwright/test`、e2e 内模块和两个包的公开导出。

### 空间业务绑定

从仓库根目录运行以下命令。08 对照两页的空间树和详情区在 1440×1000、390×844 和 320×844 下的排列与横向溢出。10 对照段与摆放的业务类型字段、状态和资料布局。截图和测量值随本轮报告保存。 [正式底稿和生成清单](../docs/explanation/design/space-assembly-binding/README.md)

```sh
TUNNEL_OPEN_DESIGN_BINDING_DIR="$PWD/docs/explanation/design/space-assembly-binding" \
  npm run test:e2e:smoke -- 08-assembly-management 10-assembly-business-binding
```

如需连 PostgreSQL 复跑插件回归，把 `TUNNEL_TEST_POSTGRES_URL` 指向隔离测试服务器。测试连接使用有建库权限的角色，创建并回收本轮临时数据库。 `npm test` 或构建后的 `node --test test/engineering-objects.test.js` 均可运行。

### 会话能力与用例复跑

```sh
npm run test:e2e:smoke -- 01-packed-assembly 02-workspace-shell 09-assembly-dialogue 11-dialogue-workbench
```

11 从 [Open Design 归档](../docs/explanation/design/dialogue-workbench-prototype/dialogue-workbench.html)读取原型，在 1440×1000 和 390×844 分别捕获目录、逐轮编辑和失败报告。布局记录包含实际浏览器尺寸、主区排列和横向溢出。390×844 在实包页面完成录入、查看证据和失败项复跑。

两次试跑对照真实 DSH 新会话、同一构建与种子、同一候选集合及相同初始镜头。整组用例暂时改变隔离宿主中单体格的空间绑定，触发真实的越界失败，并在失败项复跑前恢复绑定。报告保留逐轮浏览器证据及批次的版本关联。

整组运行走异步任务：规格等待 `POST /suite/jobs` 返回 202、运行中的进度与取消按钮，再等轮询到达任务终态后核对运行详情。失败项复跑核对版本选择器默认为原失败版本、提示随选择更新，默认流程的请求体与结果不变。取消收敛与按当前回归集版本复跑的分支由 `test/dialogue-workbench.test.js` 覆盖。

### 数据字典

```sh
npm run test:e2e:smoke -- 12-dictionaries
```

12 在仅装配数据字典的宿主上完成类别与条目的新增、编辑、启停和删除，核对内置条目不可删除、重复与非法输入被接口拒绝。页面从 [Open Design 归档](../docs/explanation/design/dictionaries-prototype/dictionaries.html)读取原型，在 1440×1000、390×844 和 320×844 分别对照类别与条目两栏、新增条目对话框和窄屏导航抽屉：两边都无横向溢出，桌面两栏左右并排、窄屏上下堆叠，对话框宽度与原型相差不超过 2 像素。两栏相对主区内容盒与原型比较，左沿相差不超过 2 像素，宽度占比相差不超过 0.5%。工作台壳层的主区内边距和原型的顶栏高度与页面不同，这两处带来的位置差异只记录不判定。

联动用例在 A 上执行。数据字典排在资产之后装配，候选弹窗分「字典预置」与「自定义类型」。用例先让一个摆放按字典条目定型，再在另一处停用该条目，核对已打开的候选即时刷新、停用的条目不能保存、已定型的摆放不变；随后经插件管理停用数据字典，核对页面与接口下线、类型目录退回资产自身类型表，启用后联动恢复。

### 正式视口交互

```bash
npm run test:e2e:packed -- 13-viewport-interaction
````

夹具包含同一点击射线前后的两次摆放、装饰元模型、跨段成员、可渲染的存量待归属摆放及低空弯曲阈值。配置经公开 API 写入并通过浏览器广播刷新。用例采样原生点击与运镜轨迹，实包 DSH 工具负责调度和回执，测试脚本模型提供固定的工具调用参数。

## 证据与失败排查

每轮运行的证据在 `e2e/artifacts/<运行号>/`，该目录不入库。

| 路径 | 内容 |
| --- | --- |
| `report.md` | 结论、候选提交、运行前提、用例表（所选、结果、证据位置）、沙箱回收与隔离核对 |
| `report.json` | 同上的机器可读版；`sandbox.steps` 另记每条命令的工作目录、退出码、耗时与完整输出，`sandbox.hosts.<场景>.reclaim` 记各宿主的回收结果 |
| `tests.json`、`tests.log` | 逐用例结果与 Playwright 输出 |
| `hosts/<profile>.cordis.patch.yml`、`hosts/<profile>.host.log` | 各宿主生效的装配补丁与完整日志 |
| `evidence/<用例文件>/<用例>/` | 该用例的 JSON 记录与截图；失败时另有 `trace.zip`、`screenshot*.png`、`error-context.md` |

用例失败时先看 `report.md` 的用例表，再按证据路径打开对应目录。`trace.zip` 用 `npx playwright show-trace <文件>` 回放；`network.json` 列出该用例的脚本异常、控制台错误、失败请求与错误响应。错误响应分三类：

- 预期拒绝：用例声明的 404、409，如 04 的旧修订与未知容器。
- 已知噪声：`/favicon.ico` 的 404，以及页面自己取消的 `net::ERR_ABORTED` 请求（重读场景时中止上一轮、关闭页面时中止未完成的加载）。
- 意外错误：其余错误响应。只有这一类会让用例失败。

打包、装配、启动或回收出故障时，命令、退出码与输出在 `report.json` 的 `sandbox.steps`，宿主日志在 `hosts/`；隔离核对的结果在 `report.md` 的「隔离核对」和 `report.json` 的 `isolation`。用例没跑完时另保留 `test-results/`。

回收结果看 `report.md` 的「回收」一行，明细在 `report.json` 的 `sandbox.hosts.<场景>.reclaim`：发出的信号、退出码或结束信号、进程组是否清空、句柄是否关闭、端口是否释放。宿主不响应 SIGTERM 时被 SIGKILL 结束，`forced` 为 `true`，这不算回收故障；宿主自己先退出、进程组里还留着子进程时也记 `forced`。临时根是否回收在 `sandbox.reclaimed.rootRemoved`。

## 反例自检

标记核对、页面异常监视、菜单导航判定、视角检查和子命令启动失败的处置只有在出问题时才看得出来，可在一次性副本里各核对一次，不要在候选检出上做：

1. 正式模块标记：在 `web/verification-viewport.js` 末尾追加 `export const marker = 'terrainBend'` 后运行。01 的「验证视口不含正式实现标记」失败，退出码 1。
2. 未捕获异常：在 `web/workspace-menu.js` 末尾追加 `setTimeout(() => { throw new Error('e2e 注入的异常') }, 0)` 后运行。打开管理页的用例报「脚本异常」，退出码 1。
3. 子命令无法启动：用绝对路径启动 npm，并让 PATH 上没有 npm（只留 Node、dsh 和 tar）后运行。打包命令以退出码 -1 记进 `report.json` 的 `sandbox.steps`，故障里列出它，退出码 2，临时根照常回收。
4. 视角切换后画面没变：正式大屏的画面由 `web/scene-image-adjustments.js` 渲染。在 `createSceneImageAdjustments` 里加一个局部变量 `frozenCamera`，`render` 里对总览画布（`renderer.domElement.closest('.formal-part')?.dataset.container === 'scene-s0'`）先执行 `frozenCamera ??= camera.clone()`，再把 `renderer.render(scene, camera)` 改成用 `frozenCamera ?? camera`。06 的「切换视角在原画布出现可观察的画面变化」失败，画布范围内的变化不到 100 个像素，退出码 1。
5. 只改菜单样式：在 `web/workspace-menu.js` 末尾追加 `document.head.append(Object.assign(document.createElement('style'), { textContent: '#admin-menu a { color: rgb(160, 30, 20) }' }))` 后运行。02 仍全部通过，截图只留作诊断：加载这个脚本的五页 `nav-*.png` 与平时不同，植被配置页不加载它，截图不变。
6. 改了目的地址：在 `src/workspace-shell.ts` 里把菜单链接的 `href="${entry.path}"` 改成 `href="${entry.title === '模型管理' ? '/twin/elsewhere' : entry.path}"` 后运行。02 的菜单用例逐页报目的地址不符，退出码 1。
7. 宿主不响应 SIGTERM：把 PATH 上的 `dsh` 换成包装脚本，遇到宿主启动形态 `dsh --profile <名> …` 时先忽略 SIGTERM 再转给真的 `dsh`，其余调用原样转交（`dsh plugin --profile … add` 是安装命令，不能拦）。本轮照常通过，「回收」一行记宿主被 SIGKILL 结束，回收比平时多等 10 秒的宽限期。

## 已知差异

- 植被配置页沿用自带模板与脚本：「页面导航」开关不带 `aria-expanded`，按 Escape 不收起抽屉。02 因此在各页都用再点开关来核对收起。
- 元模型页加载既有的 `management.css`，菜单分组标题字重是 500，其余五页是 700，菜单截图因此与别的页不同。截图只留作诊断，02 按导航契约判定。
- 场景大屏 `/twin/scene-stage` 是验证大屏，不在 02 的页面清单里。
