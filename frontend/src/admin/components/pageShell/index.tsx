/**
 * 业务页面统一槽位组件（admin-shell-home-01 方案 §三 / U2）。
 *
 * 视觉权威 = docs/归档/design/previews/admin-shell-home-redesign.html
 * （数值照抄 .tmp/design-pretty.css 提取件）；卡片材质复用 kit `.base-card`，
 * 按钮与徽标复用 kit `.btn`/`.badge`，本套件只负责槽位结构与 `page-shell-*`
 * 作用域布局（pageShell.css）。供模型管理页 / 场景容器页（方案 §五 §六）
 * 与后续域页消费。
 *
 * 结构骨架（对齐设计稿 heading()/pageMetrics()/business-grid）：
 * AdminPageShell（page-heading + children）
 *   ├─ PageMetrics（page-metric 指标卡组）
 *   └─ BusinessGrid（business-grid 双栏）
 *        ├─ ListPanel（工具栏 / 表格滚动区 / 底部分页行）
 *        └─ DetailCard（eyebrow / detail-title / 徽标行 / property-grid /
 *           tag-list / feature-row / detail-actions 槽位组合）
 * 反馈件：EmptyState / NoticeBar / SkeletonBlock；原子件：SurfaceIcon /
 * SectionHead / PropertyGrid / TagList / FeatureRow / DetailActions /
 * ShellRule / ShellBadge（类名细节见 pageShell.css 头注）。
 */
import type { ReactNode } from 'react'
import './pageShell.css'
function deriveWorkspace(): string {
  return document.getElementById('management-root')?.dataset.group || '资产'
}

/** 语义色调（对齐设计稿 .surface-icon[data-tone] 矩阵，token 全部来自 kit） */
export type ShellTone = 'info' | 'success' | 'warning' | 'primary' | 'data' | 'neutral' | 'danger'

/** 拼接 class（跳过空值），避免引入额外依赖 */
function cls(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base
}

/* ── 语义图标底座（设计稿 .surface-icon：34px 色调底 + 线性图标）────────────── */

export interface SurfaceIconProps {
  /** 色调，默认 info
   *  @default 'info' */
  tone?: ShellTone
  /** 图标内容（建议 16px 线性图标；底座纯装饰，整体对读屏隐藏） */
  children?: ReactNode
  /** 追加类名 */
  className?: string
}

/** 语义图标底座（EmptyState / PageMetrics / 列表行共用；纯装饰 aria-hidden） */
export function SurfaceIcon({ tone = 'info', children, className }: SurfaceIconProps) {
  return (
    <span className={cls('page-shell-surface-icon', className)} data-tone={tone} aria-hidden="true">
      {children}
    </span>
  )
}

/* ── 页面外壳（设计稿 .content + .page-heading）────────────────────────────── */

export interface AdminPageShellProps {
  /** 页面主标题（渲染为 h1，页面内唯一） */
  title: ReactNode
  /** 页面描述（标题下 muted 段落，可省） */
  description?: ReactNode
  /** 页头动作槽（刷新 / 主操作按钮等；按钮请用 kit `.btn` 类） */
  actions?: ReactNode
  /** 页面内容（PageMetrics / NoticeBar / BusinessGrid 等按序排入） */
  children?: ReactNode
  /** 追加类名（挂在根 .page-shell 上） */
  className?: string
}

/** 业务页面统一外壳：page-heading（eyebrow + h1 + 描述 + 动作槽）+ children 容器。
 * eyebrow 组名由注册表按路由派生（唯一数据源），调用点不再传 workspace。 */
export function AdminPageShell({
  title,
  description,
  actions,
  children,
  className,
}: AdminPageShellProps) {
  return (
    <div className={cls('page-shell', className)} data-surface="layout">
      <header className="page-shell-heading">
        <div>
          <div className="page-shell-eyebrow">WORKSPACE / {deriveWorkspace()}</div>
          <h1>{title}</h1>
          {description ? <p className="page-shell-heading-description">{description}</p> : null}
        </div>
        {actions ? <div className="page-shell-heading-actions">{actions}</div> : null}
      </header>
      {children}
    </div>
  )
}

