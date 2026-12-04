# 数据源管理交互底稿

直接打开 [data-sources.html](data-sources.html)。菜单位置为「资源管理 → 数据源管理」，实施路由为 `/twin/data-sources`。3 个合成源有 7 台物理设备、18 个原始点位。驱动目录和绑定引用用于演示选点流程，刷新恢复初始台账。两个 HTML 各自持有合成快照。

## 操作与观察

1. 按在线、离线或驱动类型筛选，核对左侧台账和数量。选择 `tiandong-sim`，展开风机和 CO 传感器，查看点位键、原始类型、单位、读写属性、实时质量与业务实例引用。轴温与 CO 都可作为纯监测点位。「前往设备模拟台」打开同级目录的离线仿真页。
2. 打开 `tiandong-gw` 的编辑配置，修改名称、启停和 baseUrl。原凭据引用仅显示遮罩；改变协议、主机或端口时须重新输入引用才能保存。此原型仅检查是否提供引用，展示层不回显输入。
3. 编辑过程中点「模拟并发更新」，再保存旧修订。页面提示 409 并列出本地和最新修订，保留草稿；「载入最新修订」后重新核对、编辑、保存。停用源将显示离线，目录中最后的值显示 stale。
4. 点「新增数据源」，选择模拟源或平台网关源。网关须填写有效 HTTP(S) 地址与凭据引用，新建后等待连接。未发现设备时显示空目录。

## 设计来源

Open Design MCP 通过 `prepare_feima_design_brief` 加载 `od:prototype:frontend-design`，按 [白瓷工作台样式](../../../../web/open-design.css) 生成离线底稿，用 `register_feima_design_artifact` 登记。集合为 `dsh-data-sources-simulator`，本页序号 2。见[原始登记清单](data-sources.html.artifact.json)和[架构决策](../../../adr/0006-data-sources-and-flexible-point-binding.md)。

## 浏览器核对

2026-12-04 使用 Playwright 1.64.1 和 `/usr/bin/google-chrome` 157.0.8103.38，以 file URL 实测。每个尺寸均核对五种筛选、原始目录展开与引用、网关跨 origin 拦截、凭据遮罩、409 重读再保存、启停与新增网关、跳转模拟台；窄屏另核抽屉开关。读取文档滚动宽度相对视口的正差值，监听 pageerror、控制台 error 与非 file 请求。

| 视口 | 核心流程 | 横向溢出 | 脚本/控制台错误 | 外部请求 |
| --- | --- | ---: | ---: | ---: |
| 1440×1000 | 通过 | 0 px | 0 | 0 |
| 390×844 | 通过 | 0 px | 0 | 0 |
| 320×844 | 通过 | 0 px | 0 | 0 |

核对截图保存在本次执行机的 `/tmp/design4p/data-sources-{1440,390,320}.png`。实包对照与 4178 现场链路列入[实施验收项](../../../../.scratch/data-sources-and-device-simulator/spec.md)。
