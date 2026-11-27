import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { registerLegacyVegetationRoutes } from './vegetation-renderer.js'
import { registerProtectedResource } from './web-resource.js'

const pages = [
  { path: '/twin/line-query', file: 'line-query.html', title: '线路与桩号查询' },
  { path: '/twin/segment-layout', file: 'segment-layout.html', title: '段布局查看' },
  { path: '/twin/mileage-calibration', file: 'mileage-calibration.html', title: '里程标定查看' },
  { path: '/twin/line-diagnostics', file: 'line-diagnostics.html', title: '线路诊断' },
  { path: '/twin/scene-verification', file: 'scene-verification.html', title: '场景验证' },
  { path: '/twin/scene-stage', file: 'scene-stage.html', title: '场景大屏' },
  { path: '/twin/scene-overview', file: 'formal-scene.html', title: '全线大屏' },
  { path: '/twin/scene-triple', file: 'formal-scene.html', title: '作业三屏' },
  { path: '/twin/scene-containers', file: 'scene-containers.html', title: '场景容器' },
  { path: '/twin/environment-presets', file: 'environment-presets.html', title: '环境预设' },
  { path: '/twin/image-adjustments', file: 'image-adjustments.html', title: '图像调整' },
  { path: '/twin/vegetation-config', file: 'vegetation-admin.html', title: '植被配置' },
  { path: '/twin/meta-models', file: 'management.html', title: '元模型管理' },
  { path: '/twin/models', file: 'management.html', title: '模型管理' },
  { path: '/twin/tags', file: 'management.html', title: '空间与对象' },
] as const
const verificationPaths = new Set<string>(['/twin/scene-verification', '/twin/scene-stage'])
const formalPaths = new Set<string>(['/twin/scene-overview', '/twin/scene-triple', '/twin/scene-containers'])
const managementPaths = new Set<string>(['/twin/meta-models', '/twin/models', '/twin/tags'])
const adminScopes = {
  main: { service: 'tunnelMainAdmin', home: '/twin/admin', shared: '/twin/admin-assets/' },
  verification: { service: 'tunnelVerificationAdmin', home: '/twin/scene-verification', shared: '/twin/scene-verification/assets/' },
  formal: { service: 'tunnelFormalAdmin', home: '/twin/scene-containers', shared: '/twin/formal-scene/assets/' },
  assets: { service: 'tunnelAssetsAdmin', home: '/twin/meta-models', shared: '/twin/assets/static/' },
  vegetation: { service: 'tunnelVegetationAdmin', home: '/twin/vegetation-config', shared: '/twin/vegetation-config/' },
  imageAdjustments: { service: 'tunnelImageAdjustmentsAdmin', home: '/twin/image-adjustments', shared: '/twin/image-adjustments/assets/' },
} as const
type Scope = keyof typeof adminScopes

