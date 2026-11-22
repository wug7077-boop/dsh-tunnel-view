import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'
import { VerificationError } from '../scene-baseline.js'
import { allowOrigin, readInput, registerProtectedHandler } from '../web-resource.js'
import { acceptAsset, sendAsset, versionWire } from './assets.js'
import { metaRequest } from './meta-models.js'
import { currentOf, failure, modelOf, openCatalog, positiveId, resourceOf } from './store.js'

export interface ManagementConfig { dataDir: string }

export function registerManagement(ctx: Context, config?: ManagementConfig) {
  if (config && (typeof config.dataDir !== 'string' || !isAbsolute(config.dataDir))) {
    throw new Error('management.dataDir 必须是独立数据目录的绝对路径。')
  }
  const catalog = openCatalog(config?.dataDir)
  for (const group of ['meta-models', 'models', 'model-versions', 'tags']) {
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
        const input = ['PUT', 'PATCH', 'POST'].includes(method) && req.headers['content-type']
          ? await readInput(req, 512 * 1024) : {}
        if (method !== 'GET' && method !== 'HEAD') allowOrigin(req)
        if (group === 'meta-models') return json(200, 'ok', await metaRequest(catalog, path, method, input))
        const state = await catalog.read()
        if (group === 'tags' && !path && method === 'GET') {
          return json(200, 'ok', state.spaces.map(space => ({ ...space,
            _count: { children: state.spaces.filter(child => child.parentId === space.id).length, models: 0 } })))
        }
        const mesh = /^\/(\d+)\/meshes$/.exec(path)
        if (group === 'models' && mesh && method === 'GET') {
          const model = modelOf(state, positiveId(mesh[1]))
          return json(200, 'ok', (currentOf(state, model)?.meshes ?? []).map(row => ({ ...row, modelId: model.id })))
        }
        if (group === 'models' && path === '/versions' && method === 'GET') {
          const tagId = url.searchParams.get('tagId')
          const models = tagId ? state.models.filter(model => state.placements.some(row =>
            row.modelId === model.id && row.id === Number(tagId))) : state.models
          return json(200, 'ok', models.flatMap(model => state.resources.filter(row => row.modelId === model.id)
            .map(row => ({ ...versionWire(row, model), model: { id: model.id, name: model.name, enabled: model.enabled } }))))
        }
        failure(404, '管理接口不存在。')
      } catch (error) {
        if (res.headersSent) { res.end(); return }
        if (error instanceof VerificationError) return json(error.status, error.message)
        json(500, '无法完成管理操作，请检查数据目录及其访问权限。')
      }
    }, 'prefix'))
  }
}
