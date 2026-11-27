# 架构约束与模块解耦收口详细设计草稿（Design）

> **本文回答什么问题**：为 [spec.md](./spec.md) 的 P0、P1、P2 三阶段提供精确到文件、接口签名、门禁规则与协枢任务卡边界的实施蓝图。

---

## 一、P0 详细设计：门禁止血与安全基线

### 1.1 `scripts/check-architecture.mjs` 解析引擎升级
- **现状缺陷**：`moduleId()` 仅手写 8 个子路径映射 + `src/*.js -> .ts` 替换，对 `frontend/src` 无后缀导入及 `@shared/*`、`@admin/*`、`legacy/*` 全部失效。
- **改造方案**：
  1. 引入辅助解析器，基于 `ts.resolveModuleName` + 显式别名映射表（读取 `tsconfig.json` / `tsconfig.frontend.json` 与 `esbuild` alias）解析全部 `.ts` / `.tsx` / `.js` / `.jsx` / `index.*` 目标。
  2. 将扫描范围扩展至 `src/`、`web/`、`frontend/src/`、`packages/dsh-seedthree-renderer/src/`、`test/`、`scripts/`。
  3. 补齐 `vegetation-plugin.ts` 与 `image-adjustments-plugin.ts` 的双向边界规则，以及跨包黑盒规则：
     - 禁止主仓任何模块（含 `test/`、`scripts/`）导入匹配 `/^packages\/dsh-seedthree-renderer\/src\//` 的路径。
     - 禁止 `frontend/src/admin/domains/<A>` 静态跨导入 `frontend/src/admin/domains/<B>` 的内部实现（只能经 `@shared`）。

### 1.2 跨包白盒测试迁出与归位
当前穿透 `packages/dsh-seedthree-renderer/src/` 的文件分类处理：
- **归属渲染包内部单元测试**（迁入 `packages/dsh-seedthree-renderer/test/` 并由 `npm --prefix packages/dsh-seedthree-renderer test` 执行）：
  - `test/seedthree-cover.test.js`
  - `test/seedthree-runtime.test.js`
  - `test/vegetation-leaf-tint.test.js`
- **归属跨包集成/性能/验收脚本**（改为消费 `packages/dsh-seedthree-renderer/dist/public/renderer.js` 产物或通过渲染包公开 `exports` 声明的只读契约）：
  - `test/seedthree-three-peer.test.js`（已消费 `dist/public/renderer.js`，保留）
  - `scripts/verify-vegetation*.mjs`、`scripts/diagnose-vegetation-bridge.mjs`（按是否需要白盒诊断，将其迁至 `packages/dsh-seedthree-renderer/scripts/` 或通过公开产物调用）

### 1.3 全栈 `tsc` 检查与孤儿文件清理
- 新增 `tsconfig.frontend.json`（`noEmit: true`，`jsx: "react-jsx"`，配置 `@shared/*`、`@admin/*`、`legacy/*` paths，覆盖 `frontend/src/**/*`）。
- 新增 `packages/dsh-seedthree-renderer/tsconfig.frontend.json`（`noEmit: true`，覆盖 `src/browser.ts` 与 `src/frontend/**/*`）。
- 清理 `frontend/` 下经 esbuild metafile 确认不可达的 62 个旧仓遗留文件（如 `frontend/dsh-plugin/`、`IsolationView/`、`shared/diagnostics/`、`shared/ws/`、未引用 `shared/types/*`）及渲染包内 4 个未引用文件。
- 新增 `scripts/check-dead-modules.mjs`（或并入 `check-architecture.mjs`）：收集所有构建入口的 esbuild `metafile.inputs`，若 `frontend/src` 或渲染包 `src/frontend` 出现未达文件则报错（允许少量显式白名单，如 `.d.ts`）。

### 1.4 按路径分桶写锁与异步静态资源
- `src/scene-config-write.ts`：
  ```ts
  const queues = new Map<string, Promise<unknown>>()
  export function serializeFileWrite<T>(filePath: string, write: () => Promise<T>): Promise<T> {
    const key = resolve(filePath)
    const prev = queues.get(key) ?? Promise.resolve()
    const next = prev.then(write)
    const settled = next.catch(() => undefined).finally(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    queues.set(key, settled)
    return next
  }
  ```
- `src/scene-environment-bindings.ts`：`save()` 内部强制包裹 `serializeFileWrite(file, ...)`。
- `src/vegetation-admin-pages.ts`：静态资产改为 `readFile`（`node:fs/promises`）异步读取或启动期一次性预加载内存缓存（配 ETag）。

