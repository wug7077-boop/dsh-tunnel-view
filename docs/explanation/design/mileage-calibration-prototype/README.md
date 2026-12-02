# 里程标定编辑与试算原型

工单 #94 的页面面向线路工程人员。Open Design 的 `od:prototype:frontend-design` 通过 `prepare_feima_design_brief` 生成设计指引，按该指引制作 HTML、CSS，再由 `register_feima_design_artifact` 登记。来源、设计摘要和生成时间见[原型清单](mileage-calibration.html.artifact.json)。

用浏览器从工作树打开[原型](mileage-calibration.html)。原型引用仓库的白瓷样式，使用合成右线数据与精简导航，示范一次试算后的编辑表单、里程指标、样本段区间和诊断变化。正式页面使用工作台导航、已接入的线路、数据库覆写状态和服务端试算结果。

在仓库根目录运行 `npm run test:e2e:packed -- 15-mileage-calibration`。以 1440×900 检查编辑与预览左右并列，以 390×844 检查预览紧接编辑表单下方，同时核对两种尺寸下的文档宽度和操作按钮。
