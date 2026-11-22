# 技术债

## 植被风场

状态为延期，移出当前环境预设迁移批次。环境预设保留原始风场开关、强度和速度。

旧 SeedThree 使用植被顶点或实例携带的风权重驱动树干、叶片及草地。导出 GLB 不包含这套顶点动画。旧运行时在单视口的同步绘制和烘焙期间应用风参数，结束后恢复原值。 [旧风场实现](../tunnel-view-dsh/vendor/seedthree/src/core/wind.js) · [旧视口风场作用域](../tunnel-view-dsh/frontend/src/scene-runtime/seedthree/wind-scope.ts)

恢复时先准备带风权重的植被样本和配套材质，再接入环境预设。验收在固定镜头下比较开关、强度和速度，核对解绑后停止形变，以及两个视口采用各自配置。现有拱圈夹具可继续用于环境回归。
