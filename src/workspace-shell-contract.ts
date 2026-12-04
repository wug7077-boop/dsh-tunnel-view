export const workspaceShellService = 'tunnelWorkspaceShell'

export type MenuGroupId = 'line-engineering' | 'scene-ops' | 'asset-mgmt' | 'system-mgmt' | 'stage-screen'

/** 侧边栏里的一个菜单项。 */
export interface WorkspaceMenuEntry {
  group: MenuGroupId
  /** 组内排序，越小越靠前；相同时按登记先后。 */
  order: number
  path: string
  title: string
}

/** 一个插件向工作台登记的内容：它的首页和它提供的菜单项。 */
export interface WorkspaceContribution {
  /** 登记方标识，例如 line、verification；页面模板据此判断插件是否在线。 */
  scope: string
  /** 登记方的工作台首页。 */
  home: string
  /** 工作台的主入口：在线时各页面的“返回管理”都指向它的首页。 */
  primary?: boolean
  entries: WorkspaceMenuEntry[]
}

/** 顶栏环境标识徽章，用于提示当前连接的数据源角色与名称。 */
export interface WorkspaceEnvironmentBadge {
  label: string
  tone: 'local' | 'remote' | 'neutral'
  href: string
  title?: string
}

export interface WorkspaceShellService {
  /** 登记一个插件的菜单项，返回的函数用于撤销登记。 */
  register(contribution: WorkspaceContribution): () => void
  /** 设置或清除顶栏环境徽章（数据源管理插件使用）。 */
  setEnvironmentBadge(badge: WorkspaceEnvironmentBadge | null): void
  /** 读取当前顶栏环境徽章。 */
  getEnvironmentBadge(): WorkspaceEnvironmentBadge | null
  /** 顶栏、侧边栏和菜单开关脚本；`menuScript` 是当前页面取 workspace-menu.js 的地址。 */
  renderChrome(currentPath: string, menuScript: string): string
  /** 只有侧边栏，供沿用自带顶栏和菜单开关的页面使用。 */
  renderMenu(currentPath: string): string
  /** “返回管理”的目标：主入口在线时取它的首页，否则取 `currentPath` 所属插件的首页。 */
  homePath(currentPath?: string): string
  /** 指定的插件是否在线。 */
  has(scope: string): boolean
  /** 指定的页面是否已登记在当前工作台。 */
  hasPage(path: string): boolean
}

// 由先装配的插件在根作用域建立，全部插件共用同一份登记表；见 workspace-shell.ts 的 ensureWorkspaceShell。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelWorkspaceShell: WorkspaceShellService
  }
}