### P0 拟建任务卡边界
- **允许路径**：`scripts/check-architecture.mjs`、`test/**`、`tsconfig*.json`、`package.json`、`frontend/**`、`packages/dsh-seedthree-renderer/**`、`src/scene-config-write.ts`、`src/scene-environment-bindings.ts`、`src/vegetation-admin-pages.ts`、`docs/reference/plugins.md`。
- **验证命令**：`npm test` + `npm --prefix packages/dsh-seedthree-renderer test`。

---

## 二、P1 详细设计：微内核壳层、契约强类型与配置外置

### 2.1 L1 公共契约与 Cordis 强类型化
1. 新建 `src/domain-error.ts`（L1）：导出 `HttpDomainError(status, message, code?)` 与 `asRecord(value)`，替代各插件对 `src/scene-baseline.ts` 中 `VerificationError`/`record` 的反向依赖（`scene-baseline.ts` 可短周期 re-export 兼容）。
2. 新建 `src/contracts/cordis-services.d.ts`（或各 `*-contract.ts` 内自声明 `declare module '@deepseek-ai/cordis'`），覆盖全部跨插件服务：
   - `tunnelLineSnapshots`
   - `tunnelSceneAssets`
   - `tunnelSceneEnvironment`
   - `tunnelSceneVegetation`
   - `tunnelImageAdjustments`
   - `tunnelSceneStageCatalog`
   - `tunnelFormalContainerDirectory`
   - `tunnelWorkspaceShell`
   - `seedThreeRenderer`
3. 统一 **新增 HTTP 接口信封约定**（写入 `docs/reference/plugins.md`）：
   - 成功：`{ code: 0, data, message: 'ok' }`
   - 失败：`{ code: <httpStatus>, data: null, message: '<中文可操作说明>' }`

### 2.2 微内核工作台壳层（`tunnelWorkspaceShell`）
取代 `src/admin-pages.ts` 与 `src/vegetation-admin-pages.ts` 的双轨硬编码：

```ts
export type MenuGroupId = 'line-engineering' | 'scene-ops' | 'asset-mgmt' | 'stage-screen'

export interface WorkspacePageContribution {
  id: string
  group: MenuGroupId
  order: number
  path: string
  title: string
  newTab?: boolean
  /** 仅注册导航入口（如带 query/hash 的快捷链接）时不注册 HTML 路由 */
  navOnly?: boolean
  renderHtml?: (shell: { renderChrome(currentPath: string): string; home: string }) => string
}

export interface WorkspaceShellService {
  register(contribution: WorkspacePageContribution): () => void
  renderChrome(currentPath: string): string
  homePath(): string
}
```
- **效果**：`line`、`assets`、`formal-scene`、`scene-verification`、`environment`、`vegetation`、`image-adjustments` 各自仅维护自己的页面与静态资源；新增任何新域（如设备管理）无需改动任何已有插件文件。

### 2.3 反向引用守卫协议（`ReferenceGuard`）
在 `SceneEnvironmentService`（`src/scene-environment-contract.ts`）中新增：
```ts
export interface PresetReference {
  kind: string
  id: string
  name: string
  enabled: boolean
  presetId: string | null
  revision: number
  editable: boolean
  href?: string
}

export interface PresetReferenceProvider {
  id: string
  listBindings(): Promise<PresetReference[]>
  saveBinding?(containerId: string, presetId: string | null, expectRevision: unknown): Promise<void>
}

export interface SceneEnvironmentService {
  // ...既有方法
  registerReferenceProvider(provider: PresetReferenceProvider): () => void
}
```
- 正式场景插件、验证插件各自在 `apply(ctx)` 中向 `environment` 服务注册 provider，卸载时经 `ctx.effect` 自动注销。
- `environment-preset-admin.ts` 不再直接导入 `formal-scene-directory` 或 `loadStageCatalog` 读其他插件的私有 JSON 文件；停用态离线引用检查改为可配置的只读 `offlineReferenceProviders` 插件选项。

### 2.4 主入口瘦身、项目数据外置与前端 ESM 化
- **主入口拆分**：新增导出 `./legacy-bundle`（`src/legacy-bundle-plugin.ts`）承载旧组合 Profile 兼容；`src/index.ts` 聚焦线路域与核心壳层；各插件入口在 `apply(ctx)` 顶部检查自身服务是否已在当前 `ctx` 注册，若重复装配立即抛错阻止冲突。
- **正式容器目录外置**：`formal-scene-plugin.ts` 接受显式 `catalogFile` 配置并向 Cordis 提供只读 `tunnelFormalContainerDirectory` 服务；`image-adjustments-plugin.ts` 通过该服务（或自身独立配置）读取容器列表，不再静态 `import ./formal-scene-directory.js`。
- **共享 Schema 单一真源**：在 `packages/dsh-scene-contracts`（私有工作区包，由 esbuild 打包进两端产物）或 `scripts/check-shared-sync.mjs` 强一致校验下统一 6 份共享配置/色彩模块。
- **植被编辑器 ESM 化**：`scripts/build-vegetation-admin.mjs` 改为 `format: 'esm'`，`frontend/src/admin/vegetation-editor.tsx` 改为导出 `mountVegetationEditor`、`vegetationEditorHelpers`，彻底删除 `window.vegEditor`。

