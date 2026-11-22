/**
 * 分页分屏功能域共享类型（2026-09-03 分屏功能域；2026-09-23 改「页面编排」；
 * 与后端 twin-feature-split 对齐）。
 *
 * 配置 = 单例 Json：`{ page2LayoutId }`——「一键分页分屏」时**页面 2** 挂载的场景布局 id。
 * - `null` = 未配置（大屏按钮禁用并提示「未配置页面 2 布局」；不猜、不开空白页）；
 * - **页面 1 不在此配置**：页面 1 固定为独立纵览页（`?pane=overview`），其容器取
 *   「首次激活容器」配置（`/scene-containers/default`）。
 *
 * 旧「两物理槽位绑定容器」（`overviewContainerId` / `detailContainerId`）**已退役**：
 * 同窗口两槽分屏退役，字段全落点删除、不留兼容读取；库中旧 Json 由服务端读面归一为新形态。
 * 设计口径：docs/归档/plans/2026-09-23-two-page-three-pane-design.md §2.6。
 */
export interface SplitConfigRecord {
  /** 页面 2 使用的场景布局 id；null = 未配置（一键分页分屏按钮禁用） */
  page2LayoutId: string | null
}
