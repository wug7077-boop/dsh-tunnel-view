# 插件管理原型

本目录记录工作台插件管理页的视觉来源和与实际页面的对照方式。原型用合成插件数据，可直接打开 `plugin-manager.html`。原型的 HTML 和 CSS 由本机 Open Design `0.25.1` 的 `frontend-design` 生成，设计系统为 `linear-app`，配色和布局按 DSH 工作台调整。生成进程在写出两个文件后被终止，使用本仓 Playwright 对照原型与实际页面。 [原型 HTML](plugin-manager.html) · [原型 CSS](plugin-manager.css) · [Open Design 对话](http://127.0.0.1:7456/projects/dsh-tunnel-plugin-manager/conversations/06a20cb7-faf7-43c8-93d7-81ed7883d3ff)

实际页面沿用原型的持久化说明、四项统计、工具栏、三列到单列的卡片网格、状态色标和服务详情折叠。顶栏与窄屏导航复用现有工作台壳层。运行 `npm run test:e2e:smoke -- 02-workspace-shell` 在 1440×900 和 390×844 保存两边截图，并核对实际启停、导航和路由更新。 [实际页面](../../../../web/plugin-manager.html)
