import type { Context } from '@deepseek-ai/cordis'
import { registerLinearSpanQuery } from './linear-span-query.js'

export const name = 'dsh-tunnel-view'
export const inject = ['webServer']

export function apply(ctx: Context): void {
  ctx.effect(() => registerLinearSpanQuery(ctx))
}
