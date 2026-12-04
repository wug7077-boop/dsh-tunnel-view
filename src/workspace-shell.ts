import type { Context } from '@deepseek-ai/cordis'
import { workspaceShellService, type MenuGroupId, type WorkspaceContribution, type WorkspaceEnvironmentBadge,
  type WorkspaceMenuEntry, type WorkspaceShellService } from './workspace-shell-contract.js'

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]!)

// 分组、组名和是否在新标签页打开；组内菜单项按 order 排列。
const groups: readonly (readonly [MenuGroupId, string, boolean])[] = [
  ['line-engineering', '线路工程', false],
  ['scene-ops', '场景运维', false],
  ['asset-mgmt', '资源管理', false],
  ['system-mgmt', '系统管理', false],
  ['stage-screen', '可视化大屏', true],
]

function createShell(): WorkspaceShellService {
  const contributions: WorkspaceContribution[] = []
  let environmentBadge: WorkspaceEnvironmentBadge | null = null
  // 排序是稳定的，order 相同的菜单项保持登记先后，所以插件的装配次序不影响菜单顺序。
  const entries = (): WorkspaceMenuEntry[] => contributions.flatMap(contribution => contribution.entries)
    .sort((a, b) => groups.findIndex(([id]) => id === a.group) - groups.findIndex(([id]) => id === b.group) || a.order - b.order)
  const homePath = (currentPath?: string) => {
    const primary = contributions.find(row => row.primary)
    const owner = contributions.find(row => row.entries.some(entry => entry.path === currentPath))
    return (primary ?? owner ?? contributions[0])?.home ?? '/twin/admin'
  }
  const renderBadge = () => {
    if (!environmentBadge) return ''
    const toneClass = environmentBadge.tone === 'remote' ? 'warn' : environmentBadge.tone === 'local' ? 'ok' : ''
    const title = environmentBadge.title ? ` title="${escapeHtml(environmentBadge.title)}"` : ''
    return `<a id="admin-storage-badge" class="admin-storage-badge badge${toneClass ? ' ' + toneClass : ''}" data-storage-role="${escapeHtml(environmentBadge.tone)}" href="${escapeHtml(environmentBadge.href)}"${title}>${escapeHtml(environmentBadge.label)}</a>`
  }
  const renderMenu = (currentPath: string) => {
    const menu = groups.map(([id, title, newTab]) => {
      const links = entries().filter(entry => entry.group === id).map(entry =>
        `<a class="admin-menu-link" href="${entry.path}"${newTab ? ' target="_blank" rel="noopener"' : ''}${entry.path === currentPath ? ' aria-current="page"' : ''} data-control-kind="flat">${entry.title}</a>`).join('')
      return links ? `<section data-surface="group"><h2>${title}</h2>${links}</section>` : ''
    }).join('')
    return `<aside class="admin-sidebar" data-surface="group">
      <nav id="admin-menu" aria-label="管理菜单">${menu}</nav>
    </aside>`
  }
  return {
    register(contribution) {
      contributions.push(contribution)
      return () => {
        const index = contributions.indexOf(contribution)
        if (index >= 0) contributions.splice(index, 1)
      }
    },
    setEnvironmentBadge(badge) {
      environmentBadge = badge ? { ...badge } : null
    },
    getEnvironmentBadge: () => environmentBadge ? { ...environmentBadge } : null,
    renderMenu,
    renderChrome(currentPath, menuScript) {
      const badge = renderBadge()
      return `<header class="top admin-topbar" data-surface="layout">
      <a class="brand admin-brand" href="${homePath(currentPath)}"><b class="mark" aria-hidden="true">D</b><span><strong>DSH 隧道孪生</strong><small>数字孪生工作台</small></span></a>${badge ? '\n      ' + badge : ''}
      <button id="admin-menu-toggle" type="button" class="btn" data-control-kind="button" data-variant="secondary"
        aria-controls="admin-menu" aria-expanded="false">页面导航</button>
    </header>
    ${renderMenu(currentPath)}
    <script type="module" src="${menuScript}"></script>`
    },
    homePath,
    has: scope => contributions.some(row => row.scope === scope),
    hasPage: path => contributions.some(row => row.entries.some(entry => entry.path === path)),
  }
}

/** 取得根作用域共享的工作台壳层；先装配的插件建立登记表，之后的插件与它共用同一份。 */
export function ensureWorkspaceShell(ctx: Context): WorkspaceShellService {
  const root = ctx.root
  const existing = root.get(workspaceShellService)
  if (existing) return existing
  const shell = createShell()
  root.provide(workspaceShellService, shell)
  return shell
}
