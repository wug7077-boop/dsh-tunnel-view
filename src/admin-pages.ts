import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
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
  { path: '/twin/meta-models', file: 'management.html', title: '元模型管理' },
  { path: '/twin/models', file: 'management.html', title: '模型管理' },
  { path: '/twin/tags', file: 'management.html', title: '空间与对象' },
] as const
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
  ['/twin/formal-scene/formal-scene.css', 'formal-scene.css', 'text/css; charset=utf-8'],
  ['/twin/scene-containers/scene-containers.js', 'scene-containers.js', 'application/javascript; charset=utf-8'],
  ['/twin/scene-containers/scene-containers.css', 'scene-containers.css', 'text/css; charset=utf-8'],
  ['/twin/environment-presets/environment-presets.js', 'environment-presets.js', 'application/javascript; charset=utf-8'],
  ['/twin/environment-presets/environment-presets.css', 'environment-presets.css', 'text/css; charset=utf-8'],
  ['/twin/admin-assets/layout-csv.js', 'layout-csv.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/workspace-menu.js', 'workspace-menu.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/query.js', 'admin-query.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/management-shell.css', 'management-shell.css', 'text/css; charset=utf-8'],
  ['/twin/line-query/line-query.css', 'line-query.css', 'text/css; charset=utf-8'],
  ['/twin/admin-assets/open-design.css', 'open-design.css', 'text/css; charset=utf-8'],
] as const

const menuGroups = [
  { title: '线路工程', routes: ['/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics'] },
  { title: '场景运维', routes: ['/twin/scene-verification', '/twin/environment-presets', '/twin/scene-containers'] },
  { title: '资源管理', routes: ['/twin/meta-models', '/twin/models', '/twin/tags', '/twin/models#/mesh-manager'] },
  { title: '可视化大屏', newTab: true, routes: ['/twin/scene-stage', '/twin/scene-overview', '/twin/scene-triple'] },
]

function adminMenu(current: string): string {
  const groups = menuGroups.map(({ title, routes, newTab }) => {
    const target = newTab ? ' target="_blank" rel="noopener"' : ''
    const links = routes.map(path => {
      const name = pages.find(page => page.path === path)?.title ?? '网格目录'
      return `<a class="admin-menu-link" href="${path}"${target}${path === current ? ' aria-current="page"' : ''} data-control-kind="flat">${name}</a>`
    }).join('')
    return `<section data-surface="group"><h2>${title}</h2>${links}</section>`
  }).join('')
  return `<header class="top admin-topbar" data-surface="layout">
      <a class="brand admin-brand" href="/twin/admin"><b class="mark" aria-hidden="true">D</b><span><strong>DSH 隧道孪生</strong><small>数字孪生工作台</small></span></a>
      <button id="admin-menu-toggle" type="button" class="btn" data-control-kind="button" data-variant="secondary"
        aria-controls="admin-menu" aria-expanded="false">页面导航</button>
    </header>
    <aside class="admin-sidebar" data-surface="group">
      <nav id="admin-menu" aria-label="管理菜单">${groups}</nav>
    </aside>
    <script type="module" src="/twin/admin-assets/workspace-menu.js"></script>`
}

export function registerAdminPages(ctx: Context): void {
  const read = (file: string) => readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8')
  const loaded = [
    ...pages.map(page => ({
      path: page.path,
      body: read(page.file).replace('{{admin-menu}}', adminMenu(page.path))
        .replaceAll('{{admin-title}}', page.title)
        .replaceAll('{{admin-route}}', page.path === '/twin/line-query' ? '/twin/admin' : page.path),
      contentType: 'text/html; charset=utf-8',
    })),
    ...['management.js', 'management.css', 'environment-editor.js'].map(file => ({
      path: '/twin/admin-assets/' + file,
      body: readFileSync(new URL('./web/' + file, import.meta.url), 'utf8'),
      contentType: file.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8',
    })),
    ...assets.map(([path, file, contentType]) => ({ path, body: read(file), contentType })),
    {
      path: '/twin/admin-assets/scene-viewport.js',
      body: readFileSync(new URL('./web/scene-viewport.js', import.meta.url), 'utf8'),
      contentType: 'application/javascript; charset=utf-8',
    },
  ]
  for (const path of ['/twin/admin', '/twin/admin/']) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(null, {
      status: 302,
      headers: { location: pages[0].path, 'cache-control': 'no-store' },
    })))
  }
  for (const { path, body, contentType } of loaded) {
    ctx.effect(() => registerProtectedResource(ctx, path, async () => new Response(body, {
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    })))
  }
}
