# 数据字典原型

本目录记录工作台数据字典页的视觉来源和与实际页面的对照方式。原型用合成字典数据，可直接打开 `dictionaries.html`。原型的 HTML 和 CSS 由本机 Open Design 的 `frontend-design` 技能生成，沿用工作台的白瓷配色、侧边栏分组与系统管理菜单位置。

实际页面沿用原型的「类别列表 + 条目表格」双栏、内置类别与内置条目的保护提示、停用说明、条目表格到窄屏卡片的转换，以及新增/编辑类别与条目的对话框。顶栏、侧边栏与窄屏抽屉复用工作台壳层。桌面按 1440×1000 对照，窄屏按 390×844 与 320×844 对照，三种尺寸均无横向溢出。运行 `npm run test:e2e:smoke -- 12-dictionaries` 保存两边截图并核对原型与实际页面。 [原型 HTML](dictionaries.html) · [原型 CSS](dictionaries.css) · [实际页面](../../../../web/dictionaries.html)
