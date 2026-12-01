# 插件管理详情四 Tab 解耦框架与视口交互插件（5 切片分阶段交付）

## 用户、场景与当前困难
旧仓 tunnel-view-dsh（基线 febf821b4）的点击选中、拾取过滤、选中颗粒度、双击聚焦及配置分散在 pick-strategy、scene-presentation.focus.maxDistance、usePickInteraction、focusScopeBridge、camera-focus.ts 与 cameraExecutor.ts 中。本仓 dsh-tunnel-view 已确立 L0~L4 五层单向依赖、工程对象层级（tunnel → line → segment → placement）、视口三层边界（viewport-core / scene-viewport / verification-viewport）以及独立插件管理（/twin/plugins）。为控制单次交付体量与评审风险，将整体目标拆为 5 个边界清晰、各自独立可验收的垂直切片（A1 → A2，B1 → B2，最终汇聚 B3），每切片合入后均保持仓库 100% 可构建、可测试、可实包验收。

## 产品目标
通过 5 个递进切片完成解耦落地：A1 插件详情 L1/L2 契约与后端聚合读面 → A2 插件管理卡片进详情四 Tab UI（Open Design 底稿 + 通用兜底）；B1 视口交互插件骨架、L1 纯规则、独立 SQLite 仓储与 REST API → B2 资产透传、正式视口扩展点与浏览器交互运行时（点击策略/三档颗粒度/500ms 双击平滑聚焦/默认装配）→ B3 视口交互插件接入专属四 Tab（精绘拓扑与功能图、Tab 3 唯一权威配置表单与热更新、Tab 4 调试与故障流闭环）。

## 调查边界
- 切片划分（5 个独立可验收工单）：A1（详情契约与后端聚合）→ A2（详情四 Tab 前端 UI）；B1（视口交互契约/规则/SQLite/API）→ B2（正式视口扩展与浏览器交互运行时）；B3（依赖 A2+B2，视口交互专属四 Tab、Tab 3 唯一权威表单与 Tab 4 调试闭环）。A1 与 B1 无代码耦合可独立推进。
- 解耦模式采用方案 B：dsh-tunnel-view/viewport-interaction 一体化持有配置存储/REST API/唯一权威配置表单模块/浏览器交互扩展模块，在 B2 就绪后加入主包默认 cordis.patch.yml；正式场景经 L1 契约按需动态加载，停用后大屏干净回退现有基础单击选中。
- 权威入口收敛：不在「场景运维」新增菜单入口，完全以「系统管理 → 插件管理 → 点击插件卡片 → Tab 3 配置项」为唯一权威配置入口，只用一套 API 与一套表单模块。
- 选中颗粒度收敛为 placement（摆放实例，默认）/ segment（工程段）/ tunnel（单体），直接复用现有 createFormalOutline(model, placementIds, camera) 与 tunnelEngineeringObjects，不做单 Mesh 级描边；待归属摆放无有效段/单体时如实回退 placement 档并上报 Tab 4。
- 拾取策略严格区分模式：skip（穿透跳过）跳过策略对象选中后方首个可选摆放，全命中策略返回空；block（完全阻断）最前方非装饰命中为策略对象时直接阻断返回空，不穿透背后物体；isDecorative=true 装饰实例天然不可拾取。
- 聚焦边界：鼠标双击聚焦采用旧仓 size-rule（clamp(sizeFactor * radius, minDistance, maxDistance) + 近侧抬升 >= minHeightAbove + 200ms 平滑过渡，拖动/滚轮/外部命令随时打断，后台页即时落位）；AI/程序指令 operateFormalViewport('focus') 保持本仓既有即时贴边入镜核对不变。
- 大屏与调试边界：正式大屏保持纯净无浮窗（仅青色描边 + canvas.dataset）；插件调试轨迹（点击命中、过滤原因、颗粒度回退、双击聚焦与打断）及故障信息经轻量同源上报写入服务端内存环形缓冲（最近 200 条，重启清空，不膨胀 SQLite），在插件详情 Tab 4 统一查看、按级别筛选与清空。
- 无旧库数据迁移，使用干净默认值；不迁旧仓已退役 focus.distance、target-locator 轴向纵深取景参数及 decorationConfig.selectionPopup 浮窗域。
- 严守 ADR 0003 五层单向依赖（L3 禁止横向互引）、视口三层纯净性（viewport-core 与 verification-viewport 零业务侵入）、存储隔离红线（独立 SQLite stateFile + revision 乐观锁 409，绝不碰 tunnel_view.catalog）。
- 前端新增/重设计页面（A2 详情四 Tab 框架、B3 Tab 3 权威配置表单）按 AGENTS.md 先经 Open Design 生成底稿并做同尺寸对照；每切片同步更新受影响的 package.json、cordis.patch.yml、check-architecture.mjs、plugin-manager-catalog.ts、docs/reference/plugins.md 与全景图 #panorama-manifest。

