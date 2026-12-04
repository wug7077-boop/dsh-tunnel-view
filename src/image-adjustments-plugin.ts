import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { registerInstanceAssets, registerInstanceManagement } from './plugin-instance-management.js'
import { imageAdjustmentsPath, imageAdjustmentsService, type ImageAdjustmentsSnapshot } from './image-adjustments-contract.js'
import { openImageAdjustmentsStore } from './image-adjustments-store.js'
import { HttpDomainError } from './domain-error.js'
import { allowOrigin, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

export const name = 'dsh-tunnel-image-adjustments'
export const inject = ['webServer']
export interface Config { stateFile?: string; storageConfigFile?: string }

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const store = await openImageAdjustmentsStore({ ...config, root: ctx.root, stateFile: config?.stateFile ?? join(home, 'data', 'image-adjustments.sqlite') })
  ctx.effect(() => () => store.close())
  if (ctx.get(imageAdjustmentsService, false)) throw new Error('图像调整插件已在当前作用域装配，请勿重复挂载。')
  async function read(): Promise<ImageAdjustmentsSnapshot> {
    const [state, containers] = await Promise.all([store.snapshot(), ctx.get(formalContainerDirectoryService)?.listContainers()])
    const instances = new Map(state.instances.map(row => [row.id, row]))
    const enabled = new Map(state.bindings.filter(row => row.enabled).map(row => [row.containerId, instances.get(row.instanceId)]))
    return {
      revision: state.revision, containers: (containers ?? []).map(({ id, name }) => ({
        id, name, smaa: enabled.get(id)?.smaa ?? false, bloom: enabled.get(id)?.bloom ?? false,
      }))
    }
  }
  ctx.provide(imageAdjustmentsService, { read })
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'image-adjustments', reloadMode: 'hot-update', broadcastChannel: 'tunnel-image-adjustments',
    async resolveForLayout(ids) {
      const snapshot = await read()
      const byId = new Map(snapshot.containers.map(row => [row.id, row]))
      return { layoutState: snapshot, byContainer: Object.fromEntries(ids.map(id => {
        const row = byId.get(id)
        return [id, { data: { smaa: row?.smaa ?? false, bloom: row?.bloom ?? false } }]
      })) }
    },
  }))
  const id = 'image-adjustments'
  const manage = registerInstanceManagement(ctx, id, '图像调整', 30, store)
  ctx.effect(() => ensurePluginDetailRegistry(ctx).register({
    pluginId: id,
    runtimeConfig: () => ({ panelModuleUrl: '/twin/image-adjustments/assets/config-panel.js' })
  }))
  await registerInstanceAssets(ctx, id, ['config-panel.js', 'container-panel.js'])
  ctx.effect(() => registerProtectedResource(ctx, '/twin/image-adjustments', async () => new Response(null, {
    status: 302, headers: { location: '/twin/plugins?plugin=image-adjustments&tab=config', 'cache-control': 'no-store' },
  })))
  ctx.effect(() => registerProtectedHandler(ctx, imageAdjustmentsPath, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      allowOrigin(req)
      const path = new URL(req.url ?? '/', 'http://localhost').pathname.slice(imageAdjustmentsPath.length)
      if (!path && req.method !== 'GET') {
        res.setHeader('allow', 'GET')
        throw new HttpDomainError(405, '生效快照仅支持读取。')
      }
      res.end(JSON.stringify(path ? await manage(req, res, path) : await read()))
    } catch (error) {
      res.statusCode = error instanceof HttpDomainError ? error.status : 500
      res.end(JSON.stringify({ message: error instanceof HttpDomainError ? error.message : '图像调整操作失败。' }))
    }
  }, 'prefix'))
}
