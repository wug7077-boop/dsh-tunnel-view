# 线路里程标定可写域（mileage-config）与 Open Design 编辑页详细设计

> **本文回答什么问题**：为 [spec.md](./spec.md)（已确认 D1～D9 全部决策及 A 阶段 4 项工程硬约束核验）提供可直接落地的模块分层、表结构、HTTP 契约、数据源实时叠加策略、Open Design 原型与页面交互规格、测试与 E2E 验收方案。
>
> **状态**：定稿，随 `spec.md` 归档至 `main` 并作为独立 GitHub 工单的设计依据。

---

## 1. 架构定位与五层归属（严守 ADR 0003，与 #81 零冲突）

本功能**不新增独立 DSH 插件**，归属现有主插件 `dsh-tunnel-view` 的 **`L3:line` 线路域**：

```mermaid
flowchart LR
  subgraph L0["L0 纯领域规则"]
    M["src/mileage.ts\n推导公式 + 诊断四码 + 写面闭集校验"]
  end
  subgraph L2["L2 基础设施"]
    PS["src/plugin-storage.ts\nPG 独立表 + SQLite 双驱动"]
    WR["src/web-resource.ts\nregisterProtectedHandler / readInput"]
  end
  subgraph L3["L3:line 线路域（主插件内部）"]
    MS["src/mileage-config-store.ts（新增）\nmileage_calibrations 表 CRUD + CAS"]
    MC["src/mileage-config-http.ts（新增）\n/twin/api/mileage-config 读写与试算"]
    LS["src/line-snapshot.ts\n静态快照 + 数据库标定实时叠加"]
    LQ["src/linear-span-query.ts\n既有只读查询（零回归）"]
  end
  subgraph L4["L4 主入口"]
    IDX["src/index.ts\nConfig 接线 + ctx.effect 释放"]
  end
  subgraph Consumers["下游 4 条读链（实时热生效）"]
    C1["/twin/api/linear-spans"]
    C2["/twin/api/chainage"]
    C3["/twin/line-diagnostics"]
    C4["assets locateAnchor（桩号定位）"]
  end

  MS --> M
  MS --> PS
  MC --> M
  MC --> MS
  MC --> WR
  LS --> MS
  IDX --> MS
  IDX --> MC
  IDX --> LS
  LS --> LQ
  LS --> C1
  LS --> C2
  LS --> C3
  LS --> C4
```

### 1.1 五层归属与门禁登记清单

