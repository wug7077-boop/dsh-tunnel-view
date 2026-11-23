import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { registerProtectedResource } from './web-resource.js'

const pages = [
  { path: '/twin/line-query', file: 'line-query.html', title: '线路与桩号查询' },
  { path: '/twin/segment-layout', file: 'segment-layout.html', title: '段布局查看' },
  { path: '/twin/mileage-calibration', file: 'mileage-calibration.html', title: '里程标定查看' },
  { path: '/twin/line-diagnostics', file: 'line-diagnostics.html', title: '线路诊断' },
  { path: '/twin/scene-verification', file: 'scene-verification.html', title: '场景验证' },
  { path: '/twin/scene-stage', file: 'scene-stage.html', title: '场景大屏', standalone: true },
  { path: '/twin/scene-overview', file: 'formal-scene.html', title: '全线大屏', standalone: true },
  { path: '/twin/scene-triple', file: 'formal-scene.html', title: '作业三屏', standalone: true },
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
  ['/twin/admin-assets/query.js', 'admin-query.js', 'application/javascript; charset=utf-8'],
  ['/twin/admin-assets/management-shell.css', 'management-shell.css', 'text/css; charset=utf-8'],
  ['/twin/line-query/line-query.css', 'line-query.css', 'text/css; charset=utf-8'],
  ['/twin/line-query/vendor/porcelain/main.css', 'vendor/porcelain/main.css', 'text/css; charset=utf-8'],
] as const

function adminMenu(current: string): string {
  const links = pages.map(({ path, title }) =>
    `<a class="admin-menu-link" href="${path}"${path === current ? ' aria-current="page"' : ''} data-control-kind="flat">${title}</a>`,
  ).join('\n')
  return `<aside class="admin-sidebar" data-surface="group">
    <a class="admin-brand" href="/twin/admin">隧道管理</a>
    <nav aria-label="管理菜单">${links}</nav>
  </aside>`
}

export function registerAdminPages(ctx: Context): void {
  const read = (file: string) => readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8')
  const loaded = [
    ...pages.map(page => ({
      path: page.path,
      body: read(page.file).replace('{{admin-menu}}', 'standalone' in page ? '' : adminMenu(page.path))
        .replaceAll('{{admin-title}}', page.title),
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
