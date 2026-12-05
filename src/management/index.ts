import type { Context } from '@deepseek-ai/cordis'
import type { ServerResponse } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { HttpDomainError } from '../domain-error.js'
import { createGlbDeliveryManager } from '../glb-delivery.js'
import { dictionariesService } from '../dictionaries-contract.js'
import { engineeringBusinessPath, type EngineeringAssemblyChange } from '../engineering-objects-contract.js'
import { allowOrigin, readInput, registerProtectedHandler } from '../web-resource.js'
import { openRemoteStorage, readStorageSettings, resolveEffectiveStorageConfigFile } from './storage.js'
import { acceptAsset, sendAsset } from './assets.js'
import { openBusinessStore } from './business-store.js'
import { openAssemblyGroupingStore, assemblyGroupingPrefix } from './assembly-groupings.js'
import { engineeringObjectRequest, engineeringObjects } from './engineering-objects.js'
import { engineeringBusiness } from './engineering-business.js'
import { spatialRequest, type TunnelSpaceSeed } from './spaces.js'
import { modelRequest } from './models.js'
import { metaRequest } from './meta-models.js'
import { currentOf, failure, modelOf, openCatalog, positiveId, resourceOf } from './store.js'

export interface ManagementConfig { dataDir: string; storageConfigFile?: string; spaceSeed?: TunnelSpaceSeed }

function assemblyChanges(ctx: Context) {
  const listeners = new Set<(change: EngineeringAssemblyChange) => void>()
  const streams = new Set<ServerResponse>()
  const subscribe = (listener: (change: EngineeringAssemblyChange) => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  ctx.effect(() => () => {
    for (const stream of streams) stream.end()
    listeners.clear()
  })
  return {
    subscribe,
    publish(change: EngineeringAssemblyChange) {
      for (const listener of [...listeners]) {
        try { listener(change) } catch { /* A subscriber must not change a committed result. */ }
      }
    },
    listen(res: ServerResponse) {
      if (streams.size >= 64) return failure(503, '已达到装配变更连接上限。')
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      })
      streams.add(res)
      const send = (frame: string) => {
        if (!res.destroyed && !res.writableEnded && !res.write(frame)) res.end()
      }
      const unsubscribe = subscribe(change => send(
        'event: change\ndata: ' + JSON.stringify({ code: 0, data: change, message: 'ok' }) + '\n\n',
      ))
      const keepAlive = setInterval(() => send(': heartbeat\n\n'), 15000)
      res.once('close', () => {
        clearInterval(keepAlive)
        unsubscribe()
        streams.delete(res)
      })
      send(': connected\n\n')
    },
  }
}

export async function registerManagement(ctx: Context, config?: ManagementConfig) {
  if (config && (typeof config.dataDir !== 'string' || !isAbsolute(config.dataDir))) {
    throw new Error('management.dataDir 必须是独立数据目录的绝对路径。')
  }
  const storageFile = await resolveEffectiveStorageConfigFile({
    root: ctx.root,
    explicitFile: config?.storageConfigFile,
    fallbackToEnvAndHome: false,
  })
  const settings = storageFile ? await readStorageSettings(storageFile) : undefined
  const remote = settings ? openRemoteStorage(settings) : undefined
  if (remote) {
    ctx.effect(() => () => { void remote.close() })
    await remote.init()
  }
  const changes = assemblyChanges(ctx)
  const catalog = openCatalog(config?.dataDir, remote, () => changes.publish({ kind: 'space' }))
  const delivery = createGlbDeliveryManager({
    cacheDir: config?.dataDir ? join(config.dataDir, 'glb-variants') : undefined,
    ephemeral: !config?.dataDir,
  })
  ctx.effect(() => () => delivery.close())
  const businessStore = openBusinessStore(catalog, config?.dataDir, settings?.databaseUrl)
  ctx.effect(() => () => { void businessStore.close() })
  await businessStore.init()
  const business = engineeringBusiness(catalog, businessStore, changes.subscribe, placementId =>
    changes.publish({ kind: 'business', placementId }), () => ctx.get(dictionariesService))
  const objects = engineeringObjects(catalog, () => ctx.get('tunnelLineSnapshots'))
  const groupings = openAssemblyGroupingStore(config?.dataDir, settings?.databaseUrl, objects)
  ctx.effect(() => () => { void groupings.close() })
  await groupings.init()
  for (const group of ['meta-models', 'models', 'model-versions', 'tags', 'spaces', 'engineering-objects', 'business-objects', 'assembly-groupings']) {
    const prefix = group === 'business-objects' ? engineeringBusinessPath
      : group === 'assembly-groupings' ? assemblyGroupingPrefix : '/twin/api/' + group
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
        if (group === 'assembly-groupings') {
          const input = ['POST', 'PUT', 'DELETE'].includes(method)
            ? await readInput(req, 512 * 1024) : {}
          if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') allowOrigin(req)
          const result = await groupings.request(path, method, input as Parameters<typeof groupings.request>[2])
          if (method !== 'GET' && method !== 'HEAD') changes.publish({ kind: 'grouping' })
          return json(200, 'ok', result)
        }
        if (group === 'business-objects') {
          if (path === '/events') {
            if (method !== 'GET') return failure(405, '变更事件接口只支持订阅。')
            allowOrigin(req)
            return changes.listen(res)
          }
          const input = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readInput(req, 512 * 1024) : {}
          return json(200, 'ok', await business.request(path, method, url.searchParams, input))
        }
        const file = /^\/assets\/(\d+)$/.exec(path)
        if (group === 'model-versions' && file) {
          const id = positiveId(file[1])
          if (method === 'PUT') {
            const uploaded = await acceptAsset(catalog, id, url.searchParams.get('upload'), req)
            if (uploaded) {
              void delivery.warm({
                sha256: uploaded.sha256,
                size: uploaded.fileSize,
                openOriginal: async () => catalog.openAsset(resourceOf(await catalog.read(), id)),
              })
            }
            res.writeHead(204, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          if (method === 'GET' || method === 'HEAD') {
            const variantParam = url.searchParams.get('variant')
            const requestedVariant = variantParam === 'preview' ? 'preview' : variantParam === 'optimized' ? 'optimized' : 'original'
            await sendAsset(catalog, resourceOf(await catalog.read(), id), req, res, { delivery, requestedVariant })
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
        const data = group === 'engineering-objects' || group === 'business-objects' ? null : undefined
        if (error instanceof HttpDomainError) return json(error.status, error.message, data)
        json(500, '无法完成管理操作，请检查数据目录及其访问权限。', data)
      }
    }, 'prefix'))
  }
  return { catalog, objects, business: business.service, publish: changes.publish }
}