| 层级 | 文件 | 变更类型 | 职责说明 |
| --- | --- | --- | --- |
| **L0** | `src/mileage.ts` | 演进 | 新增纯校验 `validateMileageConfigWrite(raw)` 与 `parseMileageExpectRevision(raw)`：校验 6 字段闭集、拒绝未知键、有限数、非负 `mismatchMeters`、`calibration: null` 显式无标定。 |
| **L3:line** | `src/mileage-config-store.ts` | **新增** | 基于 `src/plugin-storage.ts` 建独立表 `mileage_calibrations`；支持按 `lineTagId` 读取、带 `expectRevision` CAS 写入与删除覆写（恢复快照默认）。须登记入 `scripts/checks/check-architecture.mjs` 的 `L3:line`。 |
| **L3:line** | `src/mileage-config-http.ts` | **新增** | 注册受保护前缀 `/twin/api/mileage-config`（`registerProtectedHandler`）：提供 `GET`、`PUT`、`DELETE` 及零落库草稿试算 `POST /twin/api/mileage-config/preview`。须登记入 `check-architecture.mjs` 的 `L3:line`。 |
| **L3:line** | `src/line-snapshot.ts` | 演进 | `loadLineSnapshots(files, mileageStore?)`：无 `mileageStore` 时保持 100% 同步返回；传入 `mileageStore` 时 `read(lineTagId)` / `list()` 实时读取数据库叠加并更新 `revision`（纳入叠加哈希）。 |
| **L3:line** | `src/linear-span-query.ts` | 保持兼容 | 保持 `GET /twin/api/mileage-calibration` 走 `registerProtectedResource` 零破坏，自动透出叠加后的生效标定与容差。 |
| **L4** | `src/index.ts` | 演进 | `Config` 新增 `mileageStorageConfigFile?: string`、`mileageStateFile?: string | null`；加载快照且未显式禁用写仓储时初始化 `mileageStore`，以 `ctx.effect` 托管关闭并注册 `/twin/api/mileage-config`。 |
| **前端** | `docs/explanation/design/mileage-calibration-prototype/**` | **新增** | Open Design 原型（HTML + CSS + README），作为页面视觉、结构与双尺寸验收底稿。 |
| **前端** | `web/mileage-calibration.html`、`web/mileage-calibration.js`、`web/mileage-calibration.css` | 重设计/新增 | 按原型重构 `/twin/mileage-calibration` 为桌面双栏（左编辑表单、右零落库试算预览与诊断变化）、窄屏纵向堆叠；保留 `#calibration-line`、单份 `open-design.css` 与 `showCalibration` 代码锚点。 |
| **配置/测试** | `src/admin-pages.ts`（仅静态资产表加 `mileage-calibration.css`）、`test/mileage-config.test.js`（新增）、`e2e/specs/15-mileage-calibration.spec.mjs`（新增）、`docs/explanation/design/scripts-and-testing-panorama.html` | 同步 | 不改动任何左侧菜单结构与标题；同步 `test/legacy-bundle.test.js` 与 `e2e/specs/01-packed-assembly.spec.mjs` 的 `lineDomain` 路由表。 |

---

## 2. 双驱动存储表结构（PG 独立表 + SQLite 回退）

遵循 ADR 0003，复用 `src/plugin-storage.ts`（`connectPluginStorage`），严禁触碰 `tunnel_view.catalog` 或目录咨询锁（持续受 `test/storage-isolation.test.js` 守护）。

- **PostgreSQL 表名**：`tunnel_view.mileage_calibrations`（自动 `CREATE SCHEMA IF NOT EXISTS tunnel_view`）
- **SQLite 表名**：`mileage_calibrations`（默认文件路径 `${DSH_HOME}/data/mileage-calibration.sqlite`，单测支持 `:memory:`）

```sql
CREATE TABLE IF NOT EXISTS mileage_calibrations (
  line_tag_id INTEGER PRIMARY KEY,
  calibration TEXT,                             -- JSON 字符串（PG: JSONB）；NULL 表示显式「无标定」
  mismatch_meters DOUBLE PRECISION NOT NULL,    -- 非负有限数（诊断容差，米）
  revision INTEGER NOT NULL DEFAULT 1,          -- 服务端权威 CAS 修订号，从 1 开始单调递增
  updated_at TEXT NOT NULL
);
```

### 2.1 存储配置与只读降级规则

1. **配置解析**：
   - 若 `config.mileageStateFile === null`：显式关闭可写仓储（纯只读模式）；
   - 否则当配置了线路快照（`paths.length > 0`）时，调用 `connectPluginStorage({ storageConfigFile: config.mileageStorageConfigFile, stateFile: config.mileageStateFile ?? join(dshHome, 'data', 'mileage-calibration.sqlite') })`；
   - `ctx.effect(() => () => { void store.close() })` 托管释放连接。
2. **只读降级**：
   - 若未加载可写仓储（如 `mileageStateFile === null` 或进程外仅注入只读 `tunnelLineSnapshots`）：
     - `GET /twin/api/mileage-config?lineTagId=<id>` 仍返回 `200`（`editable: false`、`source: 'snapshot'`、`revision: 0`）；
     - `PUT` / `DELETE` 显式返回 `503`（提示「里程标定可写仓储未启用」）；
     - `POST /twin/api/mileage-config/preview` 仍可用（纯内存试算，零落库）。

### 2.2 数据源叠加与 `revision` 规则（`src/line-snapshot.ts`）

