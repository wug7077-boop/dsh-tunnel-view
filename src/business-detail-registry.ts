import type { Context } from '@deepseek-ai/cordis'
import {
  businessDetailService,
  type BusinessDetailProvider,
  type BusinessDetailRegistry,
} from './business-detail-contract.js'
import { registerProtectedResource } from './web-resource.js'
export function ensureBusinessDetails(ctx: Context): BusinessDetailRegistry {
  const existing = ctx.root.get(businessDetailService)
  if (existing) return existing
  const providers = new Map<string, BusinessDetailProvider>()
  const service: BusinessDetailRegistry = {
    register(provider) {
      if (providers.has(provider.key)) throw new Error('详情贡献重复。')
      providers.set(provider.key, provider)
      return () => {
        providers.delete(provider.key)
      }
    },
    discover: () => [...providers.values()].map(({ key, title }) => ({ key, title })),
    async snapshot(id) {
      const results = await Promise.allSettled([...providers.values()].map(async (p) => p.snapshot(id)))
      return results.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []))
    },
  }
  ctx.root.provide(businessDetailService, service)
  return service
}
export function registerBusinessDetails(ctx: Context) {
  const service = ensureBusinessDetails(ctx)
  ctx.effect(() =>
    registerProtectedResource(ctx, '/twin/api/business-detail-contributions', async (req) => {
      if (req.method !== 'GET')
        return Response.json(
          { code: 405, data: null, message: '只支持只读查询。' },
          { status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' } },
        )
      const id = new URL(req.url).searchParams.get('businessId')
      return Response.json(
        { code: 0, data: id === null ? service.discover() : await service.snapshot(id), message: 'ok' },
        { headers: { 'cache-control': 'no-store' } },
      )
    }),
  )
}
