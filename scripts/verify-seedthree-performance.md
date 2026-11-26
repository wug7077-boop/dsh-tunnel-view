# SeedThree 正式入口性能复跑

脚本在已部署的两个本机 DSH profile 上驱动正式页面。旧仓依据为 `febf821b4` 的 `.scratch/forest-model-performance/evidence/retest-20261016-quiet-01/benchmark.mjs`、`implementation/measure.js` 和 `find-runtime.js`。运行前协调 GPU 时段。两个 profile 在专用 DSH_HOME 中各用独立可写目录、PostgreSQL 副本、对象存储副本和端口。旧仓 profile 需同时重定向 Prisma、MinIO、WS、诊断日志和前端 webRoot，关闭运维配置跟随。每组 Chromium 使用临时浏览器上下文。

本轮模型 1 与 9757 组合的专用配置及两处镜头见[原空间六覆盖与近树观察](#原空间六覆盖与近树观察)。

## 开始采样

```sh
export PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome
# 在私有 shell 环境提供 SEEDPERF_OLD_AUTH_URL，值为隔离 DSH 首次启动的登录 URL。
node scripts/verify-seedthree-performance.mjs /tmp/seedperf-profile.json /tmp/seedperf-evidence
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

    node scripts/verify-seedthree-performance-smoke.mjs /tmp/seedperf-profile.json /tmp/seedperf-evidence new-overview new-triple old-overview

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

六面配置见同目录 `verify-seedthree-performance-six.json`。它记录旧隔离入口 febf821b4、新隔离入口 ee6bd28、客户端与模型文件摘要、已启用面的身份和树位。新建部署后按两个 profile 的真实地址、发布产物与签名下载接口调整 proofs。先从旧接口导出全目录，并核对新接口两个版本中的 catalogEffectiveSha256。原目录摘要为 d00b2ef41e72d3f53da5bc3512657550342dd210b56e5b606b69be69142eba88，仅启用两套 redMaple 后为 c9fe91355b012b0d52609ce05cefa7d3dae3e49d693675e51796c3dcf1d73a5b。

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
P=scripts/verify-seedthree-performance-six.json
OUT=/tmp/seedperf-evidence
jq '.requiredRing="far" | .overrideCamera=false | del(.camera)' "$P" > /tmp/seedperf-bridge.json
node scripts/verify-seedthree-performance-smoke.mjs /tmp/seedperf-bridge.json "$OUT" new-overview new-triple old-overview
node scripts/verify-seedthree-performance-smoke.mjs "$P" "$OUT" old-overview new-overview
node scripts/verify-seedthree-performance-smoke.mjs "$P" "$OUT" abbaab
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