- **单参数兼容**：`loadLineSnapshots(files)` 不传第二参数时，维持同步 `read(id)` 与 `list()` 返回值，保证 `test/line-snapshot.test.js:34` 零回归。
- **叠加规则**（传入 `mileageStore` 时）：
  - `read(lineTagId)` 为异步，先查静态快照；不存在返回 `null`。
  - 查询 `mileageStore.get(lineTagId)`：
    - **无数据库行**：原样返回静态快照的 `projectionInput`（原 `mileage` 与原 64 位 SHA-256 `revision`）；
    - **有数据库行**：构造新对象副本，将 `mileage` 替换为 `{ calibration: row.calibration, thresholds: { mismatchMeters: row.mismatchMeters }, names: segmentNames }`，并将 `revision` 计算为 `sha256(baseRevision + ':mileage:' + row.revision + ':' + row.updatedAt)`，保证下游接口与缓存能感知标定修订变更。
  - `list()` 同样异步读取每条线路叠加后的 `projectionInput` 计算状态（`ready` / `mileage-unavailable` / `layout-conflict`），因此显式清空 `calibration: null` 后 `/twin/api/lines` 立即反映为 `mileage-unavailable`。
  - **绝不回写只读快照 JSON 原文件**。

---

## 3. HTTP 接口契约

### 3.1 原只读接口（100% 保持兼容）

- `GET /twin/api/mileage-calibration?lineTagId=<id>`（`registerProtectedResource`）
  - 响应体保持 `{ code: 0, message: "ok", data: { lineTagId, calibration, thresholds } }`；
  - 底层消费 `tunnelLineSnapshots.read(lineTagId)`，因此自动读取叠加后的最新生效标定。

### 3.2 新增读写与试算前缀 `/twin/api/mileage-config`（`registerProtectedHandler`，`kind: 'prefix'`）

所有接口均带 `auth: 'required'`、`Cache-Control: no-store`、统一 `{ code, data, message }` 信封；写接口强制经 `readInput` 校验同源（跨源 403）与 `application/json`（非 JSON 415）。

#### ① `GET /twin/api/mileage-config?lineTagId=<id>`
读取指定线路的权威标定状态与快照基线摘要：
```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "lineTagId": 6035,
    "lineName": "右线",
    "editable": true,
    "source": "store",
    "revision": 2,
    "updatedAt": "2026-12-02T08:10:00.000Z",
    "calibration": {
      "axis": "z",
      "originAxisValue": 0,
      "originChainage": 6700,
      "increasesToward": "negative",
      "source": "surveyed",
      "revision": "as-built-2026-12"
    },
    "thresholds": { "mismatchMeters": 1 },
    "available": true,
    "snapshotBaseline": {
      "calibration": { "...": "..." },
      "thresholds": { "mismatchMeters": 1 }
    },
    "diagnostics": []
  }
}
```
- **无数据库覆写行时**：`source: "snapshot"`、`revision: 0`、`updatedAt: null`，`calibration`/`thresholds` 取自只读快照。
- **显式清空或快照亦无标定时**：`calibration: null`、`available: false`，`diagnostics` 返回 `[{ code: "mileage-source-absent", message: "..." }]`。
- 异常码：非法 `lineTagId` → `400`；未知线路 → `404`；线路数据源未接入 → `503`。

#### ② `PUT /twin/api/mileage-config?lineTagId=<id>`
保存指定线路的新标定（或显式清空 `calibration: null`）：
- 请求体（**严格闭集，拒绝未知键**）：
  ```json
  {
    "expectRevision": 0,
    "calibration": {
      "axis": "z",
      "originAxisValue": 0,
      "originChainage": 6700,
      "increasesToward": "negative",
      "source": "surveyed",
      "revision": "survey-2026-12"
    },
    "thresholds": { "mismatchMeters": 1 }
  }
  ```