/* ── 指标卡组（设计稿 .page-metrics / .page-metric；4 列，≤1300px 收 2 列）──── */

export interface PageMetricItem {
  /** 指标名称（卡内 small） */
  label: ReactNode
  /** 指标值（卡内 strong；来源失败时由消费方显式传「—」，本组件不代为归零） */
  value: ReactNode
  /** 左侧语义图标（可省；省略时仅渲染文本块） */
  icon?: ReactNode
  /** 图标色调
   *  @default 'info' */
  tone?: ShellTone
}

export interface PageMetricsProps {
  /** 指标项列表 */
  items: PageMetricItem[]
  /** 追加类名 */
  className?: string
}

/** 指标卡组（每项 = surface-icon + 名称 + 大数字） */
export function PageMetrics({ items, className }: PageMetricsProps) {
  return (
    <div className={cls('page-shell-metrics', className)}>
      {items.map((item, index) => (
        <div key={index} className="page-shell-metric base-card">
          {item.icon ? <SurfaceIcon tone={item.tone}>{item.icon}</SurfaceIcon> : null}
          <div>
            <small>{item.label}</small>
            <strong>{item.value}</strong>
          </div>
        </div>
      ))}
    </div>
  )
}

/* ── 业务双栏（设计稿 .business-grid：minmax(0,1.7fr) + minmax(300px,1fr)）──── */

export interface BusinessGridProps {
  /** 左槽（默认放 ListPanel：列表 / 表格主体） */
  list: ReactNode
  /** 右槽（默认放 DetailCard：只读详情） */
  detail: ReactNode
  /** 追加类名 */
  className?: string
}

/** 业务双栏栅格：左宽右窄，≤1300px 折为单栏（槽位内容由消费方填充） */
export function BusinessGrid({ list, detail, className }: BusinessGridProps) {
  return (
    <div className={cls('page-shell-grid', className)}>
      {list}
      {detail}
    </div>
  )
}

/* ── 列表面板（设计稿 .list-panel：工具栏 + 表格滚动区 + 底部分页行）────────── */

export interface ListPanelProps {
  /** 面板语义名（渲染为 section 的 aria-label，如「模型列表」） */
  label?: string
  /** 工具栏槽（搜索框 / 筛选 / 重置等；搜索框用 `.page-shell-search-field` 原子类） */
  toolbar?: ReactNode
  /** 底部行槽（匹配计数 + 分页行） */
  footer?: ReactNode
  /**
   * 内边距变体：`list` = 设计稿 .list-panel（紧凑，模型表格页用）；
   * `panel` = 设计稿 .panel（宽松，容器卡片列表页用）。
   * @default 'list'
   */
  variant?: 'list' | 'panel'
  /** 主体内容（表格滚动区 / 空态等，容器类由内容自带） */
  children?: ReactNode
  /** 追加类名 */
  className?: string
}

/** 列表面板：工具栏 / 表格滚动区 / 底部分页行的语义容器（材质 = kit base-card） */
export function ListPanel({
  label,
  toolbar,
  footer,
  variant = 'list',
  children,
  className,
}: ListPanelProps) {
  const surface = variant === 'panel' ? 'page-shell-panel' : 'page-shell-list-panel'
  return (
    <section aria-label={label} className={cls(cls(surface, 'base-card'), className)}>
      {toolbar ? <div className="page-shell-toolbar">{toolbar}</div> : null}
      {children}
      {footer ? <div className="page-shell-list-bottom">{footer}</div> : null}
    </section>
  )
}

/* ── 详情卡（设计稿 .detail-card：eyebrow / detail-title + 槽位组合）────────── */

