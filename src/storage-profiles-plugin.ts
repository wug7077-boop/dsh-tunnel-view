import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import type { PluginDiagnosticEvent } from './plugin-detail-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { registerInstanceAssets } from './plugin-instance-management.js'
import {
  storageProfilesApiPrefix,
  storageProfilesConfigModuleUrl,
  storageProfilesService,
  type ActiveStorageBadge,
  type StorageProfileInput,
  type StorageProfilesService,
  type StorageSyncRequest,
} from './storage-profiles-contract.js'
import {
  compareProfiles,
  createDefaultStorageBackendDriver,
  executeProfileSync,
  verifyProfileHealth,
  type StorageBackendDriver,
} from './storage-profiles-engine.js'
import { captureReloadCandidates, reloadStatefulPlugins, restoreReloadCandidates } from './storage-profiles-reloader.js'
import { validateProfileId, validateSyncScope } from './storage-profiles-rules.js'
import { openStorageProfilesStore } from './storage-profiles-store.js'
import {
  dshHomeDir,
  getActiveStorageOverride,
  setActiveStorageOverride,
} from './storage-settings.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'
import { ensureWorkspaceShell } from './workspace-shell.js'

export const name = 'dsh-tunnel-storage-profiles'
export const inject = ['webServer']

export interface Config {
  /** 持久化数据源清单的 JSON 文件路径，默认 ${DSH_HOME}/storage-profiles.json，测试可用 :memory:。 */
  stateFile?: string
  /** 激活数据源指针文件路径，默认 ${DSH_HOME}/active-storage-profile.json。 */
  pointerFile?: string
  /** 首次装配时预置的数据源列表。 */
  profiles?: StorageProfileInput[]
  /** 首次装配时默认激活的数据源 ID。 */
  defaultActiveId?: string
  /** 仅供测试注入数据库与对象库后端驱动。 */
  driver?: StorageBackendDriver
}