- 校验规则（全部集中在 L0 `src/mileage.ts`）：
  - 顶层仅允许 `expectRevision`、`calibration`、`thresholds`；
  - `expectRevision` 必须为非负安全整数（`0` 要求当前无数据库行，`> 0` 精确匹配当前行 `revision`）；不接受字符串/布尔强转；
  - `calibration` 为 `null` 或含精确 6 键的对象（`axis ∈ {'x','y','z'}`、`increasesToward ∈ {'positive','negative'}`、`source ∈ {'design','as-built','surveyed','derived-arc'}`、`originAxisValue`/`originChainage` 为有限数、`revision` 为非空字符串）；
  - `thresholds` 必填且仅含 `mismatchMeters`（有限非负数）。
- 状态码：成功 `200`（返回与 `GET` 同结构的最新视图，新 `revision = expectRevision + 1`）；校验失败 `400`（零落库）；跨源 `403`；未知线路 `404`；`expectRevision` 不匹配 `409`（返回当前服务端最新视图或 `currentRevision` 便于前端提示）；无写仓储 `503`。

#### ③ `DELETE /twin/api/mileage-config?lineTagId=<id>`
撤销该线路的数据库覆写，恢复只读快照基线：
- 请求体：`{ "expectRevision": 2 }`（必须为正整数且匹配当前行 `revision`；当前无数据库覆写行时返回 `409` 提示「当前已使用只读快照基线」）。
- 成功后删除数据库行，返回 `200` 与恢复后的快照基线视图（`source: "snapshot"`, `revision: 0`）。

#### ④ `POST /twin/api/mileage-config/preview?lineTagId=<id>`
**零落库草稿试算**：
- 请求体：`{ "calibration": ... | null, "thresholds": { "mismatchMeters": ... } }`（复用同一套 L0 校验规则，不要求 `expectRevision`）。
- 服务端基于该线路快照段数据分别对**当前生效配置**与**草稿配置**运行 `projectLinearSpans`，返回对比摘要（零写入数据库）：
  - `currentSummary` vs `draftSummary`：状态（`ready` / `mileage-unavailable` / `layout-conflict`）、有效里程段数、诊断计数（`mismatchCount`、`gapCount`、`unparsedCount`、`absentCount`）、诊断明细前若干条；
  - `sampleSpans`：首段、中段、末段及发生偏差变化的前 10 段对比（`tagId`、`name`、`currentRange`、`draftRange`、`deltaMidMeters`）。

---

## 4. Open Design 原型与前端页面设计

### 4.1 原型留档与对照要求
- 按仓库 Open Design 规范，先产出原型并保留在 `docs/explanation/design/mileage-calibration-prototype/`：
  - `mileage-calibration.html`
  - `mileage-calibration.css`
  - `README.md`（记录原型来源、目标视口尺寸与核对命令）
- 沿用工作台白瓷设计系统（`web/open-design.css` + 独立样式 `web/mileage-calibration.css`），**不改动侧栏菜单项、顺序与标题「里程标定查看」**。
- 保留 `#calibration-line`（`select`）、单份 `open-design.css` 引用以及 `web/mileage-calibration.js#showCalibration` 符号锚点，确保 `scripts/verify/verify-open-design.mjs` 与 `test/plugin-manager.test.js` 全绿。

### 4.2 双栏交互布局规格（桌面 `1440×900` / 窄屏 `390×844`）
- **页头区**：面包屑、标题、副标题，右侧显示当前线路来源徽章（`数据库已保存 · rev N` / `只读快照基线` / `无有效标定`）及直达「段布局查看」「线路诊断」「桩号查询」的带参联查链接（`?lineTagId=<id>`）。
- **左栏（编辑主表单）**：
  1. 线路选择（`#calibration-line`）与未保存草稿切换提醒；
  2. 模式开关：**「启用里程标定」/「显式设为无标定」**（切换为无标定时折叠/禁用 6 项标定输入但保留容差必填）；
  3. 6 项标定控件：标定轴（`X/Y/Z`）、递增方向（正/负方向）、标定来源（设计/竣工/实测/推导弧长）、原点坐标（m）、起算桩号（m，旁注 `K8+005` 格式化回显）、标定版本号（`revision` 字符串）；
  4. 诊断容差：`mismatchMeters`（m）；
  5. 操作栏：**「试算预览」**、**「保存标定」**（主按钮，带 `expectRevision`）、**「恢复快照默认」**（仅 `source === 'store'` 时可点，需二次确认）；
  6. 冲突处理：收到 HTTP `409` 时在状态条高亮提示修订已变化、**保留当前表单草稿**，并提供「重新加载最新配置」按钮。
