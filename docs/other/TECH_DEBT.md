# 技术债

## 职责与维护时机

本文件是当前技术债的权威落点，只记已延期且未结档的项目。每项写明状态、恢复条件与验收依据。新增延期项、取得新证据或恢复条件变化时更新；恢复并验收后，在对应迁移批次或 GitHub Issue 留下提交与结果，再从本文件结档。落点与读序见 [文档治理](../document-governance.md)。

## 恩上大桥满载时的 GPU 设备丢失

AMD Renoir 使用 ANGLE/Vulkan，在正式入口装载 3,675 个摆放、六个植被面后，一次固定截图期间发生 `VK_ERROR_DEVICE_LOST`。设备丢失早于页面主动释放。用相同集成包从页面切换「恩上大桥」的独立复验完成了装配、五个非空面的远景绘制和全屏截图。触发条件仍待定位。

工单 #8 在相同 AMD 设备上串行复核了原生桥底。集成包在 3,673/3,675 时丢失上下文，独立包到达 3,675/3,675 并完成五个非空面的远层绘制，随后经历丢失、恢复和再次丢失。独立包的最终截图只有背景。两端设备丢失均早于主动卸载。相同两端的作业三屏均能装配和主动释放。[工单 8 复跑记录](../../scripts/verify-seedthree-performance.md#未过滤的桥底与作业三屏)

复核时保留原范围与 45° 镜头，对齐截图、驱动报错、上下文丢失或恢复，以及首次恢复绘制的时间。恢复条件为同一镜头下取得可重复的完整满载截图，并在主动离页前保持有效上下文。[大屏性能说明](../../scripts/verify-seedthree-performance.md)

## 植被风场

正式大屏已把环境预设的风场开关、强度和速度接入各自视口的 SeedThree 植被材质。待验收项为实际植被的动态画面对照。

旧 SeedThree 使用植被顶点或实例携带的风权重驱动树干、叶片及草地。导出 GLB 不包含这套顶点动画。旧运行时在单视口的同步绘制和烘焙期间应用风参数，结束后恢复原值。 [旧风场实现](https://github.com/dongyeTOP/tunnel-view-dsh/blob/febf821b4fd16f0f3168cd770b911662d2f5b6cc/vendor/seedthree/src/core/wind.js) · [旧视口风场作用域](https://github.com/dongyeTOP/tunnel-view-dsh/blob/febf821b4fd16f0f3168cd770b911662d2f5b6cc/frontend/src/scene-runtime/seedthree/wind-scope.ts)

使用已启用植被的隔离验收配置，在固定镜头下比较风场开关、强度和速度，核对解绑后停止形变，并比较两个视口采用不同配置时的树叶与草地。

## 环境渲染效果 AO、MSAA 和 SPOM

状态为延期。三项均移出当前环境预设迁移和管理前端的前置清单，原始预设字段保留。旧 WebGL 视口只提示兼容性；旧 SeedThree 实现依赖对应的后处理或地形材质链。 [旧视口兼容提示](https://github.com/dongyeTOP/tunnel-view-dsh/blob/febf821b4fd16f0f3168cd770b911662d2f5b6cc/frontend/src/scene-runtime/components/SeedthreeEnvironment.tsx)

| 项目 | 恢复条件与验收 |
| --- | --- |
| AO 环境光遮蔽 | 准备稳定的深度输入与接触面样本，比较边角和接触阴影，核对解绑后恢复。 |
| MSAA 多重采样抗锯齿 | 确认视口或渲染目标支持的采样数及切换方式，用同视角的斜线和几何边缘对比采样效果。 |
| SPOM 视差与遮蔽材质 | 准备旧地形材质所需的纹理和高度数据，用斜视测试对比视差与遮蔽，并核对解绑后恢复原材质。 |
