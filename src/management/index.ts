import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'
import { HttpDomainError } from '../domain-error.js'
import { allowOrigin, readInput, registerProtectedHandler } from '../web-resource.js'
import { openRemoteStorage, readStorageSettings } from './storage.js'
import { acceptAsset, sendAsset } from './assets.js'
import { engineeringObjectRequest, engineeringObjects } from './engineering-objects.js'
import { spatialRequest, type TunnelSpaceSeed } from './spaces.js'
import { modelRequest } from './models.js'
import { metaRequest } from './meta-models.js'
import { currentOf, failure, modelOf, openCatalog, positiveId, resourceOf } from './store.js'

export interface ManagementConfig { dataDir: string; storageConfigFile?: string; spaceSeed?: TunnelSpaceSeed }

export async function registerManagement(ctx: Context, config?: ManagementConfig) {
  if (config && (typeof config.dataDir !== 'string' || !isAbsolute(config.dataDir))) {
    throw new Error('management.dataDir 必须是独立数据目录的绝对路径。')
  }
  const remote = config?.storageConfigFile
    ? openRemoteStorage(await readStorageSettings(config.storageConfigFile)) : undefined
  if (remote) {
    ctx.effect(() => () => { void remote.close() })
    await remote.init()
  }
  const catalog = openCatalog(config?.dataDir, remote)
  const objects = engineeringObjects(catalog, () => ctx.get('tunnelLineSnapshots'))
  for (const group of ['meta-models', 'models', 'model-versions', 'tags', 'spaces', 'engineering-objects']) {
    const prefix = '/twin/api/' + group
    ctx.effect(() => registerProtectedHandler(ctx, prefix, async (req, res) => {
      function json(status: number, message: string, data?: unknown) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ code: status < 300 ? 0 : status, data, message }))
      }
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const path = url.pathname.slice(prefix.length).replace(/\/$/, '')
        const method = req.method ?? 'GET'
        if (group === 'engineering-objects') return json(200, 'ok', await engineeringObjectRequest(objects, path, method))
        const file = /^\/assets\/(\d+)$/.exec(path)
        if (group === 'model-versions' && file) {
          const id = positiveId(file[1])
          if (method === 'PUT') {
            await acceptAsset(catalog, id, url.searchParams.get('upload'), req)
            res.writeHead(204, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          if (method === 'GET' || method === 'HEAD') {
            await sendAsset(catalog, resourceOf(await catalog.read(), id), req, res)
            return
          }
          return failure(405, '该模型文件不支持此操作。')
        }
        const input = ['PUT', 'PATCH', 'POST', 'DELETE'].includes(method) && req.headers['content-type']
          ? await readInput(req, 512 * 1024) : {}
        if (method !== 'GET' && method !== 'HEAD') allowOrigin(req)
        if (group === 'meta-models') return json(200, 'ok', await metaRequest(catalog, path, method, input))
        if (group === 'spaces' || (group === 'tags' && !path && method === 'GET')) {
          return json(200, 'ok', await spatialRequest(catalog, ctx.get('tunnelLineSnapshots'), path, method,
            input, url.searchParams, config?.spaceSeed))
        }
        const state = await catalog.read()
        const mesh = /^\/(\d+)\/meshes$/.exec(path)
        if (group === 'models' && mesh && method === 'GET') {
          const model = modelOf(state, positiveId(mesh[1]))
          return json(200, 'ok', (currentOf(state, model)?.meshes ?? []).map(row => ({ ...row, modelId: model.id })))
        }
        if (group === 'models' || group === 'model-versions') {
          const result = await modelRequest(catalog, group, path, method, input, url.searchParams)
          if (result instanceof Response) {
            res.writeHead(result.status, Object.fromEntries(result.headers))
            res.end()
            return
          }
          return json(200, 'ok', result)
        }
        failure(404, '管理接口不存在。')
      } catch (error) {
        if (res.headersSent) { res.end(); return }
        const data = group === 'engineering-objects' ? null : undefined
        if (error instanceof HttpDomainError) return json(error.status, error.message, data)
        json(500, '无法完成管理操作，请检查数据目录及其访问权限。', data)
      }
    }, 'prefix'))
  }
  return { catalog, objects }
}
