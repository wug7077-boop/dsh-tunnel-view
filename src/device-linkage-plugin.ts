import { registerAdminPages } from './admin-pages.js'
import type { Context } from '@deepseek-ai/cordis'
import { stateLabels } from './device-state-rules.js'
import { deviceProfiles, dataSourcesService } from './device-runtime-contract.js'
import { deviceRoutes, diagnostics, ensurePhysicalDictionaryRoute, storageFor, streaming } from './device-plugin-support.js'
import { identifier, openRevisionTables } from './revision-table.js'
import { isResource, linkageTables, type LinkageRows } from './device-linkage/store.js'
import { createRuntime } from './device-linkage/runtime.js'
import { createStreams } from './device-linkage/stream.js'
import { engineeringBusinessService, engineeringObjectsService } from './engineering-objects-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { sceneAssetsService } from './scene-assets-contract.js'
import { ensureBusinessDetails } from './business-detail-registry.js'
import { HttpDomainError } from './domain-error.js'
import { registerInstanceAssets } from './plugin-instance-management.js'
import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import { registerProtectedHandler, readInput } from './web-resource.js'

export const name = 'dsh-tunnel-device-linkage'
export const inject = ['webServer']
const base = '/twin/api/device-runtime'
export interface Config {
  stateFile?: string
  storageConfigFile?: string
  staleMs?: number
  commandTimeoutMs?: number
  heartbeatMs?: number
}
export async function apply(ctx: Context, config: Config = {}) {
  const ttl = config.staleMs ?? 15000,
    timeout = config.commandTimeoutMs ?? 10000,
    pulse = config.heartbeatMs ?? 15000
  if (![ttl, timeout, pulse].every((v) => Number.isSafeInteger(v) && v >= 1)) throw new Error('计时参数无效。')
  const db = await openRevisionTables<LinkageRows>(storageFor('device-linkage', config, ctx.root), linkageTables)
  ctx.effect(() => () => db.close())
  const log = diagnostics(ctx, 'device-linkage', () => ({
    staleMs: ttl,
    commandTimeoutMs: timeout,
    streamCount: streams.count,
  }))
  const runtime = createRuntime(ctx, db, ttl, timeout, log)
  ctx.effect(() => () => runtime.dispose())
  const streams = createStreams(ctx, runtime)
  ctx.effect(() => () => streams.close())
  await ctx
    .inject([dataSourcesService], (scope) => {
      scope.effect(() => runtime.attach(scope.get(dataSourcesService)!))
    })
    .await()
  const refresh = () => runtime.refresh().catch(() => log('设备配置暂不可验证'))
  for (const service of [
    engineeringBusinessService,
    engineeringObjectsService,
    sceneAssetsService,
    formalContainerDirectoryService,
  ] as const) {
    await ctx
      .inject([service], (scope) => {
        void refresh()
        if (service === engineeringBusinessService)
          scope.effect(() =>
            scope.get(engineeringBusinessService)!.subscribe(() => {
              void refresh()
            }),
          )
        scope.effect(() => () => {
          void refresh()
        })
      })
      .await()
  }
  await runtime.refresh()
  function interval(fn: () => void, ms: number) {
    ctx.effect(() => {
      const t = setInterval(fn, ms)
      t.unref()
      return () => clearInterval(t)
    })
  }
  interval(runtime.expire, Math.min(ttl, 500))
  interval(streams.heartbeat, pulse)
  interval(() => {
    void refresh()
  }, 5000)
  ctx.effect(() =>
    ensureBusinessDetails(ctx).register({
      key: 'device-linkage',
      title: '物理实时状态',
      snapshot(id) {
        const row = runtime.snapshot().find((r) => r.businessInstanceId === id && r.diagnostic === 'bound')
        if (!row) return null
        return {
          title: '物理实时状态',
          badge: row.state,
          badgeLabel: stateLabels[row.state],
          tone: row.state === 'fault' ? 'danger' : row.quality === 'good' ? 'success' : 'warning',
          linkLabel: '去设备联动配置 / 控制',
          sourceMode: row.sourceMode,
          deviceId: row.deviceId,
          quality: row.quality,
          sampleAt: row.sampleAt,
          asOf: row.asOf,
          fields: [
            { label: '物理设备 ID', value: row.externalDeviceKey },
            { label: '端点', value: row.activeEndpointId },
            { label: '来源', value: row.sourceMode === 'simulator' ? '模拟端点' : '平台网关端点' },
            { label: '采样时间', value: row.sampleAt ? new Date(row.sampleAt).toISOString() : '尚无采样' },
            { label: '质量', value: row.quality },
            ...row.fields.map((p) => ({ label: p.label, value: String(p.value ?? '—') + (p.unit ? ' ' + p.unit : '') })),
          ],
          href: '/twin/device-linkage?businessId=' + encodeURIComponent(id),
        }
      },
    }),
  )
  ctx.effect(() =>
    ensureSceneSlotContributorRegistry(ctx).register({
      key: 'device-linkage',
      reloadMode: 'hot-update',
      broadcastChannel: 'tunnel-device-linkage',
      async resolveForLayout(ids, context) {
        const directory = ctx.get(formalContainerDirectoryService, false)
        const parts = await Promise.all(
          ids.map(async (containerId) => {
            const generation = context?.containers.get(containerId)?.generation ?? ''
            const members = context?.placementIds
              ? await context.placementIds(containerId)
              : new Set((await directory?.readMembers?.({ containerId }))?.members.map((m) => m.placementId) ?? [])
            const bindings = runtime
              .snapshot()
              .filter((row) => row.actions.length > 0 && row.placementId !== null && members.has(row.placementId))
              .map((row) => ({
                businessInstanceId: row.businessInstanceId,
                placementId: row.placementId,
                profileKey: row.profileKey,
                ...row.plan,
                ...(!row.legacy ? { actionRoles: [...new Set(row.actions.map(a => a.role))] } : {}),
              }))
            const params = context?.layoutId
              ? { view: 'scene', layoutId: context.layoutId }
              : { view: 'scene', containerId, generation }
            return [
              containerId,
              {
                modelExtension: true,
                data: {
                  bindings,
                  streamUrl:
                    base +
                    '/stream?' +
                    new URLSearchParams(Object.entries(params).filter((e) => e[1] !== undefined) as string[][]),
                },
                extensionModuleUrl: '/twin/device-linkage/assets/viewport-extension.js',
              },
            ]
          }),
        )
        return { byContainer: Object.fromEntries(parts) }
      },
    }),
  )
  ctx.effect(() =>
    registerProtectedHandler(ctx, '/twin/device-runtime', async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' }).end()
        return
      }
      res
        .writeHead(302, { location: '/twin/device-linkage' + new URL(req.url ?? '/', 'http://localhost').search })
        .end()
    }),
  )
  await ensurePhysicalDictionaryRoute(ctx)
  await registerAdminPages(ctx, 'deviceLinkage')
  await registerInstanceAssets(ctx, 'device-linkage', ['viewport-extension.js'])
  deviceRoutes(ctx, base, async (method, path, params, req, res) => {
    const key = path.slice(1)
    if (method === 'GET' && key === 'profiles') return deviceProfiles
    if (method === 'GET' && key === 'stream') {
      await streams.open(res, params)
      return streaming
    }
    if (method === 'GET' && key === 'snapshot') return streams.snapshot(params)
    if (method === 'GET' && key === 'module-snapshot') {
      const id = Number(params.get('metaModelId'))
      if (!Number.isSafeInteger(id) || id < 1) throw new HttpDomainError(400, '元模型 ID 无效。')
      const assets = ctx.get(sceneAssetsService, false)
      if (!assets?.readModuleSnapshots) throw new HttpDomainError(503, '资产服务不可验证。')
      return (await assets.readModuleSnapshots([id]))[0] ?? null
    }
    if (method === 'POST' && key === 'commands') return runtime.submit(await readInput(req))
    if (method === 'GET' && key === 'commands') return runtime.activeCommand(identifier(params.get('bindingId')))
    if (method === 'GET' && key.startsWith('commands/')) return runtime.getCommand(identifier(key.slice(9)))
    if (method === 'POST' && key === 'role-maps/confirm') {
      const input = await readInput(req),
        row = (await db.list('role-maps')).find((r) => r.id === input.id)
      const snapshot = row && (await ctx.get(sceneAssetsService, false)?.readModuleSnapshots?.([row.metaModelId]))?.[0]
      const module = snapshot?.modules.find((m) => m.moduleKey === row?.moduleKey)
      if (
        !row ||
        !snapshot?.published ||
        !module ||
        input.sha256 !== snapshot.published.sha256 ||
        input.moduleRevision !== module.revision ||
        module.resourceVersionId !== snapshot.published.versionId
      )
        throw new HttpDomainError(409, '预览摘要与当前模块不符。')
      return runtime.mutate(
        'role-maps',
        {
          ...row,
          expectRevision: input.expectRevision,
          confirmedModelSha: input.sha256,
          confirmedModuleRevision: input.moduleRevision,
        },
        false,
      )
    }
    if (isResource(key)) {
      if (method === 'GET' && key === 'bindings')
        return (await db.list('bindings'))
          .filter(
            (row) =>
              (!params.has('businessId') || row.businessId === params.get('businessId')) &&
              (!params.has('placementId') || row.expectedPlacementId === Number(params.get('placementId'))),
          )
          .map((b) => ({ ...b, ...(b.pairing ?? runtime.snapshot().find((s) => s.id === b.id)?.pairing) }))
      if (method === 'GET') return db.list(key)
      if (method === 'PUT' || method === 'DELETE') return runtime.mutate(key, await readInput(req), method === 'DELETE')
    }
    throw new HttpDomainError(404, '设备联动接口不存在。')
  })
}
