# DSH 插件结构与开发约定

本仓发布一个 npm 包，提供六个 DSH 插件入口。profile 可以分别装配，也可以沿用主插件的组合配置。本机验证 profile 另装配官方 WebServer 插件。验证基线使用 DSH `0.2.2-rc.1`。

| 层级 | 装配入口或代码位置 | 负责的能力与依赖 |
| --- | --- | --- |
| 宿主插件 | `@deepseek-ai/dsh-host-webserver` | 提供 `webServer`，管理监听生命周期。 |
| 主插件 | `dsh-tunnel-view` | 管理线路查询、导航和预设管理，兼容旧 profile 中内置装配的资产、正式场景及验证。[主入口](../../src/index.ts) |
| 可选业务插件 | `dsh-tunnel-view/environment` | 管理环境预设、解析灯光与气氛、读取环境声，提供 `tunnelSceneEnvironment`。可在 profile 独立配置和停用。[环境入口](../../src/scene-environment-plugin.ts) · [服务契约](../../src/scene-environment-contract.ts) |
| 可选业务插件 | `dsh-tunnel-view/vegetation` | 提供只读服务 `tunnelSceneVegetation` 和受保护的 `/twin/api/vegetation`。依赖 WebServer，以 hasBindings 判断场景已选的地形或普通模型版本是否包含植被绑定，按版本返回 Mesh 及预设。默认加载随包的全线纵览多模型快照。[输入及独立装配](../../fixtures/vegetation/README.md) |
| 可选业务插件 | `dsh-tunnel-view/scene-verification` | 提供验证大屏、验证容器、运行记录和回执。依赖 `webServer`，按需使用环境服务。[验证入口](../../src/scene-verification-plugin.ts) |
| 业务插件 | `dsh-tunnel-view/assets` | 管理元模型、模型、Mesh、空间和摆放，提供 `tunnelSceneAssets`。可在 profile 独立装配。[资产入口](../../src/management-plugin.ts) |
| 业务插件 | `dsh-tunnel-view/formal-scene` | 管理正式容器、空间绑定、全线大屏和作业三屏。必须有 `webServer` 和 `tunnelSceneAssets`，环境服务可选。[正式场景入口](../../src/formal-scene-plugin.ts) |
| 普通包导出 | `dsh-tunnel-view/scene-assets-contract` | 提供空间目录和场景资产查询契约。 |
| 普通包导出 | `dsh-tunnel-view/vegetation-contract` | 提供植被服务名、只读 HTTP 路径及 Mesh、预设和输入来源类型。 |
| 普通包导出 | `dsh-tunnel-view/environment-contract` | 提供环境服务名和接口类型，供提供方与消费方引用。 |

## 职责与维护时机

本文件是稳定规则与插件边界的权威落点，只写当前有效的装配与依赖约定。新增或调整插件入口、跨模块服务、路由或 profile，以及架构检查规则变化时更新本文件。需求与验收记在 GitHub Issue，测试与运行证据记在 PR 和 Actions Run，不写入本文件。落点与读序见 [文档治理](../document-governance.md)。

## 业务依赖

| 模块 | 输入和调用方向 |
| --- | --- |
| Admin 和浏览器场景 | 页面由对应插件注册受保护的 HTTP 路由。验证与正式场景各自启停，各自注册路由并复用视口与基础样式，导航按当前装配显示。[页面注册](../../src/admin-pages.ts) · [视口](../../web/scene-viewport.js) |
| 线路 | 由主插件提供 `tunnelLineSnapshots`，线路查询与空间定位读取同一份快照。桩号与段范围计算接收显式输入。[线路读取](../../src/line-snapshot.ts) · [查询](../../src/linear-span-query.ts) · [投影](../../src/linear-span.ts) |
| 资产与空间 | 管理元模型、模型、版本、Mesh、空间节点和摆放实例。通过内部 `Catalog` 读写配置的目录和对象存储，空间定位复用线路快照。[资产入口](../../src/management/index.ts) · [空间](../../src/management/spaces.ts) · [存储](../../src/management/storage.ts) |
| 正式与验证场景 | 正式大屏根据容器空间绑定，通过 `tunnelSceneAssets` 读取定位后的摆放和模型资源。验证大屏通过 `tunnelSceneStageCatalog` 读取布局和容器，验证运行固定基线并记录回执。两者可以消费环境服务。[正式场景](../../src/formal-scene.ts) · [验证大屏](../../src/scene-stage.ts) · [验证运行](../../src/scene-verification.ts) |
| 环境预设管理 | 主插件注册页面和路由，通过环境服务读写预设，通过正式和验证目录办理容器绑定。正式或验证插件停用时，可按原绑定文件配置离线引用检查，避免删除仍被引用的预设。[预设管理](../../src/environment-preset-admin.ts) |

## 资产与空间装配

资产插件由 WebServer 托管，沿用原 `management` 配置字段和数据文件。可独立挂载其入口，此时配置直接填到新条目的 `config`。与主插件并用时将主插件的 `modules.assets` 设为 `false`，避免两次初始化存储和注册路由。按桩号定位时读取主插件提供的线路快照。渲染消费者在同一读取请求里查询全部视口，资产插件负责发布版本、空间祖先、锚点和资源定位。

## 正式场景装配