## 关键例子
- 切片 A1 验收例：请求 GET /twin/api/plugins/:id/detail（涵盖运行中、未装配、已停用、等待依赖、启动失败 5 种状态），返回完整四 Tab 结构数据且脱敏敏感配置字段；已注册 L1 详情提供方的插件优先返回其定制段，注销后自动回退目录兜底；全程零同步 readFileSync。
- 切片 A2 验收例：在 /twin/plugins 点击任意状态插件卡片进入详情（点击启停按钮与摘要折叠不误触跳转）；切换四 Tab 顺畅，Tab 1/2 点击节点高亮上下游并支持新标签页查看大图，Tab 3 展示 Profile 配置与非运行态一键启用引导，Tab 4 展示通用故障诊断；1440×900 与 390×844 通过 Open Design 原型对照。
- 切片 B1 验收例：L1 纯规则单测覆盖 skip 穿透 / block 阻断 / 装饰实例过滤 / size-rule 距离夹紧 / 近侧抬升；插件热启停、SQLite 持久化、409 修订冲突、容器覆盖校验与 200 条内存环形调试缓冲淘汰全部单测通过。
- 切片 B2 验收例：实包浏览器大屏验证 skip 与 block 差异、装饰实例不可拾取、placement/segment/tunnel 三档选中与待归属回退、500ms 双击平滑聚焦与拖动/滚轮/tw_assembly_view 打断、插件停用后大屏干净回退基础单击且 tw_assembly_view 零回归，verification-viewport 产物零污染。
- 切片 B3 验收例：在插件管理点击 viewport-interaction 卡片，检视精绘 Tab 1/2 交互架构图；在 Tab 3 唯一权威表单修改模式/策略名单/颗粒度/双击参数/容器覆盖并保存，验证已打开大屏经 BroadcastChannel 原地热生效且保留镜头；大屏触发回退与双击后，在 Tab 4 查看调试轨迹、按级别筛选并一键清空。

## 澄清条目
### D0 · 已确认
拆分为 5 个小而独立的垂直切片工单（DAG：A1 → A2、B1 → B2、A2+B2 → B3），确保每次交付边界收敛、独立可测、可随时合入 main。
类型：product
影响调查边界：是

### D1 · 已确认
采用方案 B：新建独立可选插件 dsh-tunnel-view/viewport-interaction，一体化持有配置存储、API、唯一权威配置表单模块与浏览器交互扩展模块，在 B2 就绪后加入主包默认 cordis.patch.yml，正式场景按需动态加载，停用即卸载交互扩展并回退基础单击选中。
类型：product
影响调查边界：是

### D2 · 已确认
选中颗粒度按新仓工程对象模型收敛为 placement（摆放实例，默认）/ segment（工程段）/ tunnel（单体），待归属摆放无有效段或单体祖先时如实回退 placement 档。
类型：product
影响调查边界：是

### D3 · 已确认
不做旧库数据迁移，采用干净默认值（mode=skip、selectionGranularity=placement、enabled=true、doubleClickMs=500、sizeFactor=3、minDistance=10、maxDistance=500、fallbackDistance=100、minHeightAbove=3、transitionMs=200）。
类型：product
影响调查边界：是

### D4 · 已确认
插件管理（/twin/plugins）任意状态的卡片均支持点击进入插件详情，固定包含 4 个 Tab：Tab 1 交互式架构拓扑 HTML+SVG（叠加实时运行态）、Tab 2 交互式功能架构图 HTML+SVG（支持新标签页查看大图）、Tab 3 该插件的所有配置项、Tab 4 调试与故障诊断。
类型：product
影响调查边界：是

### D5 · 已确认
不在「场景运维」做独立菜单入口，完全以插件管理卡片 → 插件详情 Tab 3 为唯一权威入口，在 Tab 3 直接提供完整的查看与编辑保存表单（运行中态加载编辑，非运行态给出提示与一键启用引导），只用一套 API 与表单模块保持单一权威。
类型：product
影响调查边界：是

### D6 · 已确认
插件管理依据 pluginDirectory + 运行时 Fiber 脱敏配置与状态诊断，为全部已注册插件自动兜底生成通用四 Tab；viewport-interaction 在 B3 通过 L1 详情契约提供精绘专属四 Tab、权威可编辑配置表单与调试事件流。
类型：product
影响调查边界：是

### D7 · 已确认
viewport-interaction 支持全局默认配置与按正式容器可选覆盖（selectionGranularity、focusEnabled、maxDistance）。
类型：product
影响调查边界：否

### D8 · 已确认
拾取策略严格区分 skip（穿透跳过选中背后首个可选摆放）与 block（最前方非装饰命中为策略对象时直接阻断返回空，不穿透背后物体）；装饰实例天然跳过不可交互。
类型：product
影响调查边界：是

### D9 · 已确认
鼠标双击聚焦采用旧仓 size-rule（clamp(sizeFactor*r, minDistance, maxDistance) + 近侧抬升 >=3m + 200ms 平滑过渡，随时可打断）；AI/程序指令 operateFormalViewport('focus') 保持本仓既有即时贴边入镜核对语义不变。
类型：product
影响调查边界：是

### D10 · 已确认
正式大屏画面保持纯净无浮窗（仅青色描边 + canvas.dataset）；插件调试信息与故障信息经轻量同源上报进入服务端内存环形缓冲（最近 200 条，重启清空，不膨胀 SQLite），在插件详情 Tab 4 统一查看、按级别筛选与清空。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：将 5 个垂直切片（A1/A2/B1/B2/B3）按依赖发布为规范 GitHub Issues（可挂父 Wayfinder 地图 Issue）并进入协枢交付。
- 执行方式为只读。
- 权限：只读核对本仓架构门禁与 GitHub Issue 模板后发布工单
- 待查问题：
- 确认 5 个切片的划分粒度、依赖关系与各自验收标准是否合适

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
