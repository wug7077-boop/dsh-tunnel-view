import type { Context } from '@deepseek-ai/cordis'
import { loadLineSnapshot } from './line-snapshot.js'
import { registerLinearSpanQuery } from './linear-span-query.js'

export const name = 'dsh-tunnel-view'
export const inject = ['webServer']

export interface Config {
  lineSnapshotFile?: string
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (config?.lineSnapshotFile !== undefined) {
    const source = await loadLineSnapshot(config.lineSnapshotFile)
    ctx.provide('tunnelLineSnapshots', source)
  }
  ctx.effect(() => registerLinearSpanQuery(ctx, 'spans'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'chainage'))
}
