import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { environmentService } from './scene-environment-contract.js'
import { dialogueWorkbenchPage } from './dialogue-workbench-contract.js'
import { dictionariesPage } from './dictionaries-contract.js'
import type { MenuGroupId, WorkspaceMenuEntry } from './workspace-shell-contract.js'
import { formalViewportModuleUrl } from './formal-scene-contract.js'
import { ensureWorkspaceShell } from './workspace-shell.js'
import { registerProtectedResource } from './web-resource.js'

interface Page extends WorkspaceMenuEntry {
  file: string
  /** 模板里面包屑显示的地址，默认就是页面地址。 */
  route?: string
}

interface ScopePages {
  /** 本插件的工作台首页。 */
  home: string
  /** 工作台的主入口：在线时各页面的“返回管理”都指向它的首页。 */
  primary?: boolean
  /** 本插件提供共享静态资源的路径前缀。 */
  shared: string
  pages: Page[]
  /** 只出现在菜单里、由别的页面承接的快捷入口。 */
  shortcuts?: WorkspaceMenuEntry[]
}

type Scope = 'line' | 'verification' | 'formal' | 'assets' | 'dialogueWorkbench' | 'pluginManager' | 'dictionaries' | 'dataSources' | 'deviceSimulator' | 'deviceLinkage'

// 每个插件只声明自己的页面与菜单位置；菜单由工作台壳层按全部在线插件汇总。
const scopes: Record<Scope, ScopePages> = {
  // 孪生单体域由主入口自带，工作台首页 /twin/admin 跳到单体总览。
  line: {
    home: '/twin/admin', primary: true, shared: '/twin/admin-assets/',
    pages: [
      { path: '/twin/monomer-overview', file: 'monomer-overview.html', route: '/twin/admin', title: '单体总览', group: 'line-engineering', order: 10 },
      { path: '/twin/mileage-calibration', file: 'mileage-calibration.html', title: '里程标定与校核', group: 'line-engineering', order: 20 },
    ],
  },
  verification: {
    home: '/twin/scene-verification', shared: '/twin/scene-verification/assets/',
    pages: [
      { path: '/twin/scene-verification', file: 'scene-verification.html', title: '场景验证', group: 'scene-ops', order: 10 },
      { path: '/twin/scene-stage', file: 'scene-stage.html', title: '场景大屏', group: 'stage-screen', order: 10 },
    ],
  },
  formal: {
    home: '/twin/scene-containers', shared: '/twin/formal-scene/assets/',
    pages: [
      { path: '/twin/scene-containers', file: 'scene-containers.html', title: '场景容器', group: 'scene-ops', order: 40 },
      { path: '/twin/scene-overview', file: 'formal-scene.html', title: '全线大屏', group: 'stage-screen', order: 20 },
      { path: '/twin/scene-triple', file: 'formal-scene.html', title: '作业三屏', group: 'stage-screen', order: 30 },
    ],
  },
  dataSources: {
    home: '/twin/data-sources', shared: '/twin/data-sources/assets/',
    pages: [{ path: '/twin/data-sources', file: 'data-sources.html', title: '数据源管理', group: 'asset-mgmt', order: 50 }],
  },
  deviceSimulator: {
    home: '/twin/device-simulator', shared: '/twin/device-simulator/assets/',
    pages: [{ path: '/twin/device-simulator', file: 'device-simulator.html', title: '设备模拟台', group: 'scene-ops', order: 70 }],
  },
  deviceLinkage: {
    home: '/twin/device-linkage', shared: '/twin/device-linkage/assets/',
    pages: [{ path: '/twin/device-linkage', file: 'device-linkage.html', title: '设备联动', group: 'scene-ops', order: 60 }],
  },
  dialogueWorkbench: {
    home: dialogueWorkbenchPage, shared: dialogueWorkbenchPage + '/assets/',
    pages: [{ path: dialogueWorkbenchPage, file: 'dialogue-workbench.html', title: '会话能力', group: 'scene-ops', order: 50 }],
  },
  pluginManager: {
    home: '/twin/plugins', shared: '/twin/plugins/assets/',
    pages: [{ path: '/twin/plugins', file: 'plugin-manager.html', title: '插件管理', group: 'system-mgmt', order: 10 }],
  },
  dictionaries: {
    home: dictionariesPage, shared: dictionariesPage + '/assets/',
    pages: [{ path: dictionariesPage, file: 'dictionaries.html', title: '数据字典', group: 'system-mgmt', order: 20 }],
  },
  assets: {
    home: '/twin/meta-models', shared: '/twin/assets/static/',
    pages: [
      { path: '/twin/meta-models', file: 'management.html', title: '元模型管理', group: 'asset-mgmt', order: 10 },
      { path: '/twin/models', file: 'management.html', title: '模型管理', group: 'asset-mgmt', order: 20 },
      { path: '/twin/tags', file: 'management.html', title: '空间与对象', group: 'asset-mgmt', order: 30 },
      { path: '/twin/assembly-management', file: 'assembly-management.html', title: '装配管理', group: 'asset-mgmt', order: 35 },
    ],
    shortcuts: [{ path: '/twin/models#/mesh-manager', title: '网格目录', group: 'asset-mgmt', order: 40 }],
  },
}