正式插件在 `/twin/formal-scene/assets/` 注册植被模块 `seedthree-viewport.js` 和 `seedthree-assets/{bark,leaves,ground}/` 的实际 PNG。模块和贴图按请求读取；贴图范围覆盖旧预设中的红枫、白橡、美洲山毛榉和草灌、岩石、枯枝。部署其他物种时，`mountSeedthreeCover` 的 `assetBase` 可指向对应 SeedThree 版本的完整贴图库。

解析 GLB 后调用 `tagSeedthreePrimitives(gltf)`。复制为 `InstancedMesh` 时传递 `source.userData.seedthreePrimitive`。挂载模型后用 `resolveSeedthreeBindings(assetRoot, input, { modelId, versionId })` 取得绑定和诊断，按 `prioritizeSeedthreeBindings(bindings, camera)` 顺序对每个绑定调用 `mountSeedthreeCover({ mesh, config, scene, renderer })`。根配置 `enabled=false` 时跳过种植。覆盖返回 `update(camera, sunFrame)`、`setTreeShadow(policy)`、`stats()` 和 `dispose()`。每个可见帧先更新地形和相机，再更新覆盖并绘制。绑定替换、模型退出和视口销毁时释放旧覆盖。

对使用着色器弯曲的地形，`terrainBend` 回调在启用时返回 `{ x, z, radius }`，停用时返回 `null`。中心和半径与 `createFormalTerrain` 相同，采样在三角形顶点应用同一弯曲，再插值得到地表高度与法线。每个视口可独立提供 `wind()` 和 `sunLight`；使用完整旧环境结构时，`registerSceneEnvironment(renderer, scene, { zone, resolved: { config } })` 返回该视口的注销函数。阴影策略沿用近环投射、近中环接收，随宿主灯光开关更新。

`stats().firstDrawMs` 的 near、mid、far、element 分别记录首个含有效实例行的颜色绘制完成时间，单位是从挂载起的毫秒数；尚未发生时为 null。远卡资产以 farCards 的实际质量为准。

`stats().farBytes` 是该 renderer 已保留和在途的旧远卡纹理字节，`outerBytes` 记录更远环。兼容卡、近中树桶、元素、材质和帧缓冲另占显存。节能、均衡预算分别为 16、64 MiB，更远环预算为 128 MiB；同一纹理在两个独立 WebGL 上下文会分别上传。多格使用同一个 renderer 时共享其预算和该 renderer 最近登记的调色配置。种植、流送和资源来源见[视口适配器](../../frontend/src/scene-runtime/seedthree/viewport.ts)及 [SeedThree 版本](../../vendor/seedthree/VERSION)。

正式场景可与资产插件一起部署。需要线路查询或解析按桩号锚定的摆放时，同时装配主插件的线路快照。需要运维预设时，装配环境插件和主插件的预设管理入口。以下配置片段假设 WebServer 已在当前 profile 装配。

```yaml
- insert:
    - id: tunnel-core
      name: dsh-tunnel-view
      config:
        modules:
          assets: false
          formal: false
        lineSnapshotFiles:
          - /path/to/line-snapshot.json
        formalScene:
          environmentBindingsFile: /path/to/formal/environment.json
    - id: tunnel-assets
      name: dsh-tunnel-view/assets
      config:
        dataDir: /path/to/management
    - id: tunnel-formal-scene
      name: dsh-tunnel-view/formal-scene
      config:
        environmentBindingsFile: /path/to/formal/environment.json
        spaceBindingsFile: /path/to/formal/spaces.json
```

把原主插件的 `management` 字段内容移到资产条目，原 `formalScene` 的空间与环境绑定路径填进正式场景条目。停用正式场景时，主插件内配置同一环境绑定文件供只读引用检查。正式场景复用原空间和预设绑定数据，正式容器页和大屏地址保持兼容。环境和验证可用各自条目按需加入。

## 装配与依赖约定

以下规则参考协枢 V2 的 `dc55333` 提交，按本仓的线路、资产和场景职责落地。 [插件开发约定](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/dsh-plugins.md) · [模块依赖约束](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/architecture.md#模块依赖约束)

1. **确定装配需求。** 需要由 profile 独立选择、替换或启停的能力才提供独立插件入口。算法、投影、共享 DTO 和显示函数放在普通模块。新增独立 bundle 须核对公开导出、`files`、patch、稳定插件 ID 与适用的宿主及 peer 版本。
2. **明确事实归属和方向。** 优先扩展拥有该事实的模块或服务。跨插件通过公开契约和 Cordis 服务协作。必需服务在入口声明，选配服务在请求时检查是否存在并保留可验证的降级。前端从受保护的 HTTP 接口取数；纯线路算法接收显式数据，由外层读取文件与宿主服务。
3. **由所有者释放资源。** 插件用 `ctx.effect` 托管路由和连接的释放。停用时结束自己持有的注册及连接，宿主监听由 WebServer 管理。
4. **验收实际装配。** `npm run check:architecture` 检查当前服务端源码的静态导入链，覆盖主入口到环境实现、环境或验证入口到主插件适配器、正式场景到资产存储或验证实现、纯线路规则到外部依赖，已纳入 `npm test`。动态拼接导入、资源释放与配置行为通过评审及宿主行为验证。变更生命周期时核对装配、停用和重新装配，变更页面时验证实际访问路径。[依赖检查](../../scripts/check-architecture.mjs) · [入口测试](../../test/plugin.test.js) · [可选服务生命周期](../../test/scene-verification.test.js)