function pageScope(path: string): Scope {
  if (path === '/twin/image-adjustments') return 'imageAdjustments'
  if (path.split(/[?#]/, 1)[0] === '/twin/vegetation-config') return 'vegetation'
  if (verificationPaths.has(path)) return 'verification'
  if (formalPaths.has(path)) return 'formal'
  return managementPaths.has(path.split('#')[0]) ? 'assets' : 'main'
}
const assets = [
  ['/twin/line-query/line-query.js', 'line-query.js', 'application/javascript; charset=utf-8'],
  ['/twin/segment-layout/segment-layout.js', 'segment-layout.js', 'application/javascript; charset=utf-8'],
  ['/twin/mileage-calibration/mileage-calibration.js', 'mileage-calibration.js', 'application/javascript; charset=utf-8'],
  ['/twin/line-diagnostics/line-diagnostics.js', 'line-diagnostics.js', 'application/javascript; charset=utf-8'],
  ['/twin/scene-verification/scene-verification.js', 'scene-verification.js', 'application/javascript; charset=utf-8'],
  ['/twin/scene-verification/scene-verification.css', 'scene-verification.css', 'text/css; charset=utf-8'],
  ['/twin/scene-stage/scene-stage.js', 'scene-stage.js', 'application/javascript; charset=utf-8'],
  ['/twin/scene-stage/scene-stage.css', 'scene-stage.css', 'text/css; charset=utf-8'],
  ['/twin/formal-scene/formal-scene.js', 'formal-scene.js', 'application/javascript; charset=utf-8'],
  ['/twin/formal-scene/formal-image-settings.js', 'formal-image-settings.js', 'application/javascript; charset=utf-8'],
  ['/twin/formal-scene/formal-scene.css', 'formal-scene.css', 'text/css; charset=utf-8'],
  ['/twin/scene-containers/scene-containers.js', 'scene-containers.js', 'application/javascript; charset=utf-8'],
  ['/twin/scene-containers/scene-containers.css', 'scene-containers.css', 'text/css; charset=utf-8'],
  ['/twin/environment-presets/environment-presets.js', 'environment-presets.js', 'application/javascript; charset=utf-8'],
  ['/twin/environment-presets/environment-presets.css', 'environment-presets.css', 'text/css; charset=utf-8'],
  ['/twin/image-adjustments/assets/image-adjustments.js', 'image-adjustments.js', 'application/javascript; charset=utf-8'],
  ['/twin/image-adjustments/assets/image-adjustments.css', 'image-adjustments.css', 'text/css; charset=utf-8'],
  ['/twin/admin-assets/layout-csv.js', 'layout-csv.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/workspace-menu.js', 'workspace-menu.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/query.js', 'admin-query.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/management-shell.css', 'management-shell.css', 'text/css; charset=utf-8'],
  ['/twin/line-query/line-query.css', 'line-query.css', 'text/css; charset=utf-8'],
  ['/twin/admin-assets/open-design.css', 'open-design.css', 'text/css; charset=utf-8'],
] as const

const menuGroups = [
  { title: '线路工程', routes: ['/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics'] },
  { title: '场景运维', routes: ['/twin/scene-verification', '/twin/environment-presets', '/twin/image-adjustments', '/twin/scene-containers', '/twin/vegetation-config'] },
  { title: '资源管理', routes: ['/twin/meta-models', '/twin/models', '/twin/tags', '/twin/models#/mesh-manager', '/twin/vegetation-config?source=mesh'] },
  { title: '可视化大屏', newTab: true, routes: ['/twin/scene-stage', '/twin/scene-overview', '/twin/scene-triple'] },
]

function adminMenu(current: string, scopes: Set<Scope>, home: string): string {
  const menuScript = adminScopes[pageScope(current)].shared + 'workspace-menu.js'
  const groups = menuGroups.map(({ title, routes, newTab }) => {
    const target = newTab ? ' target="_blank" rel="noopener"' : ''
    const visible = routes.filter(path => scopes.has(pageScope(path)))
    if (!visible.length) return ''
    const links = visible.map(path => {
      const name = path === '/twin/vegetation-config?source=mesh' ? '网格绑定'
        : pages.find(page => page.path === path)?.title ?? '网格目录'
      return `<a class="admin-menu-link" href="${path}"${target}${path === current ? ' aria-current="page"' : ''} data-control-kind="flat">${name}</a>`
    }).join('')
    return `<section data-surface="group"><h2>${title}</h2>${links}</section>`
  }).join('')
  return `<header class="top admin-topbar" data-surface="layout">
      <a class="brand admin-brand" href="${home}"><b class="mark" aria-hidden="true">D</b><span><strong>DSH 隧道孪生</strong><small>数字孪生工作台</small></span></a>
      <button id="admin-menu-toggle" type="button" class="btn" data-control-kind="button" data-variant="secondary"
        aria-controls="admin-menu" aria-expanded="false">页面导航</button>
    </header>
    <aside class="admin-sidebar" data-surface="group">
      <nav id="admin-menu" aria-label="管理菜单">${groups}</nav>
    </aside>
    <script type="module" src="${menuScript}"></script>`
}

const sharedPaths = new Set([
  '/twin/admin-assets/workspace-menu.js', '/twin/admin-assets/open-design.css', '/twin/line-query/line-query.css',
])
const read = (file: string) => readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8')
const readBuilt = (file: string) => readFileSync(new URL('./web/' + file, import.meta.url), 'utf8')

function textRoute(ctx: Context, path: string, contentType: string, body: () => string) {
  return registerProtectedResource(ctx, path, async () => new Response(body(), {
    headers: { 'content-type': contentType, 'cache-control': 'no-store' },
  }))
}

export function registerAdminPages(ctx: Context, scope: Scope): void {
  const main = scope === 'main'
  const sharedPrefix = adminScopes[scope].shared
  ctx.provide(adminScopes[scope].service, true)
  if (scope === 'formal' || scope === 'verification') {
    for (const file of ['scene-viewport.js', 'three.module.min.js', 'three.core.min.js']) {
      const source = readBuilt(file)
      ctx.effect(() => textRoute(ctx, sharedPrefix + file, 'application/javascript; charset=utf-8', () => source))
    }
  }
  if (scope === 'formal') registerLegacyVegetationRoutes(ctx, sharedPrefix)
  if (main) {
    for (const path of ['/twin/admin', '/twin/admin/']) {
      ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(null, {
        status: 302,
        headers: { location: pages[0].path, 'cache-control': 'no-store' },
      })))
    }
  }
  const bundles = main ? ['environment-editor.js'] : scope === 'assets' ? ['management.js', 'management.css'] : []
  for (const file of bundles) {
    const body = readBuilt(file)
    const type = file.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8'
    ctx.effect(() => textRoute(ctx, '/twin/admin-assets/' + file, type, () => body))
  }
  for (const page of pages) {
    if (pageScope(page.path) !== scope) continue
    if (scope === 'vegetation') continue
    const template = read(page.file).replaceAll('{{admin-title}}', page.title)
      .replaceAll('{{admin-route}}', page.path === '/twin/line-query' ? '/twin/admin' : page.path)
    ctx.effect(() => textRoute(ctx, page.path, 'text/html; charset=utf-8', () => {
      const scopes = new Set((Object.keys(adminScopes) as Scope[]).filter(key =>
        key === scope || Boolean(ctx.get(adminScopes[key].service))))
      const home = adminScopes[scopes.has('main') ? 'main' : scope].home
      return template.replace('{{admin-menu}}', adminMenu(page.path, scopes, home))
        .replaceAll('{{admin-home}}', home)
        .replaceAll('{{verification-enabled}}', String(scopes.has('verification')))
    }))
  }
  for (const [path, file, type] of assets) {
    const shared = sharedPaths.has(path)
    const formalQuery = scope === 'formal' && file === 'admin-query.js'
    const owner = [...verificationPaths].some(prefix => path.startsWith(prefix + '/')) ? 'verification'
      : path.startsWith('/twin/formal-scene/') || path.startsWith('/twin/scene-containers/') ? 'formal'
      : path.startsWith(adminScopes.imageAdjustments.shared) ? 'imageAdjustments'
      : file === 'management-shell.css' ? 'assets' : 'main'
    if (!shared && !formalQuery && owner !== scope) continue
    const route = (shared && !main) || formalQuery ? sharedPrefix + file : path
    const body = read(file)
    ctx.effect(() => textRoute(ctx, route, type, () => body))
  }
}