export interface DetailCardProps {
  /** 卡片语义名（渲染为 aside 的 aria-label，如「模型详情」） */
  label?: string
  /** 眉标（卡内缩小一档，如「ASSET DETAIL」「SCENE CONTAINER」） */
  eyebrow?: ReactNode
  /** 详情标题（detail-title） */
  title?: ReactNode
  /** 卡内容（徽标行 / property-grid / tag-list / feature-row / detail-actions 等组合） */
  children?: ReactNode
  /** 追加类名 */
  className?: string
}

/** 详情卡：只读详情的槽位容器（材质 = kit base-card；内部原子件见下方导出） */
export function DetailCard({ label, eyebrow, title, children, className }: DetailCardProps) {
  return (
    <aside
      aria-label={label}
      className={cls(cls('page-shell-detail-card', 'base-card'), className)}
    >
      {eyebrow ? <div className="page-shell-eyebrow">{eyebrow}</div> : null}
      {title ? <div className="page-shell-detail-title">{title}</div> : null}
      {children}
    </aside>
  )
}

/* ── 槽位原子件（设计稿 .section-head / .property-grid / .tag-list /
      .feature-row / .detail-actions / .rule / .badge）────────────────────────── */

export interface SectionHeadProps {
  /** 小节标题 */
  title: ReactNode
  /** 右侧随行内容（text-link 链接 / 计数 small 等） */
  trailing?: ReactNode
  /** 标题级别：页面区块用 h2、详情卡内用 h3（避免语义跳级，按语境显式选择）
   *  @default 'h3' */
  as?: 'h2' | 'h3'
  /** 追加类名 */
  className?: string
}

/** 小节头（设计稿 .section-head：标题 + 右侧随行槽） */
export function SectionHead({ title, trailing, as: Heading = 'h3', className }: SectionHeadProps) {
  return (
    <div className={cls('page-shell-section-head', className)}>
      <Heading>{title}</Heading>
      {trailing}
    </div>
  )
}

export interface PropertyItem {
  /** 属性名（dt） */
  label: ReactNode
  /** 属性值（dd；长标识靠 CSS overflow-wrap 折行） */
  value: ReactNode
}

export interface PropertyGridProps {
  /** 属性键值对（两列 dl） */
  items: PropertyItem[]
  /** 追加类名 */
  className?: string
}

