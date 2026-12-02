import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openMileageConfigStore, type MileageConfigStore } from './mileage-config-store.js'
import { registerMileageConfig } from './mileage-config-http.js'
import { loadLineSnapshots, type LineBaseline } from './line-snapshot.js'
import { registerLinearSpanQuery } from './linear-span-query.js'
import { registerAdminPages } from './admin-pages.js'
import { ensureWorkspaceShell } from './workspace-shell.js'
import { mountLegacyBundle, type LegacyConfig } from './legacy-bundle-plugin.js'

export const name = 'dsh-tunnel-view'
export const inject = ['webServer']

export interface Config extends LegacyConfig {
  lineSnapshotFile?: string
  lineSnapshotFiles?: string[]
  mileageStorageConfigFile?: string
  mileageStateFile?: string | null
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const shell = ensureWorkspaceShell(ctx)
  if (shell.has('line')) throw new Error('主插件已在当前作用域装配，请勿重复挂载。')
  // 旧组合的装配已由 legacy-bundle 承担时，主入口不再重复装配。
  if (shell.has('environment')) throw new Error('legacy-bundle 已在当前作用域装配，主插件与它只能装配一个。')
  // 线路域是主入口自己的页面；线路快照与查询接口见下，组合装配交给 legacy-bundle。
  await registerAdminPages(ctx, 'line')
  const files = config?.lineSnapshotFiles
  if (files !== undefined && !Array.isArray(files)) {
    throw new Error('lineSnapshotFiles 必须是线路快照路径列表')
  }
  const first = config?.lineSnapshotFile
  const paths = first === undefined ? files ?? [] : [first, ...(files ?? [])]
  let mileageStore: MileageConfigStore | undefined
  let readBaseline: ((id: number) => LineBaseline | null) | undefined
  if (paths.length > 0) {
    if (config?.mileageStateFile !== null) {
      const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
      const store = await openMileageConfigStore({
        stateFile: config?.mileageStateFile ?? join(home, 'data', 'mileage-calibration.sqlite'),
        storageConfigFile: config?.mileageStorageConfigFile,
      })
      ctx.effect(() => () => { void store.close() })
      mileageStore = store
    }
    const source = await loadLineSnapshots(paths, mileageStore)
    readBaseline = source.readBaseline
    ctx.provide('tunnelLineSnapshots', source)
  }
  ctx.effect(() => registerMileageConfig(ctx, mileageStore, readBaseline))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'lines'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'spans'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'chainage'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'segment'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'calibration'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'reference'))
  ctx.effect(() => registerLinearSpanQuery(ctx, 'bendConfig'))
  await mountLegacyBundle(ctx, config)
}
