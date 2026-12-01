# 插件管理四 Tab 原型

本目录记录插件详情页的 Open Design 来源和同尺寸对照方式。原型使用合成插件数据。在接入实际工作台前，由本机 Open Design 0.25.1 的 `frontend-design` 生成，设计系统为 `linear-app`，配色沿用工作台白瓷变量。归档的 HTML 和 CSS 可直接从同一目录打开预览。 [原型 HTML](plugin-detail.html) · [样式](plugin-detail.css) · [Open Design 对话](http://127.0.0.1:7456/projects/dsh-tunnel-plugin-detail-issue61/conversations/376c7741-29ef-43ba-8325-151512a4c3cd)

生成 run 为 `6dc07521-049c-4625-b0fa-0611f378e2b5`。原始产物 SHA-256 如下。

| 文件 | SHA-256 |
| --- | --- |
| `plugin-detail.html` | `e8dcbcb5dd194181a272e514a39d170ac7e842160fa61d0d3eb7c8bbba7c5944` |
| `plugin-detail.css` | `2ddfdc9f32a79cb975339a8977fff1e36ff0893c6597668d218c7913ef2e29ae` |

实际页面复用工作台导航和配色，在原型的四 Tab、画布与节点说明分栏及表格卡片中接入插件详情接口。图中节点数量、配置数据和事件随已装配插件变化。 [实际页面](../../../../web/plugin-manager.html) · [详情契约](../../../reference/plugins.md#插件详情契约)

运行 `npm run test:e2e:smoke -- 02-workspace-shell`。用例在 1440×900 和 390×844 分别测量并截图四个 Tab，核对配色、栏数、分区堆叠和横向溢出。报告与 `plugin-detail-open-design-*`、`plugin-detail-packed-*` 截图可在本轮 `e2e/artifacts/` 下回读。 [实包验证](../../../../e2e/README.md)
