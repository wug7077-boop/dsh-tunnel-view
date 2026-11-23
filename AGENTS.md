# dsh-tunnel-view

- 迁移任务读 [README](README.md) 中现行迁移规则。
- 改 DSH 插件入口、跨模块服务、路由或 profile 时，先读 [插件结构和开发约定](docs/plugins.md)，并运行 `npm run check:architecture`。
- 新建或重设计前端页面时，先用 Open Design 生成该页面的 HTML 和 CSS，再直接以产物为底稿接入正式接口和交互。保留原型来源，按相同窗口尺寸对照原型与实际页面，并验证受影响的业务流程。
