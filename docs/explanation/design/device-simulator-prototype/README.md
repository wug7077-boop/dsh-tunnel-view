# 设备模拟台交互底稿

直接打开 [device-simulator.html](device-simulator.html)。导航位置为「场景运维 → 设备模拟台」，实施路由为 `/twin/device-simulator`。页面以内嵌 CSS 和脚本演示单个模拟驱动的物理 I/O，刷新恢复合成数据。跨页链接使用同级归档目录。

## 操作与观察

1. 在 `tiandong-sim` 选择射流风机。改变转速、方向、运行反馈和质量，勾选自动波动。轴温的 RO 表示平台不能写入，现场模拟端仍可改变输出。
2. 执行应急排烟，风机转速变为 1450 rpm。批量故障置位已定义的故障信号，批量离线关闭设备并禁用下行。恢复正常后可以继续写点。
3. 切到空白的 `lab-sim`，新建设备并添加 boolean、number、enum、string 点位。枚举选项用逗号分隔，初值须属于选项；布尔初值用 true/false。删除点位或设备后核对目录计数。
4. 选择回执策略和延迟毫秒，再点「模拟下行指令」。选择一个 RW 点、输入值，核对受理时间、指令编号与执行回执。成功回执才改变设备输出；失败保留原值。延迟策略按设定时间执行；晚到先显示结果未知再记晚到执行；丢回执保持未知。

## 设计来源

Open Design MCP 通过 `prepare_feima_design_brief` 加载 `od:prototype:frontend-design`，按 [白瓷工作台样式](../../../../web/open-design.css) 生成离线底稿，用 `register_feima_design_artifact` 登记。集合为 `dsh-data-sources-simulator`，本页序号 1。见[原始登记清单](device-simulator.html.artifact.json)和[架构决策](../../../adr/0006-data-sources-and-flexible-point-binding.md)。

## 浏览器核对

2026-12-04 使用 Playwright 1.64.1 和 `/usr/bin/google-chrome` 157.0.8103.38，通过 file URL 在独立页面实测。每个尺寸均核对源切换、四种场景、在线开关、类型控件、质量切换、数值波动、四类点位新增、删除点位和设备、五种回执结果；窄屏另核抽屉开关。读取文档滚动宽度相对视口的正差值，监听 pageerror、控制台 error 与非 file 请求。

| 视口 | 核心流程 | 横向溢出 | 脚本/控制台错误 | 外部请求 |
| --- | --- | ---: | ---: | ---: |
| 1440×1000 | 通过 | 0 px | 0 | 0 |
| 390×844 | 通过 | 0 px | 0 | 0 |
| 320×844 | 通过 | 0 px | 0 | 0 |

核对截图保存在本次执行机的 `/tmp/design4p/device-simulator-{1440,390,320}.png`。实包对照与 4178 现场链路列入[实施验收项](../../../../.scratch/data-sources-and-device-simulator/spec.md)。
