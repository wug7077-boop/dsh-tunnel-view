import { readFile } from 'node:fs/promises'
import { ensureContainerConfigRegistry } from './container-config-registry.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { workspaceShellService } from './workspace-shell-contract.js'
import type { Context } from '@deepseek-ai/cordis'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { HttpDomainError } from './domain-error.js'
import { environmentService } from './scene-environment-contract.js'
import { registerSceneEnvironmentAudio } from './scene-environment-audio.js'
import { serializeSceneWrite } from './scene-config-write.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'

// 容器绑定与引用一律经环境服务登记的容器目录办理，这里不认识具体是哪几个场景插件。
export async function registerEnvironmentPresetAdmin(ctx: Context) {
  const assets = '/twin/environment/assets/'
  for (const file of ['config-panel.js', 'container-panel.js', 'environment-editor.js']) {
    const url = new URL('./web/' + (file === 'environment-editor.js' ? file : 'environment/' + file), import.meta.url)
    const body = await readFile(url, 'utf8')
    ctx.effect(() => registerProtectedResource(ctx, assets + file, async () => new Response(body, {
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' },
    })))
  }
  ctx.effect(() => ensurePluginDetailRegistry(ctx).register({
    pluginId: 'environment', runtimeConfig: () => ({ panelModuleUrl: assets + 'config-panel.js' }),
  }))
  ctx.effect(() => ensureContainerConfigRegistry(ctx).register({
    id: 'environment', title: '环境', order: 10, panelModuleUrl: assets + 'container-panel.js',
    async describeContainerBinding(id) {
      const service = ctx.tunnelSceneEnvironment
      const row = (await service.formalBindings()).find(row => row.id === id)
      if (!row) return null
      const preset = (await service.listOriginals()).presets.find(p => p.id === row.presetId)
      return (preset?.name ?? row.presetId) + (row.enabled ? '' : '（已停用）')
    },
    cleanupContainerBinding: id => ctx.tunnelSceneEnvironment.cleanupContainerBinding(id),
  }))
  ctx.effect(() => registerProtectedResource(ctx, '/twin/environment-presets', async request => {
    const params = new URLSearchParams({ plugin: 'environment', tab: 'config' })
    const incoming = new URL(request.url).searchParams
    for (const key of ['id', 'zone', 'theme', 'edit']) if (incoming.has(key)) params.set(key, incoming.get(key)!)
    return new Response(null, { status: 302, headers: { location: '/twin/plugins?' + params, 'cache-control': 'no-store' } })
  }))
  registerSceneEnvironmentAudio(ctx, '/twin/api/environment-presets/ambient-audio')
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/environment-presets', async request => {
    const headers = { 'cache-control': 'no-store' }
    try {
      const service = ctx.get(environmentService)
      if (!service) throw new HttpDomainError(503, '当前实例未启用环境预设插件。')
      const query = new URL(request.url).searchParams
      const id = query.get('id')
      if (query.has('orphans')) return Response.json({ orphans: await service.orphanBindings() }, { headers })
      if (query.get('bindings') === '1') return Response.json({ containers: await service.listBindings() }, { headers })
      if (id && query.get('references') === '1') {
        return Response.json({ references: await service.listReferences(id) }, { headers })
      }
      const result = id === null ? { ...await service.listOriginals(),
        formalOnline: Boolean(ctx.get(formalContainerDirectoryService, false)), verificationEnabled: Boolean(ctx.get(workspaceShellService, false)?.has('verification')) }
        : await service.readOriginal(id, query.get('zone') ?? undefined, query.get('theme') ?? undefined)
      return Response.json(result, { headers })
    } catch (error) {
      const known = error instanceof HttpDomainError
      return Response.json({ error: known ? error.message : '无法读取环境预设，请检查预设清单。' }, {
        status: known ? error.status : 500, headers,
      })
    }
  }))
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/environment-presets/save', async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      if (req.method !== 'POST') throw new HttpDomainError(405, '请用 POST 保存环境预设。')
      const service = ctx.get(environmentService)
      if (!service) throw new HttpDomainError(503, '当前实例未启用环境预设插件。')
      const input = await readInput(req, 128 * 1024)
      let result
      if (input.action === 'cleanup-orphans') {
        await service.cleanupOrphanBindings()
        result = { orphans: await service.orphanBindings() }
      } else if (input.action === 'bind') {
        const { containerId, kind, presetId, expectRevision } = input
        if ((input.enabled !== undefined && typeof input.enabled !== 'boolean') || typeof containerId !== 'string' || typeof kind !== 'string' ||
            (presetId !== null && typeof presetId !== 'string')) throw new HttpDomainError(400, '请选择容器与环境预设。')
        // 绑定让容器引用预设，须与预设删除同处全局锁；内部保存只取各自文件的锁，不会在同一路径上重入。
        result = await serializeSceneWrite(async () => {
          if (presetId !== null) await service.readOriginal(presetId)
          await service.saveBinding(kind, containerId, presetId, expectRevision, input.enabled !== false)
          return { containerId, presetId }
        })
      } else if (input.action === 'delete') {
        if (typeof input.id !== 'string' || !input.id) throw new HttpDomainError(400, '请指定环境预设。')
        result = await service.deleteOriginal(input.id, input.expectRevision)
      } else result = await service.saveOriginal(input)
      res.end(JSON.stringify(result))
    } catch (error) {
      const known = error instanceof HttpDomainError
      res.statusCode = known ? error.status : 500
      res.end(JSON.stringify({ error: known ? error.message : '无法保存环境预设。' }))
    }
  }))
}
