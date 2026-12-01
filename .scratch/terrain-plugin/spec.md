# 地形独立插件化与动态启停

## 用户、场景与当前困难
目前正式场景（全线纵览 scene-s0）中的地形模型体积大、占位大，且通过 catalog.json 的 legacyAssets/meshRefs 强行带入并阻塞首帧，影响其他模块开发与验收。同时地形与正式场景、资产管理、植被配置、森林渲染包和视口交互存在耦合。目标是将地形抽离为独立的 DSH 插件（dsh-tunnel-view/terrain），支持运行时动态启停，并逐项厘清所有关联插件与模块的边界。

## 产品目标
新增可动态启停的独立地形插件 dsh-tunnel-view/terrain：默认停用（验收地形时手动启用），地形 GLB 在插件内独立上传与持久化管理（首期支持 PostgreSQL + MinIO），无地形时正式场景自动按工程主体包围盒贴边聚焦（autoFrame），各关联插件保持清晰单向边界与优雅降级。

## 调查边界
- 插件默认停用：cordis.patch.yml 不默认装配 dsh-tunnel-view/terrain，在插件目录标记 bootstrap: true，支持通过插件管理页一键动态启停，或由专用验收 Profile 显式装配。
- 地形资产独立管理：不进入资产与空间管理（dsh-tunnel-view/assets），由地形插件独立负责 GLB 上传、版本、下载与元数据解析；assets 契约与实现彻底移除 meshPrefixes/terrainPattern。
- 管理入口收口：界面内置在「系统管理 → 插件管理 → 地形 → 插件配置项」Tab（经 tunnelPluginDetails 挂载），不新增一级侧栏菜单。
- 存储隔离红线：首期即支持 PostgreSQL（tunnel_view.terrain_* 独立表 + 行级 revision 乐观锁，严禁写入 tunnel_view.catalog 或复用其全局锁）与 MinIO 对象存储（独立前缀 terrain/），并兼容本地 SQLite + 本地文件目录回退；storageConfigFile 按插件 config → 环境变量/DSH_HOME 默认文件 → 本地降级三级解析。
- 网格与容器粒度：上传的地形 GLB 默认全部网格视为地形（meshPattern 为可选过滤项），支持按正式容器独立绑定与开关。
- 正式场景分轨与无地形取景：formal-scene 工程主体走 tunnelSceneAssets，地形走可选 tunnelTerrain；视口按需动态 import 地形扩展；无地形时强制 autoFrame 并在渐进加载期间（用户未动镜头前）自动补取景，视角下拉保留预设并默认选「主体自动取景」；大屏经 BroadcastChannel + 前台核对触发 requestScene 干净重载。
- 远距弯曲简化边界：弯曲圆心固定为世界坐标 (0,0,0)；仅对地形 Mesh 在 dist > bendStart 做顶点远距下弯与 fadeStart~fadeEnd 边缘淡出；非地形模型与实例模型对 dist > bendStart 做 Y 轴刚性位移；不照搬旧项目的高度滞回、模型/线框着色器侵入、阴影与聚焦补偿。
- 旧目录兼容防漏与数据零迁移：随包 catalog.json 清理地形项，loadFormalCatalog 将 terrainRules 设为可选，formal-scene 对外部旧 catalogFile 中 meshRefs 指向的地形 legacyAssets 自动过滤防漏；不做资产库历史地形自动删库或静默搬迁。
- 植被与森林渲染包边界：植被后台可选聚合 tunnelSceneAssets 与 tunnelTerrain，以 assetSource ('assets'|'terrain'，缺省 'assets') 彻底防 ID 碰撞；植被向 tunnelTerrain 注册删除反向守卫（切版本放行）；停用地形时大屏林带照常平直渲染、植被后台保留历史绑定仅禁地形预览；独立渲染包 dsh-seedthree-renderer 零改动（terrainBend 传 null）。
- 插件目录、视口交互与门禁收口：plugin-manager-catalog 登记 terrain（bootstrap: true）并在 formal-scene/vegetation 的 optional 中声明 tunnelTerrain；plugin-manager 启停 terrain 后广播 BroadcastChannel('tunnel-terrain')；viewport-interaction 运行时零改动仅更新详情图说明；同步更新架构检查、构建脚本、全景图、插件文档、单元测试与 E2E 闭环回归。

