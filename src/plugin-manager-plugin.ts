import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { HttpDomainError } from './domain-error.js'
import { createPluginManager } from './plugin-manager-runtime.js'
import { allowOrigin, registerProtectedHandler } from './web-resource.js'
import { ensureWorkspaceShell } from './workspace-shell.js'

export const name = 'dsh-tunnel-plugin-manager'
export const inject = ['webServer']

const page = '/twin/plugins'
const api = '/twin/api/plugins'
const actionPath = /^\/twin\/api\/plugins\/([a-z0-9-]+)\/(enable|disable)$/

export async function apply(ctx: Context): Promise<void> {
  const shell = ensureWorkspaceShell(ctx)
  if (shell.has('pluginManager')) throw new Error('插件管理已在当前作用域装配，请勿重复挂载。')
  await registerAdminPages(ctx, 'pluginManager')
  const manager = await createPluginManager(ctx, shell)

  ctx.effect(() => registerProtectedHandler(ctx, api, async (req, res) => {
    const send = (status: number, message: string, data: unknown = null) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ code: status === 200 ? 0 : status, data, message }))
    }
    try {
      const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost')
      const match = actionPath.exec(pathname)
      if (pathname !== api && !match) throw new HttpDomainError(404, '找不到该插件接口。')
      const method = match ? 'POST' : 'GET'
      if (req.method !== method) {
        res.setHeader('allow', method)
        throw new HttpDomainError(405, `此接口只支持 ${method}。`)
      }
      if (match) allowOrigin(req)
      const snapshot = match
        ? await manager.change(match[1], match[2] === 'enable' ? 'enable' : 'disable', searchParams.getAll('impact'))
        : manager.list()
      const message = match ? (match[2] === 'enable' ? '已提交启用，状态已刷新。' : '插件已停用。') : 'ok'
      send(200, message, { ...snapshot, menu: shell.renderMenu(page) })
    } catch (error) {
      if (error instanceof HttpDomainError) send(error.status, error.message)
      else {
        ctx.logger.error(error)
        send(500, '插件管理操作失败，请查看 DSH 日志。')
      }
    }
  }, 'prefix'))
}