function toShellBadge(badge: ActiveStorageBadge | null) {
  if (!badge) return null
  const prefix = badge.role === 'remote' ? '远程库' : '本地库'
  const detail = [badge.databaseSummary, badge.objectStoreSummary].filter(Boolean).join(' | ')
  return {
    label: `${prefix} · ${badge.name}`,
    tone: badge.role,
    href: '/twin/plugins?plugin=storage-profiles&tab=config',
    title: detail || '本地 SQLite / 文件回退模式',
  } as const
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(storageProfilesService, false)) {
    throw new Error('数据源管理插件已在当前作用域装配，请勿重复挂载。')
  }

  const stateFile = config?.stateFile ?? join(dshHomeDir(), 'storage-profiles.json')
  const store = await openStorageProfilesStore({
    stateFile,
    pointerFile: config?.pointerFile,
    profiles: config?.profiles,
    defaultActiveId: config?.defaultActiveId,
  })
  const driver = config?.driver ?? createDefaultStorageBackendDriver()
  const shell = ensureWorkspaceShell(ctx)

  const events: PluginDiagnosticEvent[] = []
  const recordEvent = (message: string, level: PluginDiagnosticEvent['level'] = 'info', event?: string) => {
    events.push({ message, level, event, timestamp: new Date().toISOString() })
    if (events.length > 200) events.shift()
  }

  let operation: { kind: 'switch' | 'sync'; detail: string } | null = null

  async function applyRuntimeState() {
    const [override, badge] = await Promise.all([store.activeOverride(), store.activeBadge()])
    setActiveStorageOverride(ctx.root, override)
    shell.setEnvironmentBadge(toShellBadge(badge))
    return badge
  }

  await applyRuntimeState()
  ctx.effect(() => () => {
    setActiveStorageOverride(ctx.root, null)
    shell.setEnvironmentBadge(null)
  })

  await registerInstanceAssets(ctx, 'storage-profiles', ['config-panel.js', 'config-panel.css'])

  async function runExclusive<T>(kind: 'switch' | 'sync', detail: string, task: () => Promise<T>): Promise<T> {
    if (operation) {
      throw new HttpDomainError(409, `当前正在执行「${operation.detail}」，请等待完成后再试。`)
    }
    operation = { kind, detail }
    try {
      return await task()
    } finally {
      operation = null
    }
  }

  const service: StorageProfilesService = {
    async overview() {
      const [{ activeProfileId, profiles }, badge] = await Promise.all([store.list(), store.activeBadge()])
      return { activeProfileId, badge, profiles, operation }
    },
    activeBadge: () => store.activeBadge(),
    async verify(profileId) {
      const id = validateProfileId(profileId)
      const record = await store.getRecord(id)
      if (!record) throw new HttpDomainError(404, `找不到数据源「${id}」。`)
      const settings = record.mode === 'postgres-minio' ? (await store.resolveSettings(id)).settings : null
      const report = await verifyProfileHealth(record, settings, driver)
      recordEvent(
        `校验数据源「${record.name} (${id})」：${report.ok ? '通过' : '失败'}（PG=${report.postgres.ok ? 'OK' : 'ERR'}，对象库=${report.objectStore.ok ? 'OK' : 'ERR'}）`,
        report.ok ? 'info' : 'warn',
        'verify',
      )
      return report
    },
    async switchTo(profileId, options) {
      const id = validateProfileId(profileId)
      return runExclusive('switch', `切换至 ${id}`, async () => {
        const record = await store.getRecord(id)
        if (!record) throw new HttpDomainError(404, `找不到数据源「${id}」。`)
        if (record.role === 'remote' && options?.confirmRemote !== true) {
          throw new HttpDomainError(409, `「${record.name}」为远程数据源，切换前请二次确认（confirmRemote: true）。`)
        }
        const settings = record.mode === 'postgres-minio' ? (await store.resolveSettings(id)).settings : null
        const health = await verifyProfileHealth(record, settings, driver)
        if (!health.ok) {
          const reasons = [health.postgres.error, health.objectStore.error].filter(Boolean).join('；')
          recordEvent(`切换数据源「${record.name}」预检失败：${reasons}`, 'error', 'switch-preflight-failed')
          throw new HttpDomainError(503, `数据源「${record.name}」预检未通过，已中止切换：${reasons}`)
        }

        const previousOverride = getActiveStorageOverride(ctx.root) ?? null
        const snapshot = captureReloadCandidates(ctx)
        const { previousProfileId, override, badge } = await store.setActive(id)
        setActiveStorageOverride(ctx.root, override)
        try {
          const reloadedPlugins = await reloadStatefulPlugins(ctx, snapshot)
          shell.setEnvironmentBadge(toShellBadge(badge))
          recordEvent(
            `已切换至数据源「${record.name} (${id})」，热重载 ${reloadedPlugins.length} 个业务插件。`,
            record.role === 'remote' ? 'warn' : 'info',
            'switch',
          )
          return {
            activeProfileId: id,
            previousProfileId,
            badge: badge!,
            health,
            reloadedPlugins,
          }
        } catch (error) {
          // 热重载失败时回滚激活源，并按切换前捕获的完整候选列表恢复全部业务插件。
          setActiveStorageOverride(ctx.root, previousOverride)
          await store.setActive(previousProfileId).catch(() => {})
          await restoreReloadCandidates(snapshot).catch(() => {})
          await applyRuntimeState().catch(() => {})
          const message = error instanceof Error ? error.message : String(error)
          recordEvent(`切换至「${record.name}」后热重载失败，已回滚：${message}`, 'error', 'switch-rollback')
          throw new HttpDomainError(500, `切换数据源后重载业务插件失败，已回滚至原数据源：${message}`)
        }
      })
    },
    async compare(sourceId, targetId, options) {
      const srcId = validateProfileId(sourceId)
      const dstId = validateProfileId(targetId)
      if (srcId === dstId) throw new HttpDomainError(400, '源与目标不能是同一个数据源。')
      const [source, target] = await Promise.all([store.resolveSettings(srcId), store.resolveSettings(dstId)])
      const report = await compareProfiles(source, target, { verifySha256: Boolean(options?.verifySha256) }, driver)
      recordEvent(
        `双库对账（${report.direction}）：${report.inSync ? '完全一致' : `差异表 ${report.database.differingTables.length + report.database.sourceOnlyTables.length + report.database.targetOnlyTables.length}，差异对象 ${report.objectStore.sourceOnly.length + report.objectStore.differing.length + report.objectStore.targetOnly.length}`}`,
        report.inSync ? 'info' : 'warn',
        'compare',
      )
      return report
    },
    async sync(request: StorageSyncRequest) {
      const srcId = validateProfileId(request.sourceId)
      const dstId = validateProfileId(request.targetId)
      if (srcId === dstId) throw new HttpDomainError(400, '同步的源与目标不能是同一个数据源。')
      const scope = validateSyncScope(request.scope)
      const deleteExtraObjects = Boolean(request.deleteExtraObjects)
      const verifySha256 = Boolean(request.verifySha256)

      return runExclusive('sync', `${srcId} → ${dstId}`, async () => {
        const [source, target] = await Promise.all([store.resolveSettings(srcId), store.resolveSettings(dstId)])
        if (target.record.role === 'remote' && request.confirmTargetId !== target.record.id) {
          throw new HttpDomainError(
            409,
            `向远程数据源「${target.record.name} (${target.record.id})」执行上传覆盖同步需要二次确认，请提交 confirmTargetId="${target.record.id}"。`,
          )
        }
        const core = await executeProfileSync(source, target, { scope, deleteExtraObjects, verifySha256 }, driver)
        const current = await store.list()
        let reloadedPlugins: string[] = []
        if (current.activeProfileId === target.record.id) {
          reloadedPlugins = await reloadStatefulPlugins(ctx)
        }
        const summary = [
          core.database ? `同步 ${core.database.tablesSynced.length} 表 / ${core.database.rowsSynced} 行` : null,
          core.objectStore ? `复制 ${core.objectStore.copied} / 跳过 ${core.objectStore.skipped} / 删除 ${core.objectStore.deleted} 对象` : null,
          reloadedPlugins.length ? `重载 ${reloadedPlugins.length} 插件` : null,
        ].filter(Boolean).join('，')
        recordEvent(`同步完成（${core.direction}）：${summary}`, target.record.role === 'remote' ? 'warn' : 'info', 'sync')
        return { ...core, reloadedPlugins }
      })
    },
  }

  ctx.provide(storageProfilesService, service)

  ctx.effect(() => ensurePluginDetailRegistry(ctx).register({
    pluginId: 'storage-profiles',
    profileConfigSpecs: () => ({
      description: '维护多个仓库外 storage-config.*.json 命名数据源，支持预检切库、热重载业务插件、双库对账与本地↔远程双向覆盖同步。',
      fields: [
        { key: 'stateFile', description: '数据源目录 JSON 文件的绝对路径，省略时位于 ${DSH_HOME}/storage-profiles.json。' },
        { key: 'pointerFile', description: '激活数据源指针文件路径，默认 ${DSH_HOME}/active-storage-profile.json。' },
        { key: 'profiles', description: '首次启动预置的命名数据源列表（仅引用外部配置文件路径，不存明文凭据）。' },
        { key: 'defaultActiveId', description: '首次启动默认激活的数据源 ID。' },
      ],
    }),
    runtimeConfig: async () => {
      const overview = await service.overview()
      return {
        panelModuleUrl: storageProfilesConfigModuleUrl,
        values: {
          activeProfileId: overview.activeProfileId,
          profileCount: overview.profiles.length,
          profiles: overview.profiles.map(p => ({
            id: p.id, name: p.name, role: p.role, mode: p.mode,
            databaseSummary: p.databaseSummary, objectStoreSummary: p.objectStoreSummary, configValid: p.configValid,
          })),
        },
      }
    },
    diagnostics: async () => {
      const badge = await store.activeBadge()
      const summary = badge
        ? `当前激活：${badge.role === 'remote' ? '远程库' : '本地库'} · ${badge.name}（${badge.databaseSummary ?? badge.mode}）`
        : '当前跟随 Profile / 环境变量默认存储配置（未启用切库覆盖）'
      return { summary, events: [...events] }
    },
    clearDiagnostics: () => { events.length = 0 },
  }))

  ctx.effect(() => registerProtectedHandler(ctx, storageProfilesApiPrefix, async (req, res) => {
    const send = (status: number, message: string, data: unknown = null) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ code: status < 300 ? 0 : status, data, message }))
    }
    const allow = (...methods: string[]) => {
      if (methods.includes(req.method ?? 'GET')) return
      res.setHeader('allow', methods.join(', '))
      throw new HttpDomainError(405, `此接口只支持 ${methods.join(' / ')}。`)
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.slice(storageProfilesApiPrefix.length).replace(/\/$/, '')
      const method = req.method ?? 'GET'
      if (method !== 'GET') allowOrigin(req)

      if (path === '') {
        allow('GET')
        return send(200, 'ok', await service.overview())
      }
      if (path === '/active') {
        allow('GET')
        return send(200, 'ok', await service.activeBadge())
      }
      if (path === '/profiles') {
        allow('POST')
        const input = await readInput(req, 64 * 1024)
        const created = await store.create(input)
        recordEvent(`新增数据源「${created.name} (${created.id})」`, 'info', 'profile-create')
        return send(200, '已保存数据源。', created)
      }
      const profileMatch = /^\/profiles\/([^/]+)$/.exec(path)
      if (profileMatch) {
        const id = decodeURIComponent(profileMatch[1])
        allow('PUT', 'DELETE')
        const input = await readInput(req, 64 * 1024)
        if (method === 'PUT') {
          const updated = await store.update(id, input, input.expectRevision as number)
          const current = await store.list()
          if (current.activeProfileId === updated.id) await applyRuntimeState()
          recordEvent(`更新数据源「${updated.name} (${updated.id})」`, 'info', 'profile-update')
          return send(200, '已更新数据源。', updated)
        }
        await store.remove(id, input.expectRevision as number)
        recordEvent(`删除数据源「${id}」`, 'info', 'profile-delete')
        return send(200, '已删除数据源。', null)
      }
      const verifyMatch = /^\/profiles\/([^/]+)\/verify$/.exec(path)
      if (verifyMatch) {
        allow('POST')
        const id = decodeURIComponent(verifyMatch[1])
        const report = await service.verify(id)
        return send(200, report.ok ? '连通性与结构校验通过。' : '连通性或结构校验发现异常。', report)
      }
      if (path === '/switch') {
        allow('POST')
        const input = await readInput(req, 64 * 1024)
        const result = await service.switchTo(String(input.profileId ?? ''), {
          confirmRemote: input.confirmRemote === true,
        })
        return send(200, `已切换至「${result.badge.name}」。`, result)
      }
      if (path === '/reset-active') {
        allow('POST')
        return await runExclusive('switch', '恢复 Profile 默认配置', async () => {
          const { previousProfileId } = await store.setActive(null)
          setActiveStorageOverride(ctx.root, null)
          shell.setEnvironmentBadge(null)
          const reloadedPlugins = await reloadStatefulPlugins(ctx)
          recordEvent(`已解除切库覆盖（原激活：${previousProfileId ?? '无'}），恢复 Profile 默认存储并重载 ${reloadedPlugins.length} 个插件。`, 'info', 'reset-active')
          return send(200, '已恢复 Profile / 环境变量默认存储配置。', { previousProfileId, reloadedPlugins })
        })
      }
      if (path === '/compare') {
        allow('POST')
        req.setTimeout(0)
        res.setTimeout(0)
        const input = await readInput(req, 64 * 1024)
        const report = await service.compare(String(input.sourceId ?? ''), String(input.targetId ?? ''), {
          verifySha256: input.verifySha256 === true,
        })
        return send(200, report.inSync ? '两个数据源完全一致。' : '已完成双库对账，存在差异。', report)
      }
      if (path === '/sync') {
        allow('POST')
        req.setTimeout(0)
        res.setTimeout(0)
        const input = await readInput(req, 64 * 1024)
        const report = await service.sync({
          sourceId: String(input.sourceId ?? ''),
          targetId: String(input.targetId ?? ''),
          scope: validateSyncScope(input.scope),
          deleteExtraObjects: input.deleteExtraObjects === true,
          verifySha256: input.verifySha256 === true,
          confirmTargetId: typeof input.confirmTargetId === 'string' ? input.confirmTargetId : undefined,
        })
        return send(200, '同步已完成。', report)
      }
      throw new HttpDomainError(404, '找不到该数据源管理接口。')
    } catch (error) {
      if (error instanceof HttpDomainError) return send(error.status, error.message)
      ctx.logger.error(error)
      return send(500, '数据源管理操作失败，请查看 DSH 日志。')
    }
  }, 'prefix'))
}
