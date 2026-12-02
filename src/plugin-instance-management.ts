import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { readFile } from 'node:fs/promises'
import { ensureContainerConfigRegistry } from './container-config-registry.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import type { openPluginInstanceStore } from './plugin-instance-store.js'
import { HttpDomainError } from './domain-error.js'
import { readInput, registerProtectedResource } from './web-resource.js'

export async function registerInstanceAssets(ctx: Context, pluginId: string, files: string[]) {
  for (const file of files) {
    const content = await readFile(new URL('./web/' + pluginId + '/' + file, import.meta.url))
    ctx.effect(() => registerProtectedResource(ctx, '/twin/' + pluginId + '/assets/' + file, async () =>
      new Response(content, {
        headers: {
          'content-type': (file.endsWith('.css') ? 'text/css' : 'application/javascript') + '; charset=utf-8',
          'cache-control': 'no-store'
        }
      })))
  }
}

export function registerInstanceManagement(ctx: Context, id: string, title: string, order: number,
  store: Awaited<ReturnType<typeof openPluginInstanceStore>>) {
  const directory = () => ctx.get(formalContainerDirectoryService) ?? fail(503, '正式容器目录离线。')
  const binding = async (containerId: string) => {
    const snapshot = await store.snapshot()
    const row = snapshot.bindings.find(item => item.containerId === containerId)
    return { binding: row ?? null, instances: snapshot.instances }
  }
  ctx.effect(() => ensureContainerConfigRegistry(ctx).register({
    id, title, order, panelModuleUrl: '/twin/' + id + '/assets/container-panel.js',
    describeContainerBinding: store.describeBinding,
    cleanupContainerBinding: containerId => store.removeBinding(containerId),
  }))
  function fail(status: number, message: string): never { throw new HttpDomainError(status, message) }
  return async (req: IncomingMessage, path: string) => {
    const method = req.method
    const input = () => readInput(req, 64 * 1024)
    const parts = path.split('/').slice(1).map(decodeURIComponent)
    const [area, key, action] = parts
    if (area === 'instances') {
      if (parts.length === 1 && method === 'POST') return store.saveInstance(undefined, await input())
      if (parts.length <= 2 && method === 'GET') {
        const { instances } = await store.snapshot()
        return key ? instances.find(instance => instance.id === key) ?? fail(404, '找不到实例。') : instances
      }
      if (key && parts.length === 2) {
        if (method === 'PUT' || method === 'PATCH') return store.saveInstance(key, await input())
        if (method === 'DELETE') { await store.removeInstance(key, (await input()).expectRevision); return null }
      }
      if (key && parts.length === 3 && action === 'copy' && method === 'POST') return store.saveInstance(key, await input(), true)
    } else if (area === 'bindings' && parts.length === 2 && key) {
      if (!await directory().hasContainer(key)) fail(404, '找不到正式容器。')
      if (method === 'GET') return binding(key)
      if (method === 'PUT') {
        const saved = await store.saveBinding(key, await input())
        // Deletion may have finished its cleanup while this request was waiting to write.
        if (!await directory().hasContainer(key)) {
          await store.removeBinding(key, saved.revision)
          fail(404, '找不到正式容器。')
        }
        return saved
      }
      if (method === 'DELETE') {
        const { expectRevision } = await input()
        if (expectRevision === undefined) fail(400, '请提供绑定修订。')
        await store.removeBinding(key, expectRevision)
        return null
      }
    } else if ((path === '/orphans' && method === 'GET') || (path === '/orphans/cleanup' && method === 'POST')) {
      const dir = directory()
      const { bindings } = await store.snapshot()
      const ids = new Set((await dir.listContainers()).map(c => c.id))
      const orphans = bindings.filter(row => !ids.has(row.containerId))
      if (method === 'POST') {
        const removed = []
        for (const row of orphans) {
          if (await directory().hasContainer(row.containerId)) continue
          await store.removeBinding(row.containerId, row.revision)
          removed.push(row)
        }
        return removed
      }
      return orphans
    } else fail(404, '找不到管理接口。')
    fail(405, '此接口不支持该操作。')
  }
}
