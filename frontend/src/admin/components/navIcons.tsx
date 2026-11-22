/**
 * 壳层内联 SVG 图标集（admin-shell-home-01 U1 新增）。
 *
 * - path 逐字移植自设计稿 docs/归档/design/previews/admin-shell-home-redesign.html
 *   的 <defs><symbol> 集（2026-10-04），viewBox 统一 0 0 24 24，不改几何；
 * - 细线风格（stroke-width 1.7 / round cap+join / fill none / currentColor）以**属性**
 *   自带，不依赖全局 svg 选择器——避免波及域页面里的 antd / echarts SVG；
 * - 尺寸由消费侧 CSS 按上下文控制（如 .admin-nav-trigger svg { width:16px }），
 *   组件不设默认宽高。
 */
import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement>

/** 图标基座：aria-hidden（装饰性图形，可访问名由承载钮/链接提供）+ 细线描边属性 */
function IconBase({ children, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...rest}
    >
      {children}
    </svg>
  )
}

/** 工作台首项 */
export function IconHome(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m3 10 9-7 9 7v10H3zM9 20v-7h6v7" />
    </IconBase>
  )
}

/** 一级组「总览」 */
export function IconGrid(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3" y="3" width="7" height="7" rx="2" />
      <rect x="14" y="3" width="7" height="7" rx="2" />
      <rect x="3" y="14" width="7" height="7" rx="2" />
      <rect x="14" y="14" width="7" height="7" rx="2" />
    </IconBase>
  )
}

/** 立方体（资产/模型语义） */
export function IconCube(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m12 2 9 5v10l-9 5-9-5V7zm0 10L3 7m9 5 9-5m-9 5v10M7.5 4.5l9 5" />
    </IconBase>
  )
}

/** 工作室标志：与大屏定稿相同的双层菱形和实心核心。 */
export function IconAurora(props: IconProps) {
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false" {...props}>
      <path d="m24 4 20 20-20 20L4 24Z" stroke="currentColor" strokeWidth="1.5" />
      <path d="m24 13 11 11-11 11-11-11Z" stroke="currentColor" strokeWidth="1" opacity=".48" />
      <path d="m24 19 5 5-5 5-5-5Z" fill="currentColor" />
    </svg>
  )
}

/** 层叠（容器语义） */
export function IconLayers(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m12 3 10 6-10 6L2 9zM2 13l10 6 10-6M2 17l10 6 10-6" />
    </IconBase>
  )
}

/** 一级组「场景编排」（组织树） */
export function IconTree(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="9" y="2" width="6" height="5" rx="1" />
      <path d="M12 7v5M4 12h16M4 12v4m8-4v4m8-4v4" />
      <rect x="1" y="16" width="6" height="5" rx="1" />
      <rect x="9" y="16" width="6" height="5" rx="1" />
      <rect x="17" y="16" width="6" height="5" rx="1" />
    </IconBase>
  )
}

/** 实验皿（历史：预设定义层图标；admin-menu-restructure 收缩后无组消费，保留备用） */
export function IconFlask(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M9 3h6m-5 0v7L4 19a1 1 0 0 0 1 2h14a1 1 0 0 0 1-2l-6-9V3M7 15h10" />
    </IconBase>
  )
}

/** 一级组「视觉表现」（调色盘） */
export function IconPalette(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 3a9 9 0 1 0 0 18c2 0 3-1 2-3-1-2 1-3 3-3h2c4-2 2-12-7-12" />
      <circle cx="7" cy="10" r="1" />
      <circle cx="10" cy="7" r="1" />
      <circle cx="15" cy="7" r="1" />
      <circle cx="18" cy="10" r="1" />
    </IconBase>
  )
}

/** 一级组「运行与作业」+ 进入大屏（显示器） */
export function IconMonitor(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3" y="3" width="18" height="13" rx="2" />
      <path d="M12 16v5m-5 0h10" />
    </IconBase>
  )
}

/** 一级组「平台基础」（滑杆设置） */
export function IconSettings(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 5h16M4 12h16M4 19h16" />
      <circle cx="8" cy="5" r="2" />
      <circle cx="16" cy="12" r="2" />
      <circle cx="10" cy="19" r="2" />
    </IconBase>
  )
}

/** 一级组「视角与定位」（准星：相机视角 + 里程定位） */
export function IconCrosshair(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 2v4m0 12v4M2 12h4m12 0h4" />
      <circle cx="12" cy="12" r="1" />
    </IconBase>
  )
}

/** 一级组「AI 治理」（盾牌） */
export function IconShield(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6" />
    </IconBase>
  )
}

/** 一级组「帮助与说明」（翻开的书） */
export function IconBook(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 5v16M3 3c4 0 6 1 9 3 3-2 5-3 9-3v15c-4 0-6 1-9 3-3-2-5-3-9-3z" />
    </IconBase>
  )
}

/** 「数据与联动」（数据库；「资产」用 IconCube） */
export function IconDatabase(props: IconProps) {
  return (
    <IconBase {...props}>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" />
    </IconBase>
  )
}

/** 导航搜索 */
export function IconSearch(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 5 5" />
    </IconBase>
  )
}

/** 组触发钮展开箭头 / 面包屑分隔 */
export function IconChevron(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m9 5 7 7-7 7" />
    </IconBase>
  )
}

/** 折叠触发钮（三横线） */
export function IconMenu(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 5h16M4 12h16M4 19h16" />
    </IconBase>
  )
}

/** 动作后缀箭头（进入大屏 / 弹层入口） */
export function IconArrow(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 12h16m-6-6 6 6-6 6" />
    </IconBase>
  )
}

/** 抽屉关闭 */
export function IconClose(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m6 6 12 12M6 18 18 6" />
    </IconBase>
  )
}

/** 信息提示 */
export function IconInfo(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6m0-10h.01" />
    </IconBase>
  )
}

/** 复制链接（TD-050 顶栏动作） */
export function IconLink(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m10 14 4-4M9 17l-2 2a4 4 0 0 1-5-5l4-4a4 4 0 0 1 5 0m4-3 2-2a4 4 0 0 1 5 5l-4 4a4 4 0 0 1-5 0" />
    </IconBase>
  )
}

/** 刷新 */
export function IconRefresh(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2" />
    </IconBase>
  )
}

/** 时钟（最近访问语义备用） */
export function IconClock(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l4 2" />
    </IconBase>
  )
}

/** 勾选 */
export function IconCheck(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m5 12 5 5 9-10" />
    </IconBase>
  )
}

/** 上传 */
export function IconUpload(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 16V3m-5 5 5-5 5 5M4 15v6h16v-6" />
    </IconBase>
  )
}

/** 新增 */
export function IconPlus(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M12 4v16M4 12h16" />
    </IconBase>
  )
}

/** 无权限（锁定） */
export function IconLock(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
    </IconBase>
  )
}