const groupTitles: Record<MenuGroupId, string> = {
  'line-engineering': '孪生单体',
  'scene-ops': '场景运维',
  'asset-mgmt': '资源管理',
  'system-mgmt': '系统管理',
  'stage-screen': '可视化大屏',
}

// 各作用域自己的脚本与样式，地址与页面模板里写的一致。
const decoderFiles = [
  'decoders/basis/basis_transcoder.js',
  'decoders/basis/basis_transcoder.wasm',
  'decoders/draco/draco_wasm_wrapper.js',
  'decoders/draco/draco_decoder.wasm',
] as const
const decoderAssets = (prefix: string) => decoderFiles.map(file => [prefix + file, file] as const)

const assets = {
  line: [
    ['/twin/monomer-overview/twin-monomer.css', 'twin-monomer.css'],
    ['/twin/monomer-overview/monomer-blocks.js', 'monomer-blocks.js'],
    ['/twin/monomer-overview/monomer-overview.js', 'monomer-overview.js'],
    ['/twin/mileage-calibration/mileage-calibration.css', 'mileage-calibration.css'],
    ['/twin/mileage-calibration/mileage-calibration.js', 'mileage-calibration.js'],
    ['/twin/admin-assets/layout-csv.js', 'layout-csv.js'],
    ['/twin/admin-assets/query.js', 'admin-query.js'],
  ],
  verification: [
    ['/twin/scene-verification/scene-verification.js', 'scene-verification.js'],
    ['/twin/scene-verification/scene-verification.css', 'scene-verification.css'],
    ['/twin/scene-stage/scene-stage.js', 'scene-stage.js'],
    ['/twin/scene-stage/scene-stage.css', 'scene-stage.css'],
    ['/twin/scene-verification/assets/scene-viewport.js', 'verification-viewport.js'],
    ['/twin/scene-verification/assets/three.module.min.js', 'three.module.min.js'],
    ['/twin/scene-verification/assets/three.core.min.js', 'three.core.min.js'],
    ...decoderAssets('/twin/scene-verification/assets/'),
  ],
  formal: [
    [formalViewportModuleUrl, 'formal-scene.js'],
    ['/twin/formal-scene/formal-viewport-client.js', 'formal-viewport-client.js'],
    ['/twin/formal-scene/formal-image-settings.js', 'formal-image-settings.js'],
    ['/twin/formal-scene/formal-scene.css', 'formal-scene.css'],
    ['/twin/formal-scene/assets/admin-query.js', 'admin-query.js'],
    ['/twin/scene-containers/scene-containers.js', 'scene-containers.js'],
    ['/twin/scene-containers/scene-containers.css', 'scene-containers.css'],
    ['/twin/formal-scene/assets/scene-viewport.js', 'scene-viewport.js'],
    ['/twin/formal-scene/assets/three.module.min.js', 'three.module.min.js'],
    ['/twin/formal-scene/assets/three.core.min.js', 'three.core.min.js'],
    ...decoderAssets('/twin/formal-scene/assets/'),
  ],
  dataSources: [
    ['/twin/data-sources/assets/data-sources.js', 'data-sources.js'],
    ['/twin/data-sources/assets/data-sources.css', 'data-sources.css'],
  ],
  deviceSimulator: [
    ['/twin/device-simulator/assets/device-simulator.js', 'device-simulator.js'],
    ['/twin/device-simulator/assets/device-simulator.css', 'device-simulator.css'],
  ],
  deviceLinkage: [
    ['/twin/device-linkage/assets/device-linkage.js', 'device-linkage.js'],
    ['/twin/device-linkage/assets/device-linkage.css', 'device-linkage.css'],
  ],
  dialogueWorkbench: [
    [dialogueWorkbenchPage + '/assets/dialogue-workbench.js', 'dialogue-workbench.js'],
    [dialogueWorkbenchPage + '/assets/dialogue-workbench.css', 'dialogue-workbench.css'],
  ],
  pluginManager: [
    ['/twin/plugins/assets/three.module.min.js', 'three.module.min.js'],
    ['/twin/plugins/assets/three.core.min.js', 'three.core.min.js'],
    ...decoderAssets('/twin/plugins/assets/'),
    ['/twin/plugins/assets/plugin-manager.js', 'plugin-manager.js'],
    ['/twin/plugins/assets/plugin-manager-detail.js', 'plugin-manager-detail.js'],
    ['/twin/plugins/assets/plugin-manager.css', 'plugin-manager.css'],
  ],
  dictionaries: [
    [dictionariesPage + '/assets/dictionaries.js', 'dictionaries.js'],
    [dictionariesPage + '/assets/dictionaries.css', 'dictionaries.css'],
  ],
  assets: [
    ['/twin/admin-assets/management.js', 'management.js'],
    ['/twin/admin-assets/management.css', 'management.css'],
    ['/twin/admin-assets/management-shell.css', 'management-shell.css'],
  ],
} satisfies Record<Scope, readonly (readonly [string, string])[]>

