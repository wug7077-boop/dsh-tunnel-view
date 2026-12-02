import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { registerFormalDialogueCapabilities } from './formal-dialogue-capabilities.js'
import { openFormalSceneStore } from './formal-scene-store.js'
import { containerConfigRegistryService } from './container-config-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { registerFormalScene } from './formal-scene.js'
import { registerAssemblyTool } from './formal-scene-tools.js'
import { registerViewportClients } from './formal-viewport-clients.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { formalEnvironmentBindingsService } from './scene-environment-bindings.js'
import { registerSceneEnvironmentAudio } from './scene-environment-audio.js'
import { environmentService } from './scene-environment-contract.js'
import { registerProtectedResource } from './web-resource.js'

export const name = 'dsh-tunnel-formal-scene'
export const inject = ['webServer', sceneAssetsService]

export interface Config {
  stateFile?: string
  storageConfigFile?: string
  environmentBindingsFile?: string
  spaceBindingsFile?: string
  /** 正式场景目录文件；未配置时使用随包的默认夹具。 */
  catalogFile?: string
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(formalEnvironmentBindingsService, false)) throw new Error('正式场景插件已在当前作用域装配，请勿重复挂载。')
  const store = await openFormalSceneStore(config ?? {}, () => ctx.get(containerConfigRegistryService, false))
  ctx.effect(() => store.close)
  const listContainers = async () => (await store.listContainers()).map(({ id, name, enabled, templateKind, revision }) =>
    ({ id, name: name.replace('|', '与'), enabled, templateKind, revision }))
  ctx.provide(formalContainerDirectoryService, {
    containers: (await listContainers()).map(({ id, name }) => ({ id, name })),
    listContainers, hasContainer: store.hasContainer,
  })
  // 配置插槽可能晚于正式场景装配，启动时未能补清的墓碑等插槽上线后再试。
  if (!await store.recover()) {
    let stopped = false
    let timer: NodeJS.Timeout
    const retry = async () => {
      if (!await store.recover().catch(() => false) && !stopped) timer = setTimeout(retry, 5000)
    }
    timer = setTimeout(retry, 5000)
    ctx.effect(() => () => { stopped = true; clearTimeout(timer) })
  }
  const bindings = registerFormalScene(ctx, store, config?.environmentBindingsFile)
  ctx.provide(formalEnvironmentBindingsService, bindings)
  await registerAdminPages(ctx, 'formal')
  // 会话能力登记不依赖 DSH 工具服务是否在线：缺依赖时工作台显示未装配原因。
  registerFormalDialogueCapabilities(ctx)
  const viewportClients = registerViewportClients(ctx, store.listLayouts)
  await ctx.inject(['tools'], scope => registerAssemblyTool(scope, viewportClients)).await()
  registerSceneEnvironmentAudio(ctx, '/twin/api/formal-scene/ambient-audio')
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene/environment-presets', async () => {
    const provider = ctx.get(environmentService)
    if (!provider) return Response.json({ presets: [] }, { headers: { 'cache-control': 'no-store' } })
    try {
      return Response.json(await provider.listOriginals(), { headers: { 'cache-control': 'no-store' } })
    } catch {
      return Response.json({ error: '无法读取环境预设目录。' }, { status: 503 })
    }
  }))
  // 环境插件早于或晚于本插件装配都一样：等它上线再登记容器引用，本插件停用时登记随之注销。
  await ctx.inject([environmentService], scope => {
    scope.effect(() => scope.tunnelSceneEnvironment.registerReferenceProvider({
      id: 'formal',
      async listBindings() {
        const { containers, revision, editable } = await bindings.read()
        return containers.map(row => ({ ...row, revision, editable }))
      },
      saveBinding: bindings.save,
    }))
  }).await()
}