/** 属性网格（设计稿 .property-grid：两列 dl；≤1300px 详情卡内展为 4 列） */
export function PropertyGrid({ items, className }: PropertyGridProps) {
  return (
    <dl className={cls('page-shell-property-grid', className)}>
      {items.map((item, index) => (
        <div key={index}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

export interface TagListProps {
  /** 徽标序列（一般为若干 ShellBadge） */
  children: ReactNode
  /** 追加类名 */
  className?: string
}

/** 标签组容器（设计稿 .tag-list：flex 折行） */
export function TagList({ children, className }: TagListProps) {
  return <div className={cls('page-shell-tag-list', className)}>{children}</div>
}

export interface FeatureRowProps {
  /** 功能名（左侧 muted span） */
  label: ReactNode
  /** 绑定值（右侧 strong） */
  value: ReactNode
  /** 追加类名 */
  className?: string
}

/** 功能绑定键值行（设计稿 .feature-row：label + value 两端对齐） */
export function FeatureRow({ label, value, className }: FeatureRowProps) {
  return (
    <div className={cls('page-shell-feature-row', className)}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

export interface DetailActionsProps {
  /** 动作按钮组（主操作用 kit `.btn[data-variant=primary]`） */
  children: ReactNode
  /** 追加类名 */
  className?: string
}

/** 详情动作组（设计稿 .detail-actions：纵向栅格，按钮全宽居中） */
export function DetailActions({ children, className }: DetailActionsProps) {
  return <div className={cls('page-shell-detail-actions', className)}>{children}</div>
}

export interface ShellRuleProps {
  /** 追加类名 */
  className?: string
}

/** 分割线（设计稿 .rule：1px 上下留白隔断） */
export function ShellRule({ className }: ShellRuleProps) {
  return <div className={cls('page-shell-rule', className)} />
}

export interface ShellBadgeProps {
  /** 徽标色调（复用 kit .badge 底 + pageShell 语义色覆盖）
   *  @default 'neutral' */
  tone?: ShellTone
  /** 徽标内容 */
  children: ReactNode
  /** 追加类名 */
  className?: string
}

/** 语义徽标（kit .badge 复用 + data-tone 语义色；发布状态 / 类型标注用） */
export function ShellBadge({ tone = 'neutral', children, className }: ShellBadgeProps) {
  return (
    <span className={cls(cls('badge', 'page-shell-badge'), className)} data-tone={tone}>
      {children}
    </span>
  )
}

/* ── 空态（设计稿 .empty-state：44px surface-icon + 标题 + 描述 + 动作）──────── */

export interface EmptyStateProps {
  /** 空态图标（放入 44px surface-icon 底座；可省） */
  icon?: ReactNode
  /** 图标色调
   *  @default 'info' */
  tone?: ShellTone
  /** 空态标题（h2） */
  title: ReactNode
  /** 空态描述 */
  description?: ReactNode
  /** 动作槽（清除筛选 / 前往入口等按钮） */
  children?: ReactNode
  /** 追加类名 */
  className?: string
}

/** 空态：区分「无数据」/「无匹配」等语境由文案表达，不伪造数据 */
export function EmptyState({
  icon,
  tone = 'info',
  title,
  description,
  children,
  className,
}: EmptyStateProps) {
  return (
    <div className={cls('page-shell-empty-state', className)}>
      {icon ? <SurfaceIcon tone={tone}>{icon}</SurfaceIcon> : null}
      <h2>{title}</h2>
      {description ? <p>{description}</p> : null}
      {children}
    </div>
  )
}

/* ── 提示条（设计稿 .notice：warning / info 双 tone）────────────────────────── */

/** 默认图标 = 设计稿 icon-info symbol（圆 + i）；kit 无全局 svg 描边默认，属性自带 */
const NOTICE_DEFAULT_ICON = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.7}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v6m0-10h.01" />
  </svg>
)

export interface NoticeBarProps {
  /** 提示语气：warning = 部分来源不可读等需注意的缺口；info = 一般说明
   *  @default 'info' */
  tone?: 'warning' | 'info'
  /** 自定义图标（默认 info 圆形图标；传 null 可隐藏） */
  icon?: ReactNode
  /** 提示文案 */
  children: ReactNode
  /** 追加类名 */
  className?: string
}

/** 提示条（warning 用 role=alert 即时播报，info 用 role=status） */
export function NoticeBar({ tone = 'info', icon, children, className }: NoticeBarProps) {
  return (
    <div
      className={cls('page-shell-notice', className)}
      data-tone={tone}
      role={tone === 'warning' ? 'alert' : 'status'}
    >
      {icon === undefined ? NOTICE_DEFAULT_ICON : icon}
      <span>{children}</span>
    </div>
  )
}

/* ── 骨架占位（设计稿 .skeleton-line / .skeleton-card：--color-track）────────── */

export interface SkeletonBlockProps {
  /** 形态：line = 骨架条（可用 count 叠多根）；card = 骨架卡
   *  @default 'line' */
  variant?: 'line' | 'card'
  /** 骨架条数量（仅 line 生效，至少 1）
   *  @default 1 */
  count?: number
  /** 追加类名 */
  className?: string
}

/** 骨架占位（纯装饰，整体 aria-hidden；读取中不显示为 0 或空态） */
export function SkeletonBlock({ variant = 'line', count = 1, className }: SkeletonBlockProps) {
  if (variant === 'card') {
    return <div aria-hidden="true" className={cls('page-shell-skeleton-card', className)} />
  }
  const lines = Array.from({ length: Math.max(1, count) })
  return (
    <div aria-hidden="true" className={className}>
      {lines.map((_, index) => (
        <div key={index} className="page-shell-skeleton-line" />
      ))}
    </div>
  )
}
