# 恩上大桥远卡提交、透射与着色对照

工单 #13 的产品采用宿主 `40b98971c9d249ce82dcd0189696896c4c8006c4` 的在途帧限制和既有 renderer 1.1.0。正式桥底的 GPU 时间主要花在远卡等深颜色回放。单独跳过背光法线标准直射的候选 `1c535c34e2f725a65d02a49a446714876b843979` 做到了同图，反序计时没有复现稳定收益。该提交仅作为对照留档。[工单 13](https://github.com/wug7077-boop/dsh-tunnel-view/issues/13) [大屏性能与稳定性记录](../../docs/other/TECH_DEBT.md)

## 输入与边界

旧正式包 `1979b76746b96e8ce47909c938042cb67c3d6f56` 和新冻结包 `43f686b2563005c52848c07fba0f93466d0569bb` 使用相同的 3,675 个摆放、23 个 GLB、6 个绑定面。桥底相机从 `[-240,283,620]` 看向 `[94,82,300]`，垂直视场 45°，画布 1424×805。GPU 为 AMD Radeon Graphics（RADV RENOIR），通过 Chrome 157、ANGLE/Vulkan 运行。正式近镜按原对照保留 3,669 个共同摆放，作业三屏分别装载 3,670、16、1 个摆放。

| 冻结时的观测 | 桥底 | 固定近镜 | 作业三屏 |
| --- | ---: | ---: | ---: |
| 新侧代表帧 `renderer.info.render.triangles` | 7,880,966 | 8,521,438 | 3,303,022 / 12,500 / 244 |
| 最大植被面 1718567 当前提交的远卡池 / 实例行 | 59 / 37,238 | 35 / 22,270 | 无植被输入 |
| 该面与画布相交的远卡四边形 | 14,101 | 163 | 0 |
| 裁过画布边界后的四边形面积总和 | 36,792,457 px² | 5,452,383 px² | 0 |

面积是 alpha、地形和深度测试之前的几何覆盖。桥底最大面有 74,299 个远树位，另五面合计 923 个。所有面的 64 个入镜池在每个目标各执行覆盖率深度预写和等深颜色回放，共 128 次、457,932 个索引。真实透射材质让 Three 再绘制一次不透明场景，主色和离屏合计 256 次、915,864 个索引。[树位与池复算](diagnose-vegetation-bridge.mjs) [模型与玻璃复算](diagnose-formal-bridge-models.mjs)

管理中心 GLB 的 28 个玻璃 primitive、1,332 个三角形均真实投影到桥底画面。在 64×32 像素的玻璃区域内以四个固定子样本对纯不透明模型进行深度测试，覆盖玻璃的 804 个像素中有 364 个像素至少一处子样本显示玻璃在前。测试没有加入叶片 alpha 或影像遮挡。主场景的 4096 阴影保持启用，在初装和相机目标更新等失效事件后重绘。均衡远卡自己的山影分支在正式颜色 draw 中 `uNearSunParams.x=0`，方向匹配值 0.61566，也低于 0.999 的门槛。[玻璃遮挡取样](../fixtures/bridge-glass-occlusion.mjs)

## 反序对照

同一带回压宿主分别读两个真实发布包的浏览器入口，逐次核对 HTTP 状态、模块摘要、布局、配置和提交量。两包的 224 个成员中仅 `dist/public/renderer.js` 内容不同。先后按 ABAB 和 BABA 运行，每次测三个完整帧，原包和候选各得 12 个有效 GPU timer 样本。八轮的原生 backing PNG 像素完全一致，SHA-256 均为 `cbdc326341ff8a485c482d9cfde0c24fe3a8f05b7498b05a09669fd61580d186`。[实包交替运行](compare-formal-bridge-shader.mjs) [图像与时间复算](summarize-formal-bridge-shader.py)

| 每帧两目标合计 | 原包中位数 | 候选中位数 |
| --- | ---: | ---: |
| 远卡等深颜色 | 1,398.65 ms | 1,350.66 ms |
| 同一套覆盖率深度预写 | 63.49 ms | 59.83 ms |
| 颜色时间 / 预写时间 | 22.22 | 22.16 |

八像素步长复采真实图集、原树位、光向与逐卡视图混合，桥底 1,475,712 个受覆盖法线采样中有 305,025 个标准直射辐照度为零。其中 299,235 个仍有叶片透光，候选保留了这项运算。名义颜色时间降幅为 3.43%，预写降幅为 5.76%。反序后半的两轮颜色中位数为候选 1,469.00 ms、原包 1,386.39 ms。当前产品继续采用原包。[载入正式 atlas 后的采样算法](../fixtures/bridge-packed-samples.mjs)

## 复跑

持久归档为本机 `~/.local/share/dsh-tunnel-view/evidence/issue-13/renderer-bridge-43f686b2/`，含原始 GLB、冻结输入、历史最后应答、两个渲染实包、八轮原图和报告。相邻的 `formal-bridge-gpu-40b98971/` 保存各 mip 的真实 RGBA8 数据、现场按面诊断和宿主自然验证。项目完成 `npm ci` 后，从仓库根目录运行 CPU 分析。输出可写入另外的目录。

```bash
archive="$HOME/.local/share/dsh-tunnel-view/evidence/issue-13/renderer-bridge-43f686b2"
replay="$archive/replay"
atlas="$archive/../formal-bridge-gpu-40b98971/natural/official-jO7ZoI/textures/manifest.json"
result=$(mktemp -d)
node scripts/diagnostics/diagnose-formal-bridge-models.mjs --evidence "$replay" \
  --native-dir "$replay/runs/native" --near-dir "$replay/runs/near" --output "$result/models.json"
node scripts/diagnostics/diagnose-vegetation-bridge.mjs --layout "$replay/inputs/B-before-overview.json" \
  --glb "$replay/terrain.glb" --bridge "$replay/runs/native/new-overview.jsonl" \
  --near "$replay/runs/near/3-new-overview.jsonl" --atlas "$atlas" --output "$result/new-cards.json"
node scripts/diagnostics/diagnose-vegetation-bridge.mjs --layout "$replay/inputs/A-before-overview.json" \
  --glb "$replay/terrain.glb" --bridge "$replay/runs/native/old-overview.jsonl" \
  --near "$replay/runs/near/1-old-overview.jsonl" --output "$result/old-cards.json"
python3 scripts/diagnostics/summarize-formal-bridge-shader.py --output "$result/timing.json" \
  "$archive/gpu/bridge-ab-NV7l8A/report.json" "$archive/gpu/bridge-ab-Dorh3k/report.json"
```

GPU 复跑使用已装固定宿主、原 renderer 和完整资产的本机 55827 隔离 profile。在该 profile 的有效 `BRIDGE_LOGIN_URL` 环境变量下串行执行。两组运行只替换当前浏览器收到的真实 renderer 模块字节。浏览器依照既有相机预设和宿主回压绘制，已发出的 timer 通过可用性轮询回收。图像复算依赖 Python、NumPy 和 Pillow。

```bash
export PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/google-chrome
for order in ABAB BABA; do
  node scripts/diagnostics/compare-formal-bridge-shader.mjs --manifest "$replay/native.json" \
    --origin http://127.0.0.1:55827 --original "$archive/packages/A/dsh-seedthree-renderer-1.1.0.tgz" \
    --candidate "$archive/packages/B/dsh-seedthree-renderer-1.1.0.tgz" --output "$result" --order "$order"
done
```
