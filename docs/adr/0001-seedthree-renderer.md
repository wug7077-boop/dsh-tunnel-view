# 0001 单独发布 SeedThree 森林渲染器

本决定说明如何在同一份正式大屏上安装、升级和移除森林。梧桐山迁移基线已验证树位、流送和逐帧预算，但更换渲染器须重新编译大屏。两个 npm 包保留在同一仓库，通过 Cordis 服务描述协作，各自构建、打包并进入 DSH profile。[工单 #8](https://github.com/wug7077-boop/dsh-tunnel-view/issues/8)

## 服务与帧的所有者

| 所有者 | 输入和职责 |
| --- | --- |
| `dsh-tunnel-view/vegetation` | 读取已发布的项目绑定与预设。正式场景以 modelId、versionId 和资产 SHA-256 确认输入属于实际装配的模型。 |
| `dsh-seedthree-renderer` | 提供同步的 `seedThreeRenderer.describe()`。描述含 `apiMajor`、npm 发行 `version`、同源绝对路径 `moduleUrl` 与 `textureRoot`。渲染包拥有浏览器模块、树模板、近中层实例、远卡缓存、贴图、许可和版本资源路由。 |
| `dsh-tunnel-view/formal-scene` | 每次读取布局时发现服务，支持主版本 1。每个视口持有场景、WebGLRenderer、相机、日照、风场、地形弯曲、帧调度和生命周期。兼容服务和启用绑定同时存在时才导入模块。 |

GLB 解析时记录 `userData.gltfPrimitive` 的 `gltfNodeIndex`、`gltfMeshIndex`、`primitiveIndex`，实例批次保留这组三元组。独立模块可读取旧版 `seedthreePrimitive`，绑定文件继续使用已发布的三元组。近中远层及元素由渲染器在宿主颜色绘制前更新，已有待绘制帧可吸收相机变化。每个视口持有自己的覆盖，离页和重新装配会取消旧队列并释放引用；在途导入返回后检查视口是否仍有效。三层颜色提交、远卡缓存和地形弯曲的口径见[插件参考](../reference/plugins.md#正式场景装配)。

### 共享的 Three 浏览器依赖

接口主版本 1 使用 Three `0.184.0`。正式页面的 import map 把 `three` 和 `three/core` 解析到该视口使用的同一份 WebGL 模块与核心模块；渲染包将这两个模块视为浏览器依赖。WebGPU/TSL 树材质也从同一核心取得几何和材质类。其他宿主加载该 ESM 时需先提供同样的映射。两个独立 Three 实例会从各自的计数器分配相同的 geometry.id，大屏的 WebGL 几何缓存按这个 ID 注册释放监听，冲突会漏掉属性缓冲的释放。

## 部署矩阵

| 大屏 | 独立渲染服务 | 正式页面行为 | 旧模块和 PNG 地址 |
| --- | --- | --- | --- |
| 旧集成基线 0.1.0 | 无，或已装配独立包 | 使用随旧大屏分发的森林 | 旧大屏返回原文件。独立包只声明自己的版本路径，两者可同时装配。 |
| 0.2.0 | 无、描述读取失败或主版本不匹配 | 模型、拾取和后台装配可用 | 404 |
| 0.2.0 | 兼容的主版本 1 | 读取本次布局公布的发行地址；所有绑定停用时跳过森林请求 | 307 转向受保护的当前发行地址，重定向响应禁止缓存 |

表内的资源状态码按已登录会话记录。生产部署需要 DSH WebServer 和认证插件执行路由的 `auth: required`。实包访问控制在 DSH `0.2.3-alpha.2` 的 WebServer、Connection 和 token 认证组合上验证。`0.2.2-rc.5` 的 WebServer 单独运行时没有执行该标记，本次仅在回环地址用它取得独立包静态响应与 GPU 负载数据。

1. 在仓库根目录运行 `npm ci && npm pack` 生成大屏包。在 `packages/dsh-seedthree-renderer/` 内运行 `npm ci && npm pack` 生成渲染包。每个 tarball 都可独立安装。保留现有 WebServer、资产和正式场景条目；真实森林还需要项目的 `dsh-tunnel-view/vegetation` 条目及已启用的绑定。
2. 在目标 profile 的包目录安装渲染 tarball，装配名为 `dsh-seedthree-renderer` 的条目并重载 profile。检查旧集成大屏仍使用原地址。再安装新大屏 tarball，重载并打开新的正式页面；检查 `/twin/api/formal-scene?layout=layout-overview` 中的描述、模块和 PNG 响应。用保留原绑定的测试 profile 分别访问 `/twin/scene-overview` 和 `/twin/scene-triple`。
3. 以后只更新渲染 tarball，保持相同接口主版本，重载并刷新已打开的页面，使新布局与版本路径一起生效。移除森林时停用渲染条目后卸载包。回滚可单独恢复上一兼容渲染包；如需回滚至集成大屏，可先恢复旧大屏，再停用独立渲染器。已打开页面持有的 ESM、WebGL 资源和旧版 URL 随页面导航释放，升级时应安排在途视口刷新。

以下命令假设已有名为 `forest` 的隔离 profile，且 `PACKS` 是实包的绝对目录。用 `dsh plugin --profile forest add "$PACKS/dsh-seedthree-renderer-1.0.0.tgz"` 安装渲染包，升级时把文件名换成目标版本。若 profile 通过 `package.json` 中的 `dsh.profile.bundles` 组合插件，把 `dsh-seedthree-renderer` 加入数组一次；其余 profile 可在现有 `cordis.patch.yml` 的 `insert` 列表加入下列条目。绑定数据插件已配置时保留原条目。

```yaml
- id: project-vegetation
  name: dsh-tunnel-view/vegetation
- id: forest-renderer
  name: dsh-seedthree-renderer
```

使用 `dsh --profile forest --dump-config` 核对两个服务各有一项，再按 profile 的正常方式重载。移除时先移去渲染器的 bundle 或条目，再执行 `dsh plugin --profile forest remove dsh-seedthree-renderer`。

## 验收入口

旧集成基线为 `a9de76d30a1b2049f041db39eaae2d5471a1fb4d`，独立包冻结源码为 `1979b76746b96e8ce47909c938042cb67c3d6f56`。最终 `npm test` 通过 104 项，七个实包 HTTP profile 与六个串行正式浏览器 profile 均通过。协枢交付关联工单 #8，启动标记 `6f7275ac-95ca-4142-b277-4ddfe32e98ec`，协调运行 `run_fe4f00cd550f`。[实包结果与复跑命令](../../scripts/verify/verify-seedthree-performance.md#独立安装访问控制与正式视口)

同一 AMD 设备上的六组近树冷导航均完成 3,669 项、六面和目标面 48 株近层的真实绘制。拆分前后拖动 P95 中位数为 133.3 / 133.4 毫秒，静止 P95 中位数为 183.4 / 250.0 毫秒，每侧三组且部分静止窗含中层首次着色。未过滤的作业三屏两端均通过。3,675 项的恩上大桥在两端均发生设备丢失，拆分后的满场绘制可见，最终截图失败。[定量结果与缺测记录](../../scripts/verify/verify-seedthree-performance.md#3669-个共同摆放的冷导航)
