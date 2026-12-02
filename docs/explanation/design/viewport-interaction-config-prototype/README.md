# 视口交互配置原型

本目录保留源自 Issue #63 B3 Open Design 原型的样式和派生 HTML，使用合成数据。原型以 `frontend-design` 生成，设计系统为 `linear-app`，作为插件详情「配置项」表单的视觉底稿。

[原型 HTML](viewport-interaction-config.html) · [样式](viewport-interaction-config.css) · [Open Design 对话](http://127.0.0.1:7456/projects/dsh-viewport-interaction-issue63/conversations/488e0ca5-6231-4f31-af2b-ac5d3371c96f)

项目为 `dsh-viewport-interaction-issue63`，初始规划 run 为 `41172c07-645f-45f5-a122-6fbcbe846914`，初始实现 run 为 `de24b6eb-dd66-4c08-90f9-62bc71506e0a`，按实际配置契约修正的 run 为 `4c4a1995-4add-4dcd-b60c-2335da9d9775`。可在 `790d005` 核对 #63 原稿。#86 T5 从该 HTML 移除了容器覆盖表单，当前原型用于对照实例参数编辑器。

| 版本与文件 | SHA-256 |
| --- | --- |
| #63 原稿 `viewport-interaction-config.html` | `8af2f7d3093f91c8c8ade56c1044ea44a913de9cc5b205754a245941c3b497af` |
| #86 T5 派生 `viewport-interaction-config.html` | `ea854bd55e7c931d4a7b894bcf63d1e12122381686396e41ad350018b8bcf7be` |
| 共用 `viewport-interaction-config.css` | `b555f6292a3caea2fa337d7ca34feb7e6fb54b506dd7f4ce5e8d5630686ba52a` |

运行 `npm run test:e2e:packed -- 13-viewport-interaction`，在 1440×900 和 390×844 比较原型和实际工作台的布局与业务流程。