// 所有管理页共用的菜单脚本与基础样式。线路域沿用模板中的原地址，其它作用域使用自己的前缀。
const sharedFiles = [
  ['/twin/admin-assets/workspace-menu.js', 'workspace-menu.js'],
  ['/twin/admin-assets/open-design.css', 'open-design.css'],
  ['/twin/line-query/line-query.css', 'line-query.css'],
] as const
function sharedRoute(scope: Scope, file: string): string {
  const original = sharedFiles.find(([path, name]) => name === file)?.[0]
  return scope === 'line' ? original! : scopes[scope].shared + file
}

// 这些是构建产物，其余静态资源取自 web/ 目录。
const built = new Set(['device-simulator.js', 'device-simulator.css', 'data-sources.js', 'data-sources.css', 'device-linkage.js', 'device-linkage.css', 'management.js', 'management.css', 'scene-viewport.js',
  'verification-viewport.js', 'three.module.min.js', 'three.core.min.js', ...decoderFiles])
const isBinary = (file: string) => file.endsWith('.wasm')
const read = (file: string): Promise<string | Uint8Array> => {
  const url = built.has(file) ? new URL('./web/' + file, import.meta.url) : new URL(`../web/${file}`, import.meta.url)
  return isBinary(file) ? readFile(url).then(buf => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)) : readFile(url, 'utf8')
}
const typeOf = (file: string) => file.endsWith('.css') ? 'text/css; charset=utf-8'
  : file.endsWith('.wasm') ? 'application/wasm' : 'application/javascript; charset=utf-8'

function assetRoute(ctx: Context, path: string, contentType: string, body: () => string | Uint8Array) {
  return registerProtectedResource(ctx, path, async () => {
    const payload = body()
    return new Response(typeof payload === 'string' ? payload : new Uint8Array(payload), {
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    })
  })
}

// 同一根作用域下同一路径只登记一次，最后一个使用方卸载时才移除。
const sharedUsers = new WeakMap<Context, Map<string, { users: number; remove: () => void }>>()

