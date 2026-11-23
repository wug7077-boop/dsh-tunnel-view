# DSH 插件结构与开发约定

本仓发布一个 npm 包，提供四个隧道业务插件入口。每个插件由 DSH profile 装配，主插件内部的模块随主插件启停。本机验证 profile 另装配官方 WebServer 插件。验证基线使用 DSH `0.2.2-rc.1`。

| 层级 | 装配入口或代码位置 | 负责的能力与依赖 |
| --- | --- | --- |
| 宿主插件 | `@deepseek-ai/dsh-host-webserver` | 提供 `webServer`，管理监听生命周期。 |
| 主插件 | `dsh-tunnel-view` | 声明依赖 `webServer`，装配线路、资产、正式场景和管理页面。通过 Cordis 按需消费环境服务。[主入口](../src/index.ts) |
| 可选业务插件 | `dsh-tunnel-view/environment` | 管理环境预设、解析灯光与气氛、读取环境声，提供 `tunnelSceneEnvironment`。可在 profile 独立配置和停用。[环境入口](../src/scene-environment-plugin.ts) · [服务契约](../src/scene-environment-contract.ts) |
| 可选业务插件 | `dsh-tunnel-view/scene-verification` | 提供验证大屏、验证容器、运行记录和回执。依赖 `webServer`，按需使用环境服务。[验证入口](../src/scene-verification-plugin.ts) |
| 业务插件 | `dsh-tunnel-view/assets` | 管理元模型、模型、Mesh、空间和摆放，提供 `tunnelSceneAssets`。可在 profile 独立装配。[资产入口](../src/management-plugin.ts) |
| 普通包导出 | `dsh-tunnel-view/scene-assets-contract` | 提供空间目录和场景资产查询契约。 |
| 普通包导出 | `dsh-tunnel-view/environment-contract` | 提供环境服务名和接口类型，供提供方与消费方引用。 |

## 业务依赖

| 模块 | 输入和调用方向 |
| --- | --- |
| Admin 和浏览器场景 | 页面由对应插件注册受保护的 HTTP 路由。主插件和验证插件独立启停，共用视口与基础样式，导航按当前装配显示。[页面注册](../src/admin-pages.ts) · [视口](../web/scene-viewport.js) |
| 线路 | 由主插件提供 `tunnelLineSnapshots`，线路查询与空间定位读取同一份快照。桩号与段范围计算接收显式输入。[线路读取](../src/line-snapshot.ts) · [查询](../src/linear-span-query.ts) · [投影](../src/linear-span.ts) |
| 资产与空间 | 管理元模型、模型、版本、Mesh、空间节点和摆放实例。通过内部 `Catalog` 读写配置的目录和对象存储，空间定位复用线路快照。[资产入口](../src/management/index.ts) · [空间](../src/management/spaces.ts) · [存储](../src/management/storage.ts) |
| 正式与验证场景 | 正式大屏根据容器空间绑定，通过 `tunnelSceneAssets` 读取定位后的摆放和模型资源。验证大屏通过 `tunnelSceneStageCatalog` 读取布局和容器，验证运行固定基线并记录回执。两者可以消费环境服务。[正式场景](../src/formal-scene.ts) · [验证大屏](../src/scene-stage.ts) · [验证运行](../src/scene-verification.ts) |
| 环境预设管理 | 主插件注册页面和路由，通过环境服务读写预设，通过正式和验证目录办理容器绑定。验证插件停用时，可配置只读目录保护预设引用。[预设管理](../src/environment-preset-admin.ts) |

## 资产与空间装配

资产插件由 WebServer 托管，沿用原 `management` 配置字段和数据文件。可独立挂载其入口，此时配置直接填到新条目的 `config`。与主插件并用时将主插件的 `modules.assets` 设为 `false`，避免两次初始化存储和注册路由。链桩号定位按需读取主插件提供的线路快照。渲染消费者在同一读取请求里查询全部视口，资产插件负责发布版本、空间祖先、锚点和资源定位。

## 装配与依赖约定

以下规则参考协枢 V2 的 `dc55333` 提交，按本仓的线路、资产和场景职责落地。 [插件开发约定](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/dsh-plugins.md) · [模块依赖约束](https://github.com/wug7077-boop/xieshu-v2/blob/dc5533341c637d88db0586712c045d3d5b1f2dd9/docs/architecture.md#模块依赖约束)

1. **确定装配需求。** 需要由 profile 独立选择、替换或启停的能力才提供独立插件入口。算法、投影、共享 DTO 和显示函数放在普通模块。新增独立 bundle 须核对公开导出、`files`、patch、稳定插件 ID 与适用的宿主及 peer 版本。
2. **明确事实归属和方向。** 优先扩展拥有该事实的模块或服务。跨插件通过公开契约和 Cordis 服务协作。必需服务在入口声明，选配服务在请求时检查是否存在并保留可验证的降级。前端从受保护的 HTTP 接口取数；纯线路算法接收显式数据，由外层读取文件与宿主服务。
3. **由所有者释放资源。** 插件用 `ctx.effect` 托管路由和连接的释放。停用时结束自己持有的注册及连接，宿主监听由 WebServer 管理。
4. **验收实际装配。** `npm run check:architecture` 检查当前服务端源码的静态导入链，覆盖主入口到环境实现、环境或验证入口到主插件适配器、正式场景到验证实现、纯线路规则到外部依赖，已纳入 `npm test`。动态拼接导入、资源释放与配置行为通过评审及宿主行为验证。变更生命周期时核对装配、停用和重新装配，变更页面时验证实际访问路径。[依赖检查](../scripts/check-architecture.mjs) · [入口测试](../test/plugin.test.js) · [可选服务生命周期](../test/scene-verification.test.js)
