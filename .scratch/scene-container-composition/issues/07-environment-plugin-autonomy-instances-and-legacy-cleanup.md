# T7：环境插件（`environment`）自治化、逻辑实例改造与清理 `legacy-bundle` 寄生

- **Status**: Draft
- **Blocked by**: T2, T4（可与 T5、T6 并行）
- **Design Ref**: [spec.md](../spec.md)（D3、D4、D5、D6、D7）· [design.md §3, §4.2](../design.md)

## 目标与范围

将「环境预设」彻底改造为与画质/交互/地形 100% 同构的**独立自治「环境插件」**，并清理 `legacy-bundle` 中的寄生代码：
1. **环境插件路由与存储自治**：
   - `dsh-tunnel-view/environment` 新增可选 `webServer` 接入（无 `webServer` 时仅提供纯服务端解析，有 `webServer` 时自持管理 API、静态资源、302 重定向、插件配置面板与容器插槽）；
   - 新增 `src/environment-store.ts`（基于 T2 `plugin-storage.ts` 双驱动），建表 `environment_instances(id, name, is_default, config, revision)` 与 `environment_container_bindings(container_id, instance_id, enabled, revision)`；
   - 首次库空自动导入旧 `editableCatalogFile` / `catalogFile`（**原样保留原预设 UUID 作为 `instance.id`**）与历史 `formalScene.environmentBindingsFile`（或目录默认 `presetId`）；若未配置外置清单文件，可从随包默认环境预设种子初始化，使 `plugin-manager-catalog.ts` 支持 `bootstrap: true` 一键启用；
   - 保留 `registerReferenceProvider` 兼容验证场景 `scene-verification`（`stage`）对环境实例的删除引用保护，但正式容器引用直接查自身 `environment_container_bindings` 表；
2. **清理 `legacy-bundle` 与 `admin-pages` 寄宿**：
   - 移除 `src/legacy-bundle-plugin.ts` 中的 `registerAdminPages(ctx, 'environment')`、`registerEnvironmentPresetAdmin(ctx)` 及正式场景离线 `PresetReferenceProvider`；
   - 取消「场景运维 → 环境预设」左侧顶级菜单，原 `/twin/environment-presets` 改为 302 重定向至 `/twin/plugins?plugin=environment&tab=config`（透传 `?id=<instanceId>` 定位具体环境实例）；
3. **复用 `mountEnvironmentEditor` 与接入容器插槽**：
   - `environment` 接入 `tunnelPluginDetails`：宽幅左右分栏配置面板（左：环境实例列表/搜索/新建/复制/删除 + 孤儿清理；右：复用既有 ESM 组件 `mountEnvironmentEditor`、总览/详情与深浅主题预览、验证场景预览跳转、只读被引用容器清单，**无容器绑定写入控件**）；
   - 接入 `tunnelContainerConfig`：新增容器插槽面板 `web/environment/container-panel.js`（启用开关 + 环境实例下拉选择 + 摘要预览 + 跳转编辑链接），实现 `describeContainerBinding` 与 `cleanupContainerBinding`；
   - 修改被引用环境实例或换绑后通过 `BroadcastChannel('tunnel-environment')` 通知同源大屏原地热更新环境栈；
4. **构建与元数据同步**：更新 `scripts/build/`、`package.json`（`files`）、`src/plugin-manager-catalog.ts`（`multiInstance: true`、`bootstrap: true`）、`src/plugin-detail-diagram-specs.ts` 与 `scripts/checks/check-architecture.mjs`。

## 允许修改路径

- `src/scene-environment-plugin.ts`、`src/environment-store.ts`（新增）、`src/environment-preset-admin.ts`、`src/scene-environment-contract.ts`
- `src/legacy-bundle-plugin.ts`、`src/formal-scene-plugin.ts`（移除原正式环境绑定 `PresetReferenceProvider` 重复登记）、`src/admin-pages.ts`
- `src/plugin-manager-catalog.ts`、`src/plugin-detail-diagram-specs.ts`
- `web/environment/**`（内部配置面板 + 容器插槽面板，复用 `environment-editor.js`）、`web/environment-presets.*`（按需清理或收口）
- `scripts/build/build-viewport.mjs`、`scripts/checks/check-architecture.mjs`、`package.json`（仅 `files`）
- `test/preset-references.test.js`、`test/environment-editor.test.js`、`test/legacy-bundle.test.js`、`test/plugin-manager.test.js`、`test/workspace-shell.test.js`、`test/architecture.test.js`
- `docs/explanation/design/*prototype*/*.html`（同步原型导航栏移除「环境预设」链接）
- `scripts/verify/verify-open-design.mjs`
- `e2e/specs/01-packed-assembly.spec.mjs`、`e2e/specs/02-workspace-shell.spec.mjs`、`e2e/specs/03-environment-presets.spec.mjs`

## B 阶段取证硬约束（5 项必避陷阱）

1. **互斥标记迁移（高危）**：`src/index.ts:20` 与 `src/legacy-bundle-plugin.ts:76` 当前靠 `shell.has('environment')` 互检主插件与 `legacy-bundle` 互斥；本票清理环境寄宿时**必须改为独立的互斥标记/scope** 并同批更新 `test/legacy-bundle.test.js:151-155`，严禁让互斥守卫失效。
2. **`inject` 静态校验约束**：`check-architecture.mjs:339-347` 要求 `inject` 数组等于 catalog `required`；`src/scene-environment-plugin.ts` 须**保持不声明 `inject = ['webServer']`**，改用 `ctx.get('webServer', false)` / `ctx.inject(['webServer'], ...)` 可选接入。
3. **架构边界放宽红线**：放宽 `check-architecture.mjs:130-133` 允许 `environment` 引用 `environment-preset-admin`、`web-resource`、`plugin-storage` 时，**必须继续拒绝 `index.ts`、`formal-scene.ts`、`management/`**，以保护 `test/architecture.test.js:30-33`。
4. **保留内置验证预设**：`src/scene-environment-plugin.ts:195,276,312,325` 中的内置验证预设（`verify-shadow-off`、`near-linear-fog`、`clouds`、`sun-tint-*`）及 `dsh-sandbox` 比较开关**必须原样保留**，确保 `07-scene-verification.spec.mjs:120-146` 数值断言零回归。
5. **`bootstrap: true` 与锚点联动**：`environment` 开放 `bootstrap: true` 后同步更新 `test/plugin-manager.test.js:102`、`482-523` 锚点及 `01-packed-assembly`（302 断言）、`02-workspace-shell`、`verify-open-design.mjs`。

## 验收项（AC）

- **AC16（环境自治与零回归）**：`environment` 脱离 `legacy-bundle` 独立装配即可提供完整管理能力与一键启用；旧预设 UUID 与正式环境绑定无损导入数据库；验证场景 `scene-verification` 解析与删除引用守卫完全无回归。
- **AC17（对内/对外收口与热更新）**：侧栏不再出现「环境预设」，访问 `/twin/environment-presets?id=<uuid>` 302 跳转插件配置页并定位该实例；插件配置项复用 `mountEnvironmentEditor` 功能与原页对等且不含容器绑定写入控件；在 `/twin/scene-containers` 换绑环境实例或编辑已绑定实例后，同源大屏原地更新环境栈；`03-environment-presets.spec.mjs` 与 `legacy-bundle.test.js` 全通。

## 验证命令

- `npm test`
- `node --test test/preset-references.test.js test/environment-editor.test.js test/legacy-bundle.test.js`
- 针对性 E2E：`02-workspace-shell.spec.mjs`、`03-environment-presets.spec.mjs`、`07-scene-verification.spec.mjs`
