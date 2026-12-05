# SeedThree 正式入口性能复跑

脚本在已部署的两个本机 DSH profile 上驱动正式页面。旧仓依据为 `febf821b4` 的 `.scratch/forest-model-performance/evidence/retest-20261016-quiet-01/benchmark.mjs`、`implementation/measure.js` 和 `find-runtime.js`。运行前协调 GPU 时段。两个 profile 在专用 DSH_HOME 中各用独立可写目录、PostgreSQL 副本、对象存储副本和端口。旧仓 profile 需同时重定向 Prisma、MinIO、WS、诊断日志和前端 webRoot，关闭运维配置跟随。每组 Chromium 使用临时浏览器上下文。

模型 1 与 9757 的最终配置、复跑命令及同机测量见[45° 等量复测与热导航](#45-等量复测与热导航)。

## 开始采样

```sh
export PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome
# 在私有 shell 环境提供 SEEDPERF_OLD_AUTH_URL，值为隔离 DSH 首次启动的登录 URL。
node scripts/verify/verify-seedthree-performance.mjs /tmp/seedperf-profile.json /tmp/seedperf-evidence
node --test test/seedthree-performance.test.js
```

输出首行为运行目录，内含 report.json 和按组编号的固定镜头截图。页面异常、超时、HTTP 错误、启用森林缺少见证、三屏失败等会产生非零退出码。每组单独落盘，报告里的 null 表示缺测。基线原始报告与可替换入口的配置路径见本次 Orca 分派回执。

配置形状如下。将占位符替换为实际 SHA-256（64 个十六进制字符），profile 名称和 URL 换成本次部署的值。新仓接候选时将 new 指向组合了资产、环境、正式视口和候选植被的独立实例。

```json
{
  "timeoutMs": 90000,
  "freshProcessPerGroup": true,
  "gpuBusyFile": "/sys/class/drm/card1/device/gpu_busy_percent",
  "old": {
    "profile": "ac4-old",
    "legacy": true,
    "commit": "febf821b4",
    "artifactSha256": "<旧仓构建产物摘要>",
    "inputSha256": "<本次生效输入摘要>",
    "expectedMeshes": [],
    "overview": "http://127.0.0.1:43471/?debug=1&twin-open=1",
    "triple": "http://127.0.0.1:43471/?debug=1&twin-open=1&layout=layout-work",
    "authEnv": "SEEDPERF_OLD_AUTH_URL"
  },
  "new": {
    "profile": "ac4-new",
    "commit": "3ecc578",
    "artifactSha256": "<新仓构建产物摘要>",
    "inputSha256": "<本次生效输入摘要>",
    "expectedMeshes": [],
    "overview": "http://127.0.0.1:43472/twin/scene-overview",
    "triple": "http://127.0.0.1:43472/twin/scene-triple"
  }
}
```

四项条件应在启动前固定。

1. **模型与密度**。两侧读回模型 1、版本 9779 的真实 GLB，长度 52,896,840，SHA-256 为 `9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67`。保留两套绑定的 seed 8812、物种、间距和各层配置。原始输入摘要 `469933526a3a85e788571930366ed8b34281bf67be3bc33505c46fffdc8b067b`，两套预设均停用。默认控制组的 expectedMeshes 为空。
2. **可见对照**。在各自副本中仅启用 `9d028d8d-d0d1-4ca7-9145-90c358e397d5` 和 `f88c3723-45f4-4362-9d74-28256779dbf4`。按 AC1 导出验证有效输入为 `24171ba661d01899a780acb21125a40a1b69cbace8d27ada00c6fb01bb456bbc`。逐侧给出五个期望的实际 mesh 身份（旧侧 THREE 网格名称，新侧可用 meshNodeId）。核对节点 50、57、59、64 的 primitive 0 及节点 71 的 primitive 1。额外核对 71 的 primitive 0 未挂载。正式旧、新两侧全体摆放、环境预设、光照、遮挡、森林密度和分屏内容也应对账。
3. **镜头与尺寸**。两侧默认镜头均应为恩上大桥，位置 [-240,283,620]、目标 [94,82,300]。新仓原始总览默认选择“总览”；基线在临时部署包的 fixtures/formal-scene/catalog.json 中只保留“恩上大桥”取景，记录这个单独的目录摘要。浏览器与总览绘图缓冲区均为 1424×805、DPR 1。探针在新仓测量页面固定视口宿主尺寸。三屏保持正式布局。
4. **部署见证**。测量用 profile 的 proofs 可提供一组 `{"kind":"client","path":"/...","sha256":"..."}`。client、terrain、vegetation 分别验证实际发布脚本、GLB、植被输入响应。脚本用独立上下文从同一源在整场前后各读取一次。带签名的对象地址宜经隔离 profile 的同源只读路由提供，配置会原样随报告落盘，登录凭据仅经 authEnv 传入。旧 DSH 可校对模块合并包，合并会去掉构建文件末尾的 sourceMappingURL。旧侧 terrain 可指向下载 URL 接口并设置 resolveDownloadUrl: true，脚本将解析同源签名 URL 并散列实际字节。两端输入摘要按相同的规范化快照计算，同时保存各自接口原始响应摘要。sceneFingerprint 填经核对的相同摆放与环境规范化快照摘要，缺失时保留逐组数据。

## 里程碑和帧耗时

每个字母是一组，使用旧、新、新、旧、旧、新的顺序。冷启动为新隔离浏览器上下文的首次导航；热启动为同一上下文再次导航，遵从实际 HTTP 缓存响应头。服务进程、操作系统文件缓存、GPU 驱动缓存沿用当前机器状态。freshProcessPerGroup 可为每组额外启动独立 Chromium 进程。基线使用同一浏览器进程的多个隔离上下文。

从各文档的 performance.timeOrigin 起算，约每 200 毫秒读取实际地形、挂载数及 renderer 状态。subjectDrawnMs 是首次观测，subjectInteractiveMs 还要求真实拖动后相机位置变化。近树、远环指标需要多 mesh 身份、非空槽位和画面绘制见证。远环还须各 mesh 已有生效画质，pending 清零，稳定持续至少 1 秒。记录的毫秒数是观测上界；加载探针和真实交互会产生开销。旧渲染器最终 pass 的 triangles 可能仅对应全屏四边形，不能用于两侧几何数量比值。

帧耗时另用一次热导航恢复镜头。预热 5 秒，截取固定镜头，采集 15 秒 rAF 时间戳；第 0.5 秒开始按 180 毫秒墙钟节奏派发 64 次 CDP 鼠标移动。取首末可信按住事件之间的完整帧间隔，要求镜头确有响应。保留发送时刻、收到的事件、原始帧和各组 P95/最大值。分位数沿用旧仓的排序后 floor(N × p) 下标。三组完整时给出中位数与范围。当前场景为 orbit，记录浏览器帧间隔，未使用 GPU 时间查询。

## 候选视口接线

集成正式入口自动读取 canvas.dataset.vegetation 的 queued、covers[].meshNodeId、slots、tiers、farCards、pending、errors 和 firstDrawMs。near、far 的 firstDrawMs 为 null 时保留缺测，0 只有作为实际数值时才是绘制见证。空地形接缝 1718181 的零树位应在 new.expectedEmptyMeshes 中显式给出；其余植被面仍须提供有效覆盖。旧侧应填对应 THREE 网格身份。

若其他候选使用自己的统计对象，可以在 new.adapterFile 指定本地 JS 文件。文件由 addInitScript 在文档内运行，需提供两个只读函数。ac4ReadCoverage() 返回每个已挂载面的 `{mesh,slots,near,far,built,pending,nearDrawn,farDrawn,quality}`，ac4ReadCoverCount() 返回当前场景图中挂载的覆盖组数。near、far 来自运行时 LOD 统计；nearDrawn、farDrawn 应读取实际有效绘制记录，quality 填远卡实际生效档位。适配器按场景取得 AC2 的 cover.stats() 和 AC3 挂载实例，保留身份、状态和缺失值。只读访问器本身也可直接随隔离 profile 的正式页面提供。旧入口自带 R3F 与 __SEEDTHREE_MULTI__ / __SEEDTHREE_FAR_CARD__ 适配。

验证三屏时读取同一页面三个实际 WebGL 视口并截屏，核对画面与预期各槽位。离开页面时记录各 WebGL 上下文创建与显式删除的资源数、是否失去上下文；浏览器关闭后回收内存不能证明业务卸载成功。该探针覆盖 buffer、texture、program、framebuffer、renderbuffer、vertex array，植被 worker、异步任务及共享缓存另查候选的资源统计。缺少任一侧等价输入或显示见证时不发布森林提升率。比较截图、密度、效果、远卡档位与释放细节后再解释报告中的帧耗时。完整命令的 opticsFingerprint 来自已核对的投影和固定截图证据，未提供时只发布分组数值。

## 烟测与崩溃留证

    node scripts/verify/verify-seedthree-performance-smoke.mjs /tmp/seedperf-profile.json /tmp/seedperf-evidence new-overview new-triple old-overview

每个入口使用独立 Chromium 进程。JSONL 逐次记录文档阶段、视口几何、镜头、已绘制面、森林状态、资源请求与传输字节、可用内存及 browser CDP Target.targetCrashed 的 status/errorCode。JSON 汇总最后一次可读取状态。程序可接受 new-overview-disabled，仅在该浏览器的正式规格响应中恢复两条红枫的原始停用开关；覆盖前后分别验证启用与源快照摘要，核对完整挂载和真实拖动。三屏要求三个正式槽位均 ready。启用烟测、同镜头、覆盖身份与画面一致后再运行完整交替。

## 本机基线摘要

2026-11-26 运行 674b4333-5553-489a-b675-be9106d7d0cb。CPU 为 AMD Ryzen 5 4500U；Chromium 157.0.8103.38 使用 ANGLE Vulkan / AMD RADV RENOIR。新旧两端实际发布的地形模型均通过 52,896,840 字节及 SHA-256 验证。受控 profile 将镜头固定为恩上大桥，总览绘图缓冲区 1424×805，DPR 1。

| 实际入口 | 冷启动可交互 ms | 热启动可交互 ms | 输入期间 P95 ms |
| --- | ---: | ---: | ---: |
| 旧 febf821b4 | 21,406.9（15,989.9–22,968.3） | 有效两组 17,677.0、17,469.0 | 有效一组 133.4 |
| 新 3ecc578 | 2,850.9（2,832.2–2,869.7） | 3,268.6（3,110.2–3,446.3） | 16.8（16.7–16.8） |

括号内为完整三组的范围。两套树预设原始停用，近树、远环均为缺测。旧第 4 组热导航目标崩溃，第 5 组 CDP 输入失败。新三屏完整挂载 3670/16/1，离开时三个 WebGL 上下文都显式丢失。旧三屏基线误用了 layout=work，未获取对应布局；复跑配置已按旧布局目录修正为 layout=layout-work。旧总览的 pagehide 未观察到应用主动释放 WebGL 资源。两端截图的桥面呈现和模型范围有差异。

993baa1 启用诊断使用相同输入 24171ba6…、相同硬件和画布尺寸。桥底镜头下新总览绑定五面，树位 74,299、49、743、0、71，最后一次应答出现在 10.47 秒，近中远层的首次颜色 draw 均为空。其后长时间无应答，驱动结束独立浏览器。旧总览还包含模型 9757 的右侧林带，增加第六个覆盖和 60 个树位。旧容器包含标签 10863，新容器空间覆盖为 [4983]，新全线的 1835 个几何项不含模型 9757。原样完整交替因输入不等价而暂缓。相同 993baa1 全线仅恢复两条停用值后，最后挂载 199/1835；无植被作业三屏最后挂载 392/16/1，仅后两格 settled。两个独立目标均出现 CDP killed/15。该状态码仅记录进程终止，原因需结合独立诊断核实。

## 原空间六覆盖与近树观察

六面配置见同目录 `verify-seedthree-performance-six.json`。它记录旧隔离入口 febf821b4、新隔离入口 040ee59、客户端与模型文件摘要、已启用面的身份和树位。ee6bd28 的历史配置保存在提交 aa2e8e0。新建部署后按两个 profile 的真实地址、发布产物与签名下载接口调整 proofs。先从旧接口导出全目录，并核对新接口两个版本中的 catalogEffectiveSha256。原目录摘要为 d00b2ef41e72d3f53da5bc3512657550342dd210b56e5b606b69be69142eba88，仅启用两套 redMaple 后为 c9fe91355b012b0d52609ce05cefa7d3dae3e49d693675e51796c3dcf1d73a5b。

| 模型 / 版本 | Mesh | glTF 节点 / primitive | 生效树位 |
| --- | ---: | ---: | ---: |
| 1 / 9779 | 1718299 | 50 / 0 | 743 |
| 1 / 9779 | 1718181 | 57 / 0 | 0 |
| 1 / 9779 | 1718566 | 59 / 0 | 49 |
| 1 / 9779 | 1718567 | 64 / 0 | 74,299 |
| 1 / 9779 | 1718569 | 71 / 1 | 71 |
| 9757 / 9764 | 1716538 | 20 / 0 | 60 |
| 9757 / 9764 | 1716520 | 2 / 0 | 预设停用 |

模型 1 位于原点，9757 位于 [0,105.2,70]。节点 71 的 primitive 0 未绑定。两个已启用红枫预设都保留种子 8812，间距分别为 4–8、5–6。两端固定同一绘图缓冲区和 DPR，并保留各自正式投影、光照、后处理及界面。

```sh
P=scripts/verify/verify-seedthree-performance-six.json
OUT=/tmp/seedperf-evidence
jq '.requiredRing="far" | .overrideCamera=false | del(.camera)' "$P" > /tmp/seedperf-bridge.json
node scripts/verify/verify-seedthree-performance-smoke.mjs /tmp/seedperf-bridge.json "$OUT" new-overview new-triple old-overview
node scripts/verify/verify-seedthree-performance-smoke.mjs "$P" "$OUT" old-overview new-overview
node scripts/verify/verify-seedthree-performance-smoke.mjs "$P" "$OUT" abbaab
```

桥底沿用两端的“恩上大桥”预设，五个非空面各自须有实际远层颜色 draw。近景位置为 [-1.209,128.5,29.712]，目标为 [-1.209,112.5,-8.288]。近景只在浏览器读取正式配置时加这一个观察预设，旧侧经 axios 的相机规则，候选侧经 fetch 的全线规格。HTTP 资源请求与缓存遵从浏览器正常行为。采样前核对相机位置与目标或光轴，拖动期间再读取位置验证输入。每面树位、就绪远卡、pending 和实际近树绘制需可追溯，六面稳定至少一秒后开始预热。新侧另查 3675 项全部挂载，任何格的错误提示或资产明细都会使该组失败。

`abbaab` 为按旧、新、新、旧、旧、新独立导航的定姿定量复测。每组用独立 Chromium 进程，保存五秒静止帧、固定截图、十五秒轨迹中的 64 次可信拖动派发，以及对应期间的 rAF 帧间隔。run.json 只对三个有效组都齐备的一侧给出中位数与范围，原始失败组保留原编号。JSONL 记录加载、主机内存/GPU、CDP 下载失败、目标崩溃、WebGL 上下文事件，以及出错格的提示和资产明细。离页显式释放单独报告。此命令的加载里程碑来自冷导航。需要区分同上下文冷、热导航时，另运行 `verify-seedthree-performance.mjs "$P" "$OUT"`。

旧侧用活动覆盖实例的 streamer 读取逐面的 LOD 桶和等待数，按无歧义的槽位总数关联旧调试名称。近/远层通过有效着色材质的 onAfterRender 记录首次提交观察时刻。新侧用正式 canvas 的挂载相对 firstDrawMs。两个时钟起点不同，跨侧近树出现时间使用同一文档起点的轮询观测上界。静止与拖动 P95 分开计算。FOV、可见资产、环境或负载不同的样本保留入口观测值，画质与整体性能收益需要独立的等价证据。

### 六面正式入口实测

2026-11-26 近景批次 `smoke-e084b46a-0da2-4309-9271-68e4daed5c0c` 使用上述固定输入。下表按原编号列出三次冷导航的定姿结果。新侧交互 P95 中位数 350.0 ms，范围 333.4–366.6 ms。

| 组 | 近层颜色观测（文档起点，秒） | 静止 P95 ms | 拖动 P95 ms |
| --- | ---: | ---: | ---: |
| 1 旧 | 缺测 | 缺测 | 缺测 |
| 2 新 | 29.8 | 133.4 | 350.0 |
| 3 新 | 27.5 | 166.6 | 366.6 |
| 4 旧 | 52.1 | 200.0 | 350.0 |
| 5 旧 | 75.8 | 233.3 | 250.0 |
| 6 新 | 28.7 | 166.6 | 333.4 |

各有效组均见 1718569 的近层颜色提交和六面 pending 清零。旧第 1 组最终仍有两个面等待作业；该组保留失败，旧侧三组中位数缺测。旧第 4、5 组的快照各见一次全零，随后有 5 秒定姿预热；这两组缺少间隔 1 秒的第二次清零快照。复跑脚本已从首个清零快照起重新计时。正式原生 FOV 为旧 45°、新 46°，近景截图中心有 250 对匹配特征，估算缩放 0.976。旧侧有 HUD。CPU 伴随外部编译/测试出现争用。表中数值只描述各自入口，不足以得出迁移收益。

桥底旧侧一次六面就绪，五个非空面均见远树着色，静止及拖动 P95 为 466.6、783.4 ms。新侧两次都未形成满场样本。首轮视口进入 error，初版记录缺少该格错误文字。第二轮显示 ready/settled，但仅挂载 3671/3675，模型 9758、9757、9770 分别报告 signal timed out，右侧林带缺失。新三屏三格均 settled，实际挂载 3670、16、1。近景冷导航的三次新侧离页均见显式释放，旧侧两次成功轨迹的离页未见完整释放。

旧工作三屏在 80 秒观察期内有两格取得活动 WebGL 见证，绘图缓冲区均为 456×342，场景图分别有 74、10 个 Mesh。第三格缺测。旧端的 Mesh 计数和新端的业务摆放计数使用各自运行时口径。

## 45° 等量复测与热导航

现场旧实例中实际挂载 3669 个摆放。未过滤的新全线规格有 3675 个摆放，额外六项来自旧模型接口返回 404 的四个验收资产。等量命令按模型、版本和摆放身份校验 1001874、1001875、1001879、1001884、1001885、1001889，在隔离 Chromium 读取正式规格 JSON 时删除这六项。浏览器核对过滤前后全体几何项的 SHA-256。独有资产从当前规格移除，对其 URL 的任何请求都会使该组失败。这六项在 040ee59 共用仍有业务实例引用的 6304，独有下载清单为空。

```sh
P=scripts/verify/verify-seedthree-performance-six.json
OUT=/tmp/seedperf-final-rerun
mkdir -p "$OUT"
curl -fsS 'http://127.0.0.1:49001/twin/api/formal-scene?layout=layout-overview' > "$OUT/original.json"
node scripts/verify/verify-seedthree-performance-match.mjs "$P" "$OUT/original.json" "$OUT/matched.json"
node scripts/verify/verify-seedthree-performance-smoke.mjs "$OUT/matched.json" "$OUT" abbaab
node scripts/verify/verify-seedthree-performance-smoke.mjs "$OUT/matched.json" "$OUT" old-overview-reload new-overview-reload
jq '.sampleOrbit=false | .overrideCamera=false | .requiredRing="far" | .camera={"name":"恩上大桥","position":[-240,283,620],"target":[94,82,300],"fov":45}' "$P" > "$OUT/bridge.json"
node scripts/verify/verify-seedthree-performance-smoke.mjs "$OUT/bridge.json" "$OUT" new-overview new-triple
```

各次定姿验证实际 FOV 45°、位置与目标或光轴、六面树位、近层 48 株及其颜色提交。旧侧从各 InstancedModelGroup 共用的状态读取已安装成员数，每组只计一次，独立动画部署根另计。新侧读取正式视口的 mountedCount。分段执行可使用 `abbaab 1 1` 和 `abbaab 2 6`，保留原组号，汇总时先按组号还原顺序。

reload 用例在同一个 Chromium profile、上下文和标签页中导航两次。两次文档的 timeOrigin 必须不同。规格覆盖只影响页面读取的 JSON，浏览器使用正常 HTTP 缓存。cacheReceipts 记录缓存命中事件、磁盘缓存、实际网络状态、缓存响应头、传输字节和资源路径。冷页通过 pagehide 报告释放；热页完成里程碑后才安装离页探针。程序首帧来自旧应用加载诊断或新视口 firstFrameAt，地形首绘和近树颜色提交另记采样观察上界，六面首次全部清零和重复稳定时间也分别记录。

交叉核验可以在等量过滤之后，把新规格与旧运行时的成员逐项比对。输入必须为本轮从旧运行时活动实例索引和锚点导出的 3669 项清单。生成器要求每个模型与实例键、坐标都与清单相同，不改写任何摆放。正式目录按旧运行时定位所用的最具体标签记录两座桥（9770 用 14260、9773 用 14261）后，新规格与旧运行时逐项一致；此前目录把两座桥记在父标签 14259 的 `[0,105,120]`，2026-11-26 那一轮靠回放补齐，结果见下文。命令将这一次冷近景 A/B 保存在独立运行目录。

```sh
jq '.old.captureTransforms=true | .new.captureFormalMembers=true' "$P" > "$OUT/cross-deploy.json"
node scripts/verify/verify-seedthree-performance-match.mjs "$OUT/cross-deploy.json" "$OUT/original.json" "$OUT/cross.json" "$OLD_MEMBERS"
node scripts/verify/verify-seedthree-performance-smoke.mjs "$OUT/cross.json" "$OUT" old-overview new-overview
```

旧成员文件的每条记录按数组编码，依次为模型与实例键、场景锚点，可选第三项为旧批次的摆放矩阵。新侧补充核验通过 Three 的 observe 事件读取已挂业务网格的 placements，按共享的摆放对象去重。新成员文件记录身份、位置、旋转与模型变换。未逐顶点核验的材质、裁剪、后处理与界面仍须结合固定截图解释。

### 040ee59 同机结果

旧部署 febf821b4 与新部署 040ee59 均在原空间正式全线上运行。相同的 45° 定姿、1424×805 缓冲区、DPR 1、六个覆盖与目标面 48 株近层均取得见证。全程使用 Chrome 157、AMD Radeon RADV RENOIR 硬件渲染。共三次旧、三次新冷启动，六组均完成固定轨迹。下表为各侧三组中位数。

| 入口 | 程序首帧（秒） | 近树颜色首见（秒） | 满场六面首次清零（秒） | 静止 P95（ms） | 拖动 P95（ms，中位数与范围） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 旧 | 6.505 | 45.340 | 52.353 | 200.0 | 233.2（200.0–233.2） |
| 新 | 1.488 | 20.585 | 22.484 | 116.7 | 116.7（116.7–116.8） |

主组 3669 项中有 3667 项身份与位置逐项相同，另两座桥按各自入口摆放。补充冷 A/B 中，回放旧桥后，3669 项身份、XYZ 和按新侧挂载数据重建的摆放矩阵均与旧运行时一致。补充旧、新拖动 P95 分别为 233.3、116.7 ms；近树首见分别为 43.631、20.514 秒。两端接收相同的指针轨迹，起止位姿一致；中点实测位姿有差异。旧 HUD、部分新截图的树冠亮度与轮廓仍有差异。上述数值只覆盖此机、此固定近景和各自正式入口。

每侧另采一对同标签页热导航。旧近树首见冷/热为 43.308/41.342 秒，新为 20.339/23.352 秒。旧热页 49 个模型相关响应中 37 个由磁盘缓存提供；新端 23 个模型响应均声明 `private, no-store`，其他资源有 15 次浏览器缓存事件。两次旧离页均缺少显式释放见证，两次新离页均见活动画布在卸载后丢失上下文并移除。

未过滤的 3675 项新桥底首次满场后，ANGLE 报 Vulkan 设备丢失，发生在主动卸载前。协调者随后在原生布局完成相同桥底的独立满场截图，六面清零、五个非空面均见远层颜色提交。新三屏三格实际挂载 3670、16、1。原桥底两次记录及旧端历史桥底见证仅用于完整性，最终桥底定量样本数为零。

## 工单 8 · 独立渲染包

本轮复核相同正式大屏安装包连接不同渲染发行包时的行为，以及拆分前后的同机负载。装配矩阵、浏览器依赖和回滚次序见 [ADR 0001](../../docs/adr/0001-seedthree-renderer.md)。原始运行和发布回执由[工单 #8](https://github.com/wug7077-boop/dsh-tunnel-view/issues/8)关联，协枢启动运行编号为 `6f7275ac-95ca-4142-b277-4ddfe32e98ec`。

### 冻结的代码与包

基线为 `a9de76d30a1b2049f041db39eaae2d5471a1fb4d`，首次拆分为 `9e55a2285ba1f6991be390bfd691f0a0ed272ff2`。在首轮两个实包中为宿主、森林各创建出 ID 2 的 BufferGeometry，WebGLGeometries 只登记一项，销毁时漏掉森林几何。最终实测源码为 `1979b76746b96e8ce47909c938042cb67c3d6f56`，正式视口及浏览器渲染包共享同一份 Three。产物回归用渲染包生成真实红枫几何，验证两项分别登记、属性缓冲逐项释放。复跑命令为 `npm test`。

| 实包 | 发行版本 / 接口主版本 | SHA-256 |
| --- | --- | --- |
| 正式大屏 | 0.2.0 | `388cfa8f6312991c5c9afa46ea2643174bf84c06c7627fa1d0520d97f9214ef9` |
| 渲染包 A | 1.0.0 / 1 | `15cd6ad65a3271aedac9a35696ca7ba9d9acfdf2262c64ef6b24c5d5ca86dd5c` |
| 本地验收包 B | 1.0.1 / 1 | `f0e4672351d1c694090b5a08b608d28acf42b25d5177ccafb7ef92df4ab8b06b` |
| 本地不兼容包 | 1.0.2 / 2 | `4a925d7fae235b381e042e9d818b5e737c546a33356cb2b8af0583f15e628f3b` |

在两份独立源码目录各运行 `npm ci --ignore-scripts && npm pack`。只保留宿主源码时生成相同的 1,069,914 字节大屏包；只保留渲染包目录时生成相同的 39,212,100 字节渲染包。后者包含浏览器模块、28 张 PNG 与三份第三方许可，前者包含通用 Three 模块与正式视口。B 和不兼容包从同一冻结源码另行打包，仅修改发行版本，以及不兼容包的接口主版本。

在独立的 DSH `0.2.2-rc.5` profile 中只安装渲染 tarball 和其原宿主依赖，按 bundle 自动装配。模块 GET 200，692,769 字节，SHA-256 为 `dd4e6c9ac34d414fcac411367c27c95639ee908a70aa84ae41257e80971c7992`，模块 HEAD 200 且正文为零。叶片 PNG GET 200，1,147,778 字节，宿主入口返回 404。该版本 WebServer 的访问控制边界见 [ADR 0001](../../docs/adr/0001-seedthree-renderer.md#部署矩阵)。

附加的 AMD Vulkan 单层像素试验使用 `npm run build:vegetation` 后的模块，命令为 `VEGETATION_VULKAN=1 PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome npm run verify:vegetation -- fixtures/vegetation/terrain.json <模型1-v9779.glb>`。真实面 1718569 在固定近、中、远镜头分别有 63,254、5,297、1,754 个像素随目标图层开关改变。独立上下文恢复后有 3,303 个像素变化；另一视口持有的远卡预算为 1,048,572 字节，末引用释放后归零。该试验使用隔离 harness，正式页面的发现和 HTTP 取数由下列实包验收覆盖。

### 独立安装、访问控制与正式视口

HTTP 使用 DSH `0.2.3-alpha.2` 的原生 token 登录和 WebServer 准入，七个独立 DSH_HOME 分别从真实 tgz 安装。逐文件核对六份新宿主各 130 个文件、旧宿主 154 个文件，以及每份已装渲染包的 40 个文件，均与对应 tarball 相同。下表的模块和 PNG 状态均来自登录后的请求。已注册的正式、旧兼容和渲染资源路由在匿名访问时返回 401，未安装的版本路由返回 404。对有文件的路由，另将响应正文与对应 tarball 成员核对 SHA-256。

| Profile | 实际安装与发现 | 旧模块 / PNG | 版本模块 / PNG | 正式浏览器 |
| --- | --- | --- | --- | --- |
| `host-only` | 大屏 0.2.0、内置资产和正式场景，目录为空，描述为 null | 404 | 404 | 两个正式 HTML、两个布局 API 均 200。实际打开全线 1 个空槽和作业三屏 3 个空槽；三屏显示无可绘制资产的错误状态。 |
| `old-host-renderer` | 旧大屏 0.1.0（040ee59）同时装配渲染包 1.0.0 | 200，旧大屏原件 | 200，独立包原件 | HTTP 核对两套路由同时工作。 |
| `no-renderer` | 大屏 0.2.0、真实绑定，描述为 null | 404 | 404 | 地形和普通模型完成装配、拾取成功、渲染包请求 0。 |
| `package-a` | 发现 1.0.0，接口 1 | 307 | 200 | 近中远颜色、延迟加载、取消、恢复和三格卸载通过。 |
| `package-b` | 同一大屏发现 1.0.1，接口 1 | 307 | 200 | 同一组功能见证通过。 |
| `api-major-mismatch` | 已安装 1.0.2，接口 2，大屏描述为 null | 404 | 200，1.0.2 自有地址 | 地形和普通模型完成装配、拾取成功、渲染包请求 0。 |
| `disabled` | 已安装 1.0.0，主版本兼容，预设均停用 | 307 | 200 | 地形和普通模型完成装配、拾取成功、渲染包请求 0。 |

功能浏览器使用 Playwright 1.64.1、Chromium 156.0.8078.4，一次一个进程。五个带资产的 profile 通过测试资产服务加载真实模型 1/v9779（GLB SHA-256 为 `9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67`）及可拾取的普通模型 99001/v99002、摆放 99003。绑定由已安装的数据插件提供。启用时使用一份已发布的预设，镜头由浏览器在读取本次布局时写入各槽位，页面按正式取景控件切换。全量项目摆放由下一节的 AC3 另测。

A 和 B 的面 1718569 均有 71 个树位。近镜为 48 近、23 中，中镜为 71 中，远镜为 71 远，三个颜色绘制见证均已触发。两版分别按描述请求一个模块与 15 份贴图。另将真实模块请求暂停至地形首绘、普通模型拾取及两个资产装配完成，切换空间绑定确认旧画布先移除，再开放响应，观察到当前视口挂上真实覆盖。强制 WebGL 丢失并恢复后，实际主画布的实例颜色 draw 计数分别从 120 增至 210、252 增至 368。

两个兼容版本的作业三屏各有三个活动视口。每块活动画布在离页前记录 979 次 WebGL 对象创建，离页后 971 次显式删除，已脱离且上下文丢失。另有一个离屏远卡烘焙器，最后一次会话结束后有 2 秒空闲保留期。正式验收在同一文档先观察到该上下文自行丢失（131 次创建、102 次显式删除），再检查三个活动视口的离页释放。早期一次采样提前离页，烘焙器仍有效，删除计数 102→123；该轮保留为未观察到烘焙器空闲释放的记录。驱动级显存量未测。浏览器报告保存于 `/tmp/issue8-pack-evidence/browser`，HTTP 报告在同目录的 `http-final` 下。

AC1/2 原始证据包为 `/tmp/issue8-ac12-final.ZgVTbmGY/evidence.tgz`，SHA-256 为 `8f2c96713e1d3f8448a9e10940dde20ac0451323c5d07df55584781c115fa283`。归档内的 `SUMMARY.json` 索引七例 HTTP、六例浏览器的接受轮次，同时保留早期四份浏览器失败报告。最终 `npm test` 通过 104 项，架构检查覆盖 179 个源码模块。两份最终重打的 tarball 与冻结实包逐字节相同。构建沿用的 Joshua tree 和 Saguaro 树种定义各有一个已有的重复 `tileWorldSize` 键警告。

### 复跑实包矩阵

在含本验收工具的候选提交根目录执行，生成的两个 tgz 与上述冻结源码产物逐字节相同。将 `TERRAIN` 设为本机 1/v9779 GLB 的绝对路径。命令使用 Node、npm、pnpm、Python 3、Git 与 tar。新建工作目录保存原始结果，两个输入清单随仓库分发。可以在工作目录的副本中把端口改成空闲回环端口。

```sh
REPO=$(pwd)
RUN=$(mktemp -d)
mkdir "$RUN/packages"
npm ci --ignore-scripts
(cd packages/dsh-seedthree-renderer && npm ci --ignore-scripts && npm pack --pack-destination "$RUN/packages")
npm pack --pack-destination "$RUN/packages"
cp scripts/fixtures/seedthree-{profiles,variant-build}.json "$RUN/"
ln -s "$TERRAIN" "$RUN/terrain.glb"
npx playwright install chromium
cd "$RUN"
node "$REPO/scripts/verify/verify-seedthree-packages-build-variants.mjs" seedthree-variant-build.json
npm install --prefix dsh-runtime --save-exact @deepseek-ai/dsh@0.2.3-alpha.2
for id in host-only old-host-renderer no-renderer package-a package-b api-major-mismatch disabled
do
  python3 "$REPO/scripts/diagnostics/prepare-seedthree-profile.py" seedthree-profiles.json "$id" \
    "$RUN/profiles/$id" "$RUN/dsh-runtime/node_modules/.bin/dsh" "$RUN/private/auth.json"
done
ISSUE8_AUTH_FILE="$RUN/private/auth.json" node "$REPO/scripts/verify/verify-seedthree-packages.mjs" \
  seedthree-profiles.json "$RUN/http"
for id in package-a package-b no-renderer api-major-mismatch disabled host-only
do
  SEEDTHREE_AUTH_FILE="$RUN/private/auth.json" node "$REPO/scripts/verify/verify-seedthree-profile-browser.mjs" \
    seedthree-profiles.json "$id" "$RUN/browser"
done
for pidfile in "$RUN"/profiles/*/server.pid
do
  kill "$(cat "$pidfile")"
done
```

安装脚本把各个 DSH 的登录凭据写入本机私有文件。归档保存公开清单、实包摘要、请求状态、截图和运行报告；保留私有 profile 的运行日志时按登录凭据管理。

### 3669 个共同摆放的冷导航

性能对照 A 是拆分前的正式集成包 `040ee59f7042b1d40a3f88af6ce0b618073d3bc7`（宿主 0.1.0 的实包 SHA-256 为 `54d1d03861c0624f47324eb74c2c49713bddb28b3cdcdeca83a10d330ecd1157`）。性能对照 B 是上表的大屏 0.2.0 与渲染包 1.0.0。每次新开 Chromium 157.0.8103.38，使用 AMD Ryzen 5 4500U、Vulkan RADV RENOIR、1424×805、DPR 1、垂直 FOV 45°。相机从 [-1.209,128.5,29.712] 看向 [-1.209,112.5,-8.288]。每组核对实例成员、六个绑定面就绪和 1718569 的 71 个树位中 48 个近层实例实际参与颜色绘制，然后静止 5 秒，以同一组 64 次鼠标移动采集拖动窗口的 rAF 间隔。

| 冷组 | 程序首帧 s | 1718569 近层首见 s | 六面就绪 s | 静止 P95 ms | 拖动 P95 ms | 整机 CPU / GPU 中位 % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 A | 2.135 | 18.706 | 20.901 | 133.2 | 133.3 | 76 / 94 |
| 2 B | 1.723 | 18.057 | 18.057 | 266.7 | 133.3 | 64 / 98 |
| 3 B | 2.189 | 18.632 | 18.632 | 133.4 | 133.4 | 63.8 / 99 |
| 4 A | 3.060 | 21.393 | 23.246 | 183.4 | 183.3 | 70.2 / 99 |
| 5 A | 3.397 | 40.368 | 40.368 | 316.6 | 133.3 | 82.8 / 97.5 |
| 6 B | 1.802 | 21.122 | 21.122 | 250.0 | 133.4 | 66.7 / 97 |

六组均有效。程序首帧中位数为 3.060 / 1.802 秒，六面就绪为 23.246 / 18.632 秒；拖动 P95 中位数为 133.3 / 133.4 毫秒。静止 P95 中位数升至 250.0 毫秒（对照为 183.4），两侧范围重叠。CPU 与交换空间压力、系统缓存和后台负载随组变化，每侧三次不足以单独归因。已挂载的 3669 项身份与变换导出在六组中的 SHA-256 均为 `6a5b33329c56acfc72fd81219a939ee2788a81e84a2924fce917f5ff9b973b29`。对照原报告中的 116.7 毫秒属于上一轮时段。原始轮次为 `smoke-93e00b3f-f975-4691-8e11-f2d7d3d2334e`，Orca 分派 `task_20931567ed98`。

本次静止窗口各含 36–43 个完整间隔。双方 P50 的组中位数均为 116.7 毫秒，P95 范围分别为 133.2–316.6 和 133.4–266.7 毫秒。B 的三组及 A5 在最后一次结算轮询至静止窗结束之间首次提交目标面 23 株中层颜色，三角形数从 7,715,242 升到 8,521,438。A5 与 B6 的定姿图逐像素一致，A1、A4 的部分树冠较暗。

### 未过滤的桥底与作业三屏

同一 GPU 串行运行两端正式页面，桥底镜头均从 [-240,283,620] 看向 [94,82,300]，FOV 为 45°。原生规格在两侧各含 3,675 项、23 份唯一 GLB。轮次为 `smoke-5ce73a7f-3538-4985-a933-ba678b96c0ef`。

| 入口 | A 拆分前 | B 拆分后 |
| --- | --- | --- |
| 恩上大桥 | 最后活动快照 3,673/3,675，五个非空面都有远层颜色。93.524 秒设备丢失，220 秒观察期限内未恢复。 | 78.289 秒已见五个非空面的远层颜色，85.377 秒挂满 3,675 项、六面就绪。85.384 秒设备丢失，86.398 秒恢复，90.573 秒复见满场，90.619 秒再次丢失。 |
| 桥底截图、卸载与帧耗时 | 满场截图和主动卸载缺测，P95 缺测。 | 最终截图只有背景，判失败。90.986 秒才安装主动卸载探针，离页前上下文已经丢失，P95 缺测。 |
| 作业三屏 | 3.126 秒三格就绪，分别挂载 3,670 / 16 / 1 项。 | 2.676 秒三格就绪，三格挂载数与 A 相同。 |

两端三屏的实际缓冲区分别为 726×540、342×234、342×234，提交 3,303,022 / 12,500 / 244 个三角形。两端在三组近树和一次三屏上均观察到活动画布离页后脱离、上下文释放及 WebGL 删除调用。驱动级显存回收量未测。桥底两端各有一次 `DEVICE_LOST`，无完整无错的成对样本。[设备丢失跟踪](../../docs/other/TECH_DEBT.md#恩上大桥满载时的-gpu-设备丢失)

原始归档位于本机 `/tmp/issue8-ac3-final.avaNaspU/evidence.tgz`，包含 `REPORT.md`、`REPLAY.md`、逐组 JSON、浏览器事件、截图、负载和复跑工具，由协枢运行 `run_fe4f00cd550f` 关联本工单。归档 SHA-256 为 `4d0f4edad0afaff41373a28812fce64e2edc23b8d0755c958e48bd2e5a171d24`。[工单定量回执](https://github.com/wug7077-boop/dsh-tunnel-view/issues/8#issuecomment-7185524690)

按归档的 `REPLAY.md` 配置两端并核对输入后，在归档目录独占 GPU 依次执行以下命令。第二条实际返回 1，两次桥底设备丢失及两个三屏结果均保留。

```sh
bash tools/run.sh near
bash tools/run.sh native old-overview new-overview old-triple new-triple
python3 tools/results.py
python3 tools/inspect-runs.py
python3 tools/static-window.py
python3 tools/fixed-figures.py
```

## 工单 11 · 植被工作台首轮冻结包

最终修复包有独立的六组、三屏、桥底及热回访记录。[最终实包测量](#工单-11--最终配置与渲染实包)

A 为 `1979b76`（宿主 0.2.0、渲染器 1.0.0），B 为 `78712e7`（宿主 0.3.0、渲染器 1.1.0）。在独立 DSH profile 上读回相同的 23 份 GLB 和 7 个绑定，仅为验收启用两个红枫预设。AMD Renoir 上串行执行 ABBAAB，六个冷组各挂载 3,669 个相同摆放，使用同一 45° 近镜头和 1,424 × 805 缓冲区。每组均见六面结算、目标面 71 个树位，以及同一帧实际提交的 48 根非零近树干。统计排除了叶片和卡片的实例调用。

| 指标 | A（三组中位） | B（三组中位） |
| --- | ---: | ---: |
| 程序首帧 | 2.325 秒 | 3.186 秒 |
| 目标近树颜色首见 | 37.333 秒 | 35.138 秒 |
| 六面结算 | 40.678 秒 | 35.138 秒 |
| 静止帧间隔 P95 | 216.7 毫秒 | 250.0 毫秒 |
| 拖动帧间隔 P95 | 150.1 毫秒 | 150.1 毫秒 |

每一侧的三屏均挂载 3,670 / 16 / 1 项并完成主动释放，首次三格到齐分别为 4.477 / 3.675 秒。同标签页热导航各见 15 次缓存命中。B 的目标面使用了地表协调，两组 B 在静止窗口前后还观察到中层首次着色。上述中位数只描述这一轮实际负载，无法分解地表或调度各自的耗时。

未过滤桥底的 A 在 117.824 秒挂满 3,675 项，117.868 秒丢失上下文。B 最后挂载 3,585 项，模型 9776 报 `signal timed out`，浏览器没有报告上下文丢失。两端均缺少合格桥底截图、完整卸载及成对帧耗。

逐组截图、GL 调用、负载、热缓存及 CPU 复算脚本随工单归档，归档 SHA-256 为 `d8b0aeb552153cf1e87432aea6510d4fee5b84fd4f7281a647e3383ffbd92223`。从包内 `REPLAY.md` 可复算或复测。树种逐种颜色的对照基线是旧工作台 `febf821b`。[工单 #11](https://github.com/wug7077-boop/dsh-tunnel-view/issues/11) · [管理预览记录](../../docs/history/vegetation-admin-preview/验收.md)

## 工单 11 · 最终配置与渲染实包

在相同 AMD Renoir、DSH 正式入口和 45° 近镜头上复测 A `1979b767` 与 B `43f686b2`。B 为修正巨人柱、垂柳和更远环太阳后的最终渲染包，随同新版配置宿主安装。用 ABBAAB 顺序分别测量三个冷组，每组均为 3,669 个共同摆放、相同的 23 份 GLB 和六个启用覆盖，目标面 71 个树位中有 48 根非零近树干实际提交颜色。卸载后六组的画布均已脱离并释放。[运行代码与包摘要](../../docs/history/vegetation-admin-preview/工作台与绑定.md)

| 指标（三组中位） | A | B |
| --- | ---: | ---: |
| 程序首帧 | 2.431 秒 | 3.308 秒 |
| 目标近树颜色首见 | 25.049 秒 | 25.068 秒 |
| 六面结算 | 25.049 秒 | 27.621 秒 |
| 静止帧间隔 P95 | 233.3 毫秒 | 183.3 毫秒 |
| 拖动帧间隔 P95 | 150.0 毫秒 | 150.0 毫秒 |

每个冷组在同文档首帧前都完成了六个脚本和一份 GLB。独立 renderer 的请求于首帧后 0.9–7.3 毫秒开始，首张植被贴图于首帧后 1.287–1.727 秒开始。三组在静止窗口前后从 7,715,242 增至 8,521,438 个三角形，其余三组在两端采样点均为 8,521,438。首轮与最终轮的静止 P95 变化方向相反。测试没有将首帧和静止帧间隔的差异归因于单一组件。

原生作业三屏分别在 4.030 秒和 3.989 秒就绪，各挂载 3,670 / 16 / 1 项，并完成主动卸载。原生桥底两侧均丢失 WebGL 上下文。A 挂满 3,675 项后于 19.366 秒丢失上下文，截图只剩背景。B 首见五个非空面的远色时为 78.513 秒，最后活动样本为 3,673 / 3,675，87.338 秒丢失上下文，到 220 秒观察期限仍未恢复。两侧均缺有效满载截图、桥底帧耗及完整主动卸载证据。[满载稳定性跟踪](../../docs/other/TECH_DEBT.md#恩上大桥满载时的-gpu-设备丢失)

同标签页热回访两端均挂载 3,669 项，各有 15 / 72 个响应命中 HTTP 缓存，冷、热两次离页均有显式释放。热回访程序首帧为 2.660 / 2.575 秒，六面结算为 24.156 / 24.749 秒。

三组近镜的大屏整帧配对分别有 93.21%、93.21%、52.89% 的像素完全相同，RGB8 平均绝对差为 1.854、1.737、11.199。这与管理页在单个绑定面上做的 30 组原生画面对照是两份独立证据。

本机归档 `~/.local/share/dsh-tunnel-view/evidence/issue-11/formal-final/evidence.tgz` 包含 135 个成员，SHA-256 为 `b5f0a46d85bf7c33cdff405037fdd8f1907049f7b3a983d35bac302edae611fb`。包内 `REPORT.md` 列出每组成员、帧时间、缓存及事件，`REPLAY.md` 给出重新部署和只用 CPU 重算原表的方法。

## 工单 13 · 桥底回压与近景输入响应

固定使用 DSH 0.2.3-alpha.2、相同 23 份 GLB、原始环境及相机。近镜按 ABBAAB 顺序交替冷启动，按 3,669 个共同摆放验收，每组实际观察同一帧绘制目标面的 48 株非零树干。每端取三轮中位。表中“提交”由主画布的业务颜色绘制确认，输入延迟从浏览器收到可信事件计至首次新位姿提交，未测显示器扫描输出。

| 近景指标 | 工单 11 实包 `43f686b2` | 返修实包 `d5188c27` |
| --- | ---: | ---: |
| 程序首帧 | 2.487 秒 | 2.661 秒 |
| 近树首次绘制 | 31.468 秒 | 17.450 秒 |
| 六面就绪 | 33.237 秒 | 18.906 秒 |
| 拖动期间业务颜色提交 | 8.86 次/秒 | 9.33 次/秒 |
| 拖动期间新姿态提交 | 4.26 次/秒 | 4.27 次/秒 |
| 输入至首次新姿态业务颜色 P95 | 163.5 毫秒 | 152.9 毫秒 |
| 新姿态帧完成间隔 P95 | 273.5 毫秒 | 250.1 毫秒 |

六轮近景的透射列表均为空，主画布同步栅栏调用为零。首个基线组派发 64 个输入事件，两个监听器均实收 62 个；其余各组实收 64 个。所有实收事件都找到了新姿态的业务颜色提交。另一组独立实验曾对所有森林帧启用回压，拖动窗实际颜色提交从 8.59 降至 5.27 次/秒。正式实现只在有活动植被且主相机实际发起透射遍时施加回压。[桥底定位与冷启动复验](../../docs/history/formal-bridge-gpu/验收.md) · [返修工单](https://github.com/wug7077-boop/dsh-tunnel-view/issues/13)

### 原始桥底的冷启动与持续绘制

正式宿主 0.3.1 和渲染器 1.1.1 在 AMD Renoir 上使用原始桥底预设与 1,424 × 805 画布。两轮均挂齐 3,675 个摆放、完成六个植被面，五个有树面及桥体在观察窗内持续提交颜色。两张截图均可辨认桥面、地形和林带。两次离页各记录 4,392 次显式 WebGL 删除，内核窗口均无 GPU 超时或重置。

| 独立冷启动 | 冷到全场稳态 | 满载观察 | 完整主绘 | 相邻远层颜色提交间隔 P95 |
| --- | ---: | ---: | ---: | ---: |
| 短轮 | 95.639 秒 | 30.504 秒 | 20 帧（0.66 帧/秒） | 1,781.4 毫秒 |
| 长轮复测 | 92.798 秒 | 90.333 秒 | 67 帧（0.74 帧/秒） | 1,462.6 毫秒 |

长轮完成实际拖动，并通过页面菜单恢复原镜头。此前一轮在截图后中断，缺最终报告和卸载回执，未计入上表。相邻间隔取自面 1718567 在主画布的末次远层颜色提交，覆盖短轮 20 对和长轮 67 对。此前对所有森林帧施加回压的中间包 `08dfff2` 短轮冷到稳态为 12.688 秒。两种实现的加载差距和当前桥底低帧率仍需跟踪。

作业三屏在两端分别挂齐 3,670、16、1 个摆放，离页均回收三个活动上下文。单次同标签热导航在两端各命中 15 个缓存项，六面就绪为 17.699 秒与 22.730 秒。第三屏在短观察窗内已有三角形，但缺少新增颜色提交的帧率样本。

测量机上的长期归档根目录为 `~/.local/share/dsh-tunnel-view/evidence/issue-13/`。最终包 `formal-ab-d5188c2/evidence.tgz` 含 164 个成员，SHA-256 为 `75f84ce4c2d6e7b9ab9689044de8b9ca635bdb2641f5e634f99674a77446b84d`。中间包 `formal-ab-08dfff2/evidence.tgz` 含 161 个成员，SHA-256 为 `5f9b433f50a50bc07991df70bc810bf9a9c26cf2d3910ab85edd9e8cf73836f1`。在独立目录解包后执行 `bash tools/recompute.sh` 可复算指标并校验成员。原始截图和中断记录在各包的 `bridge/` 下。

## 旧仓正式视口接入新仓数据

旧仓 `b6d7ec808` 通过本机只读 HTTP 适配器，在原有 `SceneLayoutStageViewer → SceneStageHost → SlotCanvas` 挂载新仓场景。新仓使用提交 `2710756` 构建的宿主与独立渲染包。两端使用同一份场景和环境修订 139、23 个按 SHA-256 核对的 GLB、3,686 个摆放、45° 视场角和 1,424 × 805 画布，DPR 为 1。生产导航、登录、广域网络和数据库响应时间均在测量范围之外。

原始新仓快照只启用了右侧林带。为比较完整森林，隔离快照按地形资产 SHA 与网格身份补入五个地形面绑定。两端的各面树位均为 74,299、743、71、60、49、0，共 75,222 株。竖直接缝按预期为零。五个非空面均在主画布提交了远树颜色，远卡采用 balanced 档。冷启动从导航开始，计至摆放挂齐、六面结算并满足绘制条件持续一秒。探针约每 700 毫秒轮询，报告时间为首次确认这一条件的上界。稳态指标来自其后 16 秒主画布的业务绘制提交。

Intel ARL 和 RTX 2080 Ti 均使用 Chrome 158（ANGLE/Vulkan）和恩上大桥原始机位。每张显卡、每个版本各取三次独立冷启动的中位。拖动使用浏览器输入接口发送相同的 64 步鼠标轨迹。下表的帧间隔取自相邻主画布绘制提交。

| 桥底指标 | Intel ARL 旧仓 | Intel ARL 新仓 | RTX 2080 Ti 旧仓 | RTX 2080 Ti 新仓 |
| --- | ---: | ---: | ---: | ---: |
| 冷启动至六面稳定（秒） | 7.654 | 6.930 | 7.094 | 6.193 |
| 固定镜头帧率（帧/秒） | 6.016 | 6.063 | 60.00 | 60.00 |
| 固定镜头帧间隔 P95（毫秒） | 509.0 | 170.4 | 16.9 | 16.9 |
| 拖动帧率（帧/秒） | 5.997 | 6.087 | 59.813 | 59.724 |
| 拖动帧间隔 P95（毫秒） | 481.7 | 174.6 | 31.4 | 20.7 |

RTX 拖动的新仓中位数在旧仓三轮范围 59.653–59.871 帧/秒之内。Intel 上，双帧上限将修复中间版本 `04b62f2` 的拖动间隔 P95 从 488.1 毫秒降至 174.6 毫秒。

Intel 另做一组可信拖动输入专项。旧、新各有 64 个事件，逐个按相机矩阵确认首次新位姿业务主绘。事件至该帧提交的 P95 为 465.6→164.4 毫秒，事件至观察到该帧 GPU 执行完毕的 P95 为 1,331.9→489.9 毫秒。取样止于 WebGL 同步对象完成。原始事件、矩阵与脚本见本机归档的 `input-latency/`。

在同一块 RTX 2080 Ti 另做近树机位单轮，两端均有目标面 48 株近层树木并实际提交了近树颜色。六面冷启动为 8.976→6.657 秒，固定帧率两端均为 60.00 帧/秒，拖动帧间隔 P95 为 30.9→21.7 毫秒。旧仓回放缺少页面图标 `favicon.ico`，业务资源均加载成功。

为复核新仓最初的回归，在 Intel ARL 的同一份桥底场景记录了修复前后的单轮诊断。新仓原提交 `46ef7bf` 的冷启动为 85.43 秒，固定镜头每秒提交 0.71 帧，每帧 1,271 次绘制、804.5 万个三角形。只修复远景玻璃即可降至 664 次绘制、402.4 万个三角形，但冷启动仍为 92.17 秒。加入只在加载期生效的森林回压后，独立一轮为 7.13 秒。最终包又补齐反向浮点深度，在真实主画布路径验证了四倍多采样、32 位浮点深度和零 GL 错误。

Intel ARL 同一机位、同一 GPU 上对照**新仓自身**的修复前后截图。1,146,320 个像素中 99.776% 的 RGB 三通道逐一相同，8 位通道的全图平均绝对差为 0.032，最大单通道差 107。三个固定林区的平均绝对差均小于 0.003。这项对照仅针对固定画面。

旧仓采用 ACESFilmic、曝光 1.1，新仓沿用自身的色调映射与曝光。两边原生桥底画面的平均绝对差为 10.008/255。仅在独立的新仓诊断页套用旧色调与曝光，差值降至 0.430/255。上表使用各仓原生输出。

地形 CPU 单独使用 52,896,840 字节的原始 GLB，在最大种植面交替运行旧、新算法各四次。共用三角形空间索引并缩小泊松采样的邻域后，建格、撒点和取法线的合计中位从 549.66 降到 402.51 毫秒（下降 26.8%）。八次的 74,299 个树位及法线摘要一致。真实管理中心薄玻璃模型在桥底机位的绘制由 308 次降到 182 次。在同一测试场景分别运行旧仓策略和新实现，近景、远景的像素逐一相同。

缓存试验使用打包后的资源处理函数和新仓下载代码。在同一 Chromium 用户目录重新开页，23 个 GLB 与渲染模块均由首次的 200 转为 304。服务端合计响应体从 108,298,314 字节降至 0。客户端仍取得完整资源。浏览器每次重开都会发送条件请求。

本机归档位于 `~/.local/share/dsh-tunnel-view/evidence/seedthree-parity-20261204/`，其中 `legacy-stage/README.md` 说明旧仓如何接入新仓快照。`formal-benchmark-two-frame/` 保存最终包的逐轮结果、截图和复跑命令，`formal-benchmark/` 保留旧仓与中间版本的数据。`terrain-abba.jsonl`、`glass-close-far.json` 和 `cache-report.jsonl` 分别保存三项独立复验。
