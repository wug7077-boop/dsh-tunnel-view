# 孪生单体双工作台 Open Design 原型

> **本文回答什么问题**：保留「孪生单体 → 单体总览」与「孪生单体 → 里程标定与校核」的定稿交互原型来源，供正式实现与双尺寸验收对照。

两页底稿由 Open Design 的 `od:prototype:frontend-design` 生成，并通过 1440×900 与 390×844 / 320px 巡检（0 错误、0 告警），随后精简归档至此目录（不含本地 `.open-design/` 配置与 `.checks/` 过程截图）：

- **单体总览**：[monomer-overview.html](monomer-overview.html) · [清单](monomer-overview.html.artifact.json)
- **里程标定与校核**：[mileage-calibration.html](mileage-calibration.html) · [清单](mileage-calibration.html.artifact.json)
- **共享样式与交互样本**：[twin-monomer.css](twin-monomer.css) · [twin-monomer-app.js](twin-monomer-app.js) · [合成样本数据](_shared/data.json)

设计要点：

1. 侧栏首组由「线路工程」重构为 **「孪生单体」**，下设 **「单体总览」** 与 **「里程标定与校核」** 两个工作台。
2. 仅加载已配置下属线路/通道的工程单体，未配置线路的单体（如尚未补齐线路的桥梁单体）暂忽略展示。
3. 全线分段按固定 100 m 大段切分（末节不足 100 m 按实际剩余长度），表格段名采用纯工程编码（如 `YK8_010-110`），大段支持展开查看最小颗粒 10 m 段（如 `YK8_010-020`）。
4. 单体、线路、百米区段、工程段及段内构件/设备均支持后台一键触发大屏实时聚焦联动。