function sharedRouteLease(ctx: Context, path: string, install: () => () => void) {
  const routes = sharedUsers.get(ctx.root) ?? new Map()
  sharedUsers.set(ctx.root, routes)
  const state = routes.get(path) ?? { users: 0, remove: install() }
  routes.set(path, state)
  state.users++
  ctx.effect(() => () => {
    if (--state.users) return
    routes.delete(path)
    state.remove()
  })
}

export async function registerAdminPages(ctx: Context, scope: Scope): Promise<void> {
  const { home, primary, shared: prefix, pages, shortcuts = [] } = scopes[scope]
  const shell = ensureWorkspaceShell(ctx)
  const navigation = '/twin/api/workspace-navigation'
  sharedRouteLease(ctx, navigation, () => registerProtectedResource(ctx, navigation, async req => {
    if (req.method !== 'GET') return Response.json({code: 405, data: null, message: '只支持读取菜单。'},
      {status: 405, headers: {allow: 'GET', 'cache-control': 'no-store'}})
    const path = new URL(req.url).searchParams.get('path') ?? ''
    return Response.json({ code: 0, data: shell.renderMenu(path), message: 'ok' },
      { headers: { 'cache-control': 'no-store' } })
  }))
  ctx.effect(() => shell.register({ scope, home, primary, entries: [...pages, ...shortcuts] }))
  // 模板与静态资源在装配时读入内存，请求处理器不再读盘。
  const filenames = new Set([...pages.map(page => page.file), ...[...sharedFiles, ...assets[scope]].map(([, file]) => file)])
  const files = new Map(await Promise.all([...filenames].map(async file => [file, await read(file)] as const)))
  const serve = (path: string, type: string, body: string | Uint8Array) => ctx.effect(() => assetRoute(ctx, path, type, () => body))
  if (scope === 'line') {
    const redirectTo = (target: string, extra?: Record<string, string>) => async (req?: Request) => {
      const search = req ? new URL(req.url).searchParams : new URLSearchParams()
      if (extra) {
        for (const [key, value] of Object.entries(extra)) {
          if (!search.has(key)) search.set(key, value)
        }
      }
      const query = search.toString()
      return new Response(null, {
        status: 302,
        headers: { location: query ? `${target}?${query}` : target, 'cache-control': 'no-store' },
      })
    }
    for (const path of ['/twin/admin', '/twin/admin/', '/twin/line-query', '/twin/segment-layout']) {
      ctx.effect(() => registerProtectedResource(ctx, path, redirectTo(pages[0].path)))
    }
    ctx.effect(() => registerProtectedResource(ctx, '/twin/line-diagnostics', redirectTo('/twin/mileage-calibration', { tab: 'diagnostics' })))
  }
  const pageRoutes = scope === 'formal'
    ? [...pages, { ...pages.find(page => page.file === 'formal-scene.html')!, path: '/twin/scene', title: '场景大屏' }]
    : pages
  for (const page of pageRoutes) {
    const pageContent = files.get(page.file)
    if (typeof pageContent !== 'string') throw new Error('页面模板不是文本文件：' + page.file)
    const template = pageContent.replaceAll('{{admin-title}}', page.title)
      .replaceAll('{{admin-route}}', page.route ?? page.path)
      .replaceAll('{{admin-group}}', groupTitles[page.group] ?? '')
    ctx.effect(() => assetRoute(ctx, page.path, 'text/html; charset=utf-8', () => template
      .replace('{{admin-menu}}', shell.renderChrome(page.path, sharedRoute(scope, 'workspace-menu.js')))
      .replaceAll('{{admin-home}}', shell.homePath(page.path))
      .replaceAll('{{environment-enabled}}', String(Boolean(ctx.get(environmentService, false))))
      .replaceAll('{{verification-enabled}}', String(shell.has('verification')))))
  }
  for (const [, file] of sharedFiles) {
    const path = sharedRoute(scope, file)
    sharedRouteLease(ctx, path, () => assetRoute(ctx, path, typeOf(file), () => files.get(file)!))
  }
  for (const [path, file] of assets[scope]) serve(path, typeOf(file), files.get(file)!)
}