## 关键例子
- 默认态（地形插件未启用）：打开全线纵览 /twin/scene-overview，不加载地形 GLB，不加载弯曲着色器，直接加载工程主体并按主体包围盒 autoFrame 贴边聚焦；林带等普通模型上的植被正常按平直地表渲染。
- 验收地形态（在 /twin/plugins 手动启用地形插件）：在「插件管理 → 地形 → 插件配置项」Tab 上传地形 GLB 到 MinIO/PG，绑定至 scene-s0 并开启；全线纵览加载地形，dist > bendStart 的远景地形下弯并边缘淡出，远距工程模型/实例模型做 Y 轴刚性下移以贴合远景地面，近处主体与交互完全平直无畸变；植被配置页可识别「地形」来源并绑定山地植被。
- 动态停用态（在 /twin/plugins 停用地形插件）：仅提示正式场景与植被插件失去可选地形能力，不会卸载正式场景或植被插件；地形路由与服务释放，大屏经 BroadcastChannel/前台核对重载后恢复无地形与 autoFrame 状态，植被后台保留历史地形绑定快照不丢数据。
- 反例：停用地形插件后，即使外部 catalogFile 仍残留旧 meshRefs/legacyAssets，地形模型也不得经由资产管理漏出为普通模型，且不得触发「初始镜头未绘制模型三角面」错误。

## 澄清条目
### D1 · 已确认
默认装配与启停：默认停用（不写入默认 cordis.patch.yml），在插件目录设 bootstrap: true，验收地形时在插件管理页手动启用，验收后可随时停用。
类型：product
影响调查边界：是

### D2 · 已确认
地形资产归属：不放在资产管理（dsh-tunnel-view/assets）中，单独在地形插件中上传、管理版本、提供受保护下载并解析 GLB 网格信息。
类型：product
影响调查边界：是

### D3 · 已确认
配置界面入口：采用方案 B，内置在「系统管理 → 插件管理 → 地形 → 插件配置项」Tab（通过 tunnelPluginDetails.runtimeConfig.panelModuleUrl 挂载），不新增侧栏一级菜单。
类型：product
影响调查边界：是

### D4 · 已确认
存储架构：首期即支持 PostgreSQL（独立建表 tunnel_view.terrain_*，行级 revision 乐观锁）+ MinIO 对象存储（独立对象键前缀 terrain/），同时保留本地 SQLite + 本地目录作为无库/测试回退。
类型：product
影响调查边界：是

### D5 · 已确认
网格识别与容器绑定：上传的地形 GLB 默认全部网格视为地形（meshPattern 作为可选过滤项）；支持按正式容器独立绑定地形、位姿、弯曲参数与启停开关。
类型：product
影响调查边界：是

### D6 · 已确认
无地形默认取景：停用地形插件或当前容器未启用地形时，自动按工程主体包围盒贴边聚焦（autoFrame）。
类型：product
影响调查边界：是

### D7 · 已确认
地形与植被关系：地形模型仍需支持在「植被配置」页中绑定山地植被。
类型：product
影响调查边界：是

### D8 · 已确认
专题 1（地形弯曲与视口适配）：弯曲圆心固定为世界坐标 (0,0,0)；仅对地形 Mesh 做 dist > bendStart 的远距顶点下弯（y -= (dist - bendStart)^2 / (2 * radius)）与 fadeStart~fadeEnd 边缘淡出；非地形模型与实例模型（InstancedMesh）对 dist > bendStart 做 Y 轴刚性位移以贴合远景地面；砍掉旧项目的高度滞回、工程模型/线框着色器侵入、bendBox、聚焦二次重算、correctLanding 与 shadowTarget 改写。
类型：product
影响调查边界：是

