import type { Context } from '@deepseek-ai/cordis'
import {
  containerConfigRegistryService,
  type ContainerConfigContribution,
  type ContainerConfigRegistry,
} from './container-config-contract.js'

type Settled = PromiseSettledResult<unknown>

/** 各插槽并行执行并等全部结束后核对：有失败就点名抛出，已成功的保持原样，重试靠各插槽自身的幂等。 */
function assertSettled(contributions: readonly ContainerConfigContribution[], results: readonly Settled[],
  containerId: string, action: string) {
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [{ id: contributions[index].id, error: result.reason }] : [])
  if (failed.length) throw new Error(`容器「${containerId}」的${action}失败：${failed.map(({ id }) => id).join('、')}。`, { cause: failed })
}

/** 取得根作用域共享的容器配置插槽登记表；能力插件与正式场景可以任意先后装配。 */
export function ensureContainerConfigRegistry(ctx: Context): ContainerConfigRegistry {
  const root = ctx.root
  const existing = root.get(containerConfigRegistryService)
  if (existing) return existing

  const contributions = new Map<string, ContainerConfigContribution>()
  // 同序号按登记先后。
  const sorted = () => [...contributions.values()].sort((a, b) => a.order - b.order)
  const registry: ContainerConfigRegistry = {
    register(contribution) {
      const { id } = contribution
      if (contributions.has(id)) throw new Error(`容器配置插槽「${id}」已登记，请勿重复登记。`)
      contributions.set(id, contribution)
      let registered = true
      return () => {
        if (!registered) return
        registered = false
        contributions.delete(id)
      }
    },
    list: sorted,
    async describeBindings(containerId) {
      const entries = sorted()
      const results = await Promise.allSettled(entries.map(async entry => entry.describeContainerBinding(containerId)))
      assertSettled(entries, results, containerId, '绑定摘要读取')
      return entries.flatMap((entry, index) => {
        const result = results[index]
        return result.status === 'fulfilled' && result.value !== null
          ? [{ pluginId: entry.id, title: entry.title, summary: result.value }] : []
      })
    },
    async cleanupBindings(containerId) {
      const entries = sorted()
      const results = await Promise.allSettled(entries.map(async entry => entry.cleanupContainerBinding(containerId)))
      assertSettled(entries, results, containerId, '绑定清理')
    },
  }
  root.provide(containerConfigRegistryService, registry)
  return registry
}
