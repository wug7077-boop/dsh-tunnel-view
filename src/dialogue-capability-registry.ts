import type { Context } from '@deepseek-ai/cordis'
import {
  dialogueCapabilitiesService,
  type DialogueCapabilityProvider,
  type DialogueCapabilityRegistry,
  type RegisteredDialogueCapability,
} from './dialogue-workbench-contract.js'

function createRegistry(): DialogueCapabilityRegistry {
  const providers: DialogueCapabilityProvider[] = []
  const list = (): RegisteredDialogueCapability[] => providers.flatMap(provider => {
    // 状态按请求时重新计算：工具、资产等依赖可能在装配后上线或下线。
    let status
    try {
      status = provider.status()
    } catch {
      status = { available: false, missing: ['status'] }
    }
    return provider.capabilities.map(capability => ({
      ...capability,
      scope: provider.scope,
      available: status.available,
      missing: [...status.missing],
    }))
  })
  return {
    register(provider) {
      const ids = provider.capabilities.map(capability => capability.id)
      if (new Set(ids).size !== ids.length) throw new Error(`${provider.scope} 登记了重复的会话能力标识。`)
      const duplicate = providers.find(entry => entry.capabilities.some(capability => ids.includes(capability.id)))
      if (duplicate) {
        throw new Error(`已有相同能力由 ${duplicate.scope} 登记，请勿重复登记。`)
      }
      providers.push(provider)
      return () => {
        const index = providers.indexOf(provider)
        if (index >= 0) providers.splice(index, 1)
      }
    },
    list,
  }
}

/** 取得根作用域共享的能力登记表；业务插件与工作台可以任意先后装配。 */
export function ensureDialogueCapabilityRegistry(ctx: Context): DialogueCapabilityRegistry {
  const root = ctx.root
  const existing = root.get(dialogueCapabilitiesService)
  if (existing) return existing
  const registry = createRegistry()
  root.provide(dialogueCapabilitiesService, registry)
  return registry
}