### D9 · 已确认
专题 2（地形插件存储、上传与版本管理）：独立建表 tunnel_view.terrain_models / terrain_versions / terrain_container_bindings（行级 revision 乐观锁，绝不碰 tunnel_view.catalog）；MinIO 使用独立前缀 terrain/<uuid>.glb；单文件上传上限 1 GB（可配置）；storageConfigFile 按插件 config → 环境变量/DSH_HOME 默认文件 → 本地 SQLite/目录三级解析；共享 GLB 头解析下沉至 L2；允许自由切换地形版本（植被按新旧版本独立匹配，旧版本绑定保留），删除地形前拦截容器绑定与在线植被引用（409）。
类型：product
影响调查边界：是

### D10 · 已确认
专题 3（正式场景 formal-scene 对接与无地形 autoFrame）：GET /twin/api/formal-scene 分轨组装（主体走 tunnelSceneAssets，地形走可选 tunnelTerrain）；scene-viewport.js 仅在 slot.terrain 存在时动态 import 地形扩展；地形只扩大远裁剪球不计入主体 focusBounds；无地形时强制 autoFrame=true，多批次渐进加载期间（用户未手动操作镜头前）自动补调 frameBounds，顶部视角下拉保留预设并默认选「主体自动取景」；大屏经 BroadcastChannel('tunnel-terrain') + 前台可见态核对触发 requestScene 干净重载。
类型：product
影响调查边界：是

### D11 · 已确认
专题 4（资产管理 assets 解耦与清理）：从 scene-assets-contract 与 management/scene-assets 彻底剥离 meshPrefixes 与 terrainPattern，assets 与 terrain 双向零依赖；清理随包 fixtures/formal-scene/catalog.json 中的地形 meshRefs/legacyAssets/terrainRules；loadFormalCatalog 将 terrainRules 设为可选数组，formal-scene 自动过滤外部旧 catalogFile 中 meshRefs 指向的地形 legacyAssets 防漏；不自动删改或静默迁移存量资产库中的历史地形记录。
类型：product
影响调查边界：是

### D12 · 已确认
专题 5（植被插件 vegetation 与森林渲染包协作）：地形插件暴露 tunnelTerrain.listPublishedModels() 供植被插件可选聚合；植被契约与存储引入可选来源域 assetSource?: 'assets' | 'terrain'（缺省 'assets'，键为 ${assetSource}:${modelId}/${versionId}）彻底防止 ID 冲突并向后兼容；植被向 tunnelTerrain 注册删除反向守卫（409 拦截，切版本放行）；停用地形时正式大屏普通林带照常平直渲染，植被后台保留历史地形绑定快照仅禁地形预览与新建绑定；独立渲染包 dsh-seedthree-renderer 零改动（terrainBend 回调传 null）。
类型：product
影响调查边界：是

### D13 · 已确认
专题 6（视口交互、插件管理目录与测试/门禁收口）：plugin-manager-catalog 新增 terrain（bootstrap: true）并在 formal-scene/vegetation 的 optional 中声明 tunnelTerrain；plugin-manager 启停 terrain 后广播 BroadcastChannel('tunnel-terrain')；viewport-interaction 运行时零改动仅更新详情图旧文案；check-architecture 登记 L1/L2/L3:terrain 白名单与边界规则，package.json 导出 ./terrain 与 ./terrain-contract，build-viewport 独立打包地形扩展与配置面板；同步更新插件文档、两张全景图 HTML，新增 test/terrain.test.js 并适配 viewport-core.test.js、01/13 E2E 与 verify-formal-scene 闭环回归。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：D1~D13 全部产品与架构边界已确认并同步落盘至 spec.md 与 design.md，待用户确认是否直接建 GitHub 工单/进入交付或结项。
- 权限：只读当前仓库源码、配置与测试
- 待查问题：
- D1~D13 已全部确认，无待查事实阻塞项。

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