### 2.5 L0～L4 默认拒绝白名单与文档沉淀
- 将 `scripts/check-architecture.mjs` 从黑名单模式升级为「按模块归属自动判定层级（L0/L1/L2/L3-pluginX/L4），未命中的跨层或跨插件导入一律报错」。
- 更新 `docs/reference/plugins.md` 并新建 `docs/adr/0003-architecture-and-decoupling-constraints.md`。

### P1 拟建任务卡切片（支持双切片推进）
- **切片 P1-A（后端壳层与契约）**：`src/domain-error.ts`、`src/*-contract.ts`、`src/workspace-shell.ts`、`src/index.ts`、`src/legacy-bundle-plugin.ts`、`src/environment-preset-admin.ts`、`src/*-plugin.ts`、`test/**`。负责 `AC4`、`AC5`、`AC6`。
- **切片 P1-B（前端 ESM、单一真源与白名单门禁）**：`scripts/build-vegetation-admin.mjs`、`scripts/check-architecture.mjs`、`web/vegetation-admin.*`、`frontend/src/admin/vegetation-editor.tsx`、共享 Schema 同步、`docs/reference/plugins.md`、`docs/adr/0003-*.md`。负责 `AC7`。

---

## 三、P2 详细设计：视口内核插件化与存储演进

### 3.1 `ViewportCore` + `ViewportExtension` 拆分
将 `web/scene-viewport.js`（当前 622 行，混杂正式地形/合批模型/森林/图像调整/验证逻辑）拆为：
- `web/viewport-core.js`（L2）：WebGLRenderer、PerspectiveCamera、OrbitControls、ResizeObserver、环境安装（灯光/阴影/雾/天空/云/底声）、WebGL context lost/restored 生命周期、主渲染循环与扩展钩子分发。
- 标准扩展接口：
  ```ts
  export interface ViewportExtension {
    name: string
    onInit?(ctx: ViewportRuntimeContext): void
    onModelMounted?(root: Object3D, meta: MountedModelMeta): void | Promise<void>
    canDraw?(): boolean
    beforeDraw?(frame: FrameContext): void
    render?(defaultRender: () => void): void
    afterDraw?(frame: FrameContext): void
    onEnvironmentChanged?(env: ResolvedEnvironment): void
    onContextLost?(): void
    onContextRestored?(): void
    dispose(): void
  }
  ```
- 独立扩展实现（按需装配进各自插件产物）：
  - `formal-scene`：`FormalTerrainExtension`、`FormalBatchModelsExtension`、`FormalVegetationExtension`、`FormalImageAdjustmentsExtension`
  - `scene-verification`：`VerificationReceiptExtension`
  - 未来扩展：`DeviceMarkerExtension`、`BoardOverlayExtension`

### 3.2 高频新域存储隔离规范（面向设备/状态/控制迁移）
为即将迁入的高频业务立下架构红线并落入 ADR 0003：
1. `tunnel_view.catalog`（单行 `id = 1` JSONB）冻结为仅服务于现有静态资产/空间目录，**严禁新增设备、测点、实时状态、联动规则、审计日志等新域字段**。
2. 每个新业务插件必须定义独立的 `Repository` 接口（置于本插件内）与独立物理表（`tunnel_view.<domain>_*`）及行级 `revision` 乐观锁，禁止复用全局 `pg_advisory_xact_lock(20261123, 4178)`。
3. SQLite/本地 JSON 仅用于轻量化单机 Profile 或只读快照，所有可写状态文件必须通过显式配置路径注入，禁止跨插件直连对方的数据库文件。

### P2 拟建任务卡边界
- **允许路径**：`web/viewport-core.js`、`web/scene-viewport.js`、`web/formal-*.js`、`web/scene-verification*.js`、`web/scene-image-adjustments.js`、`scripts/build-viewport.mjs`、`test/**`、`docs/adr/0003-*.md`、`docs/reference/plugins.md`。
- **验证命令**：`npm test` + `npm run verify:scene` + `npm run verify:scene-stage` + `verify-formal-scene.mjs`。
