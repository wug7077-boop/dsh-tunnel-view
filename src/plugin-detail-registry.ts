import type { Context } from '@deepseek-ai/cordis'
import { pluginDetailRegistryService, type PluginDetailProvider, type PluginDetailRegistry } from './plugin-detail-contract.js'

/** 首个消费者或提供方建立登记表，提供方用自身的 effect 管理单条登记的生命周期。 */
export function ensurePluginDetailRegistry(ctx: Context): PluginDetailRegistry {
  const root = ctx.root
  const existing = root.get(pluginDetailRegistryService)
  if (existing) return existing

  const providers = new Map<string, PluginDetailProvider>()
  const registry: PluginDetailRegistry = {
    register(provider) {
      const { pluginId } = provider
      if (providers.has(pluginId)) throw new Error(`插件 ${pluginId} 的详情已登记，请勿重复登记。`)
      providers.set(pluginId, provider)
      let registered = true
      return () => {
        if (!registered) return
        registered = false
        providers.delete(pluginId)
      }
    },
    get: pluginId => providers.get(pluginId),
  }
  root.provide(pluginDetailRegistryService, registry)
  return registry
}
