# 脚本目录索引

本页回答「某个脚本放在哪一层、从哪个目录运行、移动或新增脚本时要同步哪些引用」。各脚本的参数以用法输出为准，专项说明见[大屏性能复跑](verify/verify-seedthree-performance.md)、[桥底远卡诊断](diagnostics/diagnose-vegetation-bridge.md)和 [README.md](../README.md) 的对应章节。

所有脚本都从仓库根目录调用，下表路径相对 `scripts/`。

| 目录 | 放什么 | 入口 |
| --- | --- | --- |
| `build/` | 把前端入口打包进 `dist/web`：视口内核 `build-viewport`、管理台 `build-management`、植被编辑器 `build-vegetation-admin`。 | `npm run build` |
| `checks/` | 架构门禁：五层依赖与插件目录联动 `check-architecture`、孤儿模块 `check-dead-modules`、双包共享源码同步 `check-shared-sync`。 | `npm run check:architecture`、`check:dead-modules`、`check:shared-sync`；`npm test` 全部执行 |
| `tools/` | 面向真实数据的导出、迁移、校验与资产压缩：线路快照 `export-line-snapshot`，植被导出 `export-vegetation` 与离线词表 `export-vegetation-vocabulary`，存量迁移 `migrate-legacy-storage`、对象校验 `verify-storage-objects` 与 GLB 体积体检/压缩 `optimize-glb`。 | `npm run snapshot:export`、`npm run vegetation:export`；其余 `node scripts/tools/<脚本>` |
| `verify/` | 专项验收，需要隔离 DSH 实例或浏览器。场景与页面复跑：`verify-scene`、`verify-scene-stage`、`verify-vegetation`、`verify-formal-scene`、`verify-formal-progressive`、`verify-management`、`verify-open-design`、`verify-container-spaces`。实包与隔离 profile：`verify-seedthree-packages*`、`verify-seedthree-profile-browser`、`verify-vegetation-admin*`、`verify-vegetation-leaf-tint*`、`verify-vegetation-legacy-reference`、`verify-vegetation-reference-repairs.py`。性能与桥底恢复：`verify-seedthree-performance*`、`verify-formal-bridge-*`。 | `npm run verify:scene`、`verify:scene-stage`、`verify:vegetation`；其余 `node scripts/verify/<脚本>` |
| `diagnostics/` | 离线诊断与对照：桥底 GPU、模型分组与着色 `diagnose-formal-bridge-*`、`compare-formal-bridge-shader`、`summarize-formal-bridge-shader.py`，远卡提交回放 `diagnose-vegetation-bridge`，植被画面对照 `compare-vegetation-reference.py`，隔离 profile 准备 `prepare-seedthree-profile.py`。 | `node scripts/diagnostics/<脚本>` 或 `python3 scripts/diagnostics/<脚本>` |
| `fixtures/` | `verify/` 与 `diagnostics/` 共用的夹具、配置和浏览器内探针：`bridge-*`、`seedthree-profile*`、`seedthree-variant-build.json`、`vegetation-admin-profile`、`vegetation-harness`、`vegetation-legacy-reference`。 | 不单独运行 |

## PostgreSQL 设备表升级

停止四个设备插件后，使用管理员或迁移角色的配置运行 `node scripts/tools/provision-device-tables.mjs --storage-config /absolute/path/storage-config.json --runtime-role dtv_runtime`。重复执行保留既有配置与绑定。脚本默认处理 `tunnel_view`，支持 `--schema`，连接配置从文件、`DSH_TUNNEL_STORAGE_CONFIG`、`DATABASE_URL`、`PG_CONNECTION_STRING` 或 PostgreSQL 标准 PG 环境变量读取。已有 schema 可由其所有者预配，数据库级 CREATE 仅在新建 schema 时需要。从旧版升级时也应重跑预配，以补齐有效绑定唯一索引与独立模拟台恢复源配置所用的 `sim_seed_imports.source_json` 列。脚本会核对两个绑定唯一索引的所属表、键列和启用谓词。同名索引定义冲突时，报告列出索引、所属表和修复原因，迁移角色可据此核对并处理后重跑。运行角色获得 schema USAGE、设备表 DML 和旧源表读取权限。预配后首次启动即可用运行账号完成行迁移。

## 路径约定

- 仓库内文件按脚本自身位置定位，用 `new URL('../..', import.meta.url)` 取仓库根。`build/` 是例外：入口与输出（`frontend/src/…`、`web/…`、`dist/web`）相对当前目录，所以必须在仓库根运行。
- 被其他脚本导入的库和探针（`*-lib.mjs`、`*-probe.mjs`、`*-cases.mjs` 等）与调用方同目录；跨目录引用写 `../verify/`、`../fixtures/`。

## 移动或新增脚本时

同步 `package.json` 的 `scripts` 与 `files`、`test/` 的导入和断言、`checks/check-architecture.mjs` 的 `whiteBox`，以及 [README.md](../README.md)、[插件约定](../docs/reference/plugins.md)、[产品流程索引](../docs/reference/product-flows.md) 和 [脚本与测试体系全景图](../docs/explanation/design/scripts-and-testing-panorama.html) 中的路径与 `#panorama-manifest` 清单。
