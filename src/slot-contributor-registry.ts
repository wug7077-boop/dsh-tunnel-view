import type { Context } from '@deepseek-ai/cordis'
import { sceneSlotContributorService, type SceneSlotContributorRegistry, type SceneSlotContributor,
  type SceneSlotLayoutContribution, type SceneSlotResolveContext } from './slot-contributor-contract.js'

export function ensureSceneSlotContributorRegistry(ctx: Context): SceneSlotContributorRegistry {
  const existing = ctx.root.get(sceneSlotContributorService)
  if (existing) return existing
  const entries = new Map<string, SceneSlotContributor>()
  const registry: SceneSlotContributorRegistry = {
    register(entry) {
      const { key } = entry
      if (entries.has(key)) throw new Error(`槽位贡献者「${key}」已登记。`)
      entries.set(key, entry)
      let active = true
      return () => {
        if (active) entries.delete(key)
        active = false
      }
    },
    list: () => [...entries.values()],
  }
  ctx.root.provide(sceneSlotContributorService, registry)
  return registry
}

export async function resolveSceneSlotContributors(registry: SceneSlotContributorRegistry | undefined,
  ids: readonly string[], context?: SceneSlotResolveContext) {
  const entries = registry?.list() ?? []
  const results = await Promise.allSettled(entries.map(async entry => entry.resolveForLayout(ids, context)))
  return entries.map(({ key, reloadMode, broadcastChannel }, index) => {
    const result = results[index]
    const value: SceneSlotLayoutContribution = result.status === 'fulfilled' ? result.value : {
      layoutState: null,
      byContainer: Object.fromEntries(ids.map(id => [id, { issues: [{ message: `暂时无法读取槽位贡献「${key}」。` }] }])),
    }
    return { key, reloadMode, broadcastChannel, ...value }
  })
}