- **右栏（实时试算与影响预览）**：
  1. 生效态 vs 草稿态状态对比卡（`ready` / `mileage-unavailable`、偏差告警数、断链数、总段数）；
  2. 样本段桩号对比表（首段、中段、末段及偏差变化段：当前桩号区间 → 草稿桩号区间、中点偏移量）；
  3. 诊断明细列表（直接展示新旧 `mileage-mismatch` / `mileage-gap` / `mileage-source-absent` 变化）；
  4. 窄屏（`≤ 960px` / `390×844`）自动切换为单列纵向堆叠，无横向溢出、无按钮遮挡。

---

## 5. 验证与验收矩阵（AC1～AC4）

- **AC1（L0 校验与双驱动仓储隔离）**：
  - `test/mileage.test.js` 与新增 `test/mileage-config.test.js` 覆盖 6 字段闭集、未知键拒绝、非负 `mismatchMeters`、`calibration: null`、强制 `expectRevision` CAS（0→1→2 递增、旧版本 409、DELETE 恢复默认）、`:memory:` / 文件 SQLite 与模拟 PG 事务；
  - `test/storage-isolation.test.js`、`npm run check:architecture` 持续全绿。
- **AC2（HTTP 契约与 4 条下游读链实时联动）**：
  - 保留 `GET /twin/api/mileage-calibration` 零回归（`test/plugin.test.js` 全通）；
  - `PUT /twin/api/mileage-config` 保存竣工标定后，不重启进程，`/twin/api/linear-spans`、`/twin/api/chainage`、`/twin/api/mileage-calibration`、`/twin/api/lines` 以及 `assets` 的 `locateAnchor`（桩号锚点摆放）均实时按新标定计算；
  - 保存 `calibration: null` 后目录状态变为 `mileage-unavailable`、桩号查询返回 `422`；`DELETE` 恢复快照默认后全部恢复；
  - `POST /twin/api/mileage-config/preview` 零落库返回试算对比；跨源返回 `403`、非法参数 `400`、未知线路 `404`、无写仓储 `503`。
- **AC3（Open Design 原型对照与前端完整交互）**：
  - 保留原型 `docs/explanation/design/mileage-calibration-prototype/`；
  - 桌面（`1440×900`）与窄屏（`390×844`）对照原型与真实页面无溢出、无遮挡；
  - 新增独立实包 E2E `e2e/specs/15-mileage-calibration.spec.mjs` 验证完整链路：打开页面 → 修改标定与容差并试算预览 → 保存并刷新回读 → 跳转段布局/线路诊断确认新桩号生效 → 模拟并发 409 保留草稿 → 显式清空无标定 → 恢复快照默认 → 重启进程后持久化保持。
- **AC4（文档、门禁与全量回归）**：
  - 同步更新 `docs/reference/plugins.md`、`README.md`、`docs/reference/product-flows.json` / `product-flows.md`、`docs/explanation/design/scripts-and-testing-panorama.html`、`test/legacy-bundle.test.js`、`e2e/specs/01-packed-assembly.spec.mjs`；
  - `npm test`（含 `check:architecture`、`check:types`、`check:dead-modules`、`check:shared-sync`、`panorama-docs`、`product-flows`）与 `npm run test:e2e:packed -- 01-packed-assembly 02-workspace-shell 15-mileage-calibration` 全绿。
