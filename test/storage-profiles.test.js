import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as dictionaries from 'dsh-tunnel-view/dictionaries'
import * as imageAdjustments from 'dsh-tunnel-view/image-adjustments'
import * as pluginManager from 'dsh-tunnel-view/plugin-manager'
import * as storageProfiles from 'dsh-tunnel-view/storage-profiles'
import {
  storageProfilesApiPrefix,
  storageProfilesConfigModuleUrl,
  storageProfilesService,
} from 'dsh-tunnel-view/storage-profiles-contract'
import {
  areObjectsEquivalent,
  compareInventories,
  isMultipartEtag,
  isPlainMd5Etag,
  redactDatabaseUrl,
  redactObjectStore,
  topologicalSortTables,
  validateProfileId,
} from '../dist/storage-profiles-rules.js'
import {
  getActiveStorageOverride,
  resolveEffectiveStorageConfigFile,
} from '../dist/storage-settings.js'

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex')

function makeMemoryWorld(initial = {}) {
  return {
    pgOnline: initial.pgOnline ?? true,
    pgError: initial.pgError ?? 'connection refused',
    objOnline: initial.objOnline ?? true,
    objError: initial.objError ?? 'bucket missing',
    tables: structuredClone(initial.tables ?? []),
    foreignKeys: structuredClone(initial.foreignKeys ?? []),
    objects: new Map(Object.entries(initial.objects ?? {}).map(([k, v]) => [k, Buffer.from(v)])),
  }
}

function createMockDriver(worldsByDbUrl) {
  const worldOf = settings => {
    const world = worldsByDbUrl.get(settings.databaseUrl)
    if (!world) throw new Error(`未注册的模拟世界：${settings.databaseUrl}`)
    return world
  }
  const digestRows = rows => {
    const sorted = rows.map(r => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort()
    return sha256Hex(sorted.join('\n')).slice(0, 16)
  }
  return {
    async inspectPostgres(settings) {
      const world = worldOf(settings)
      if (!world.pgOnline) {
        return {
          ok: false, latencyMs: 2, summary: redactDatabaseUrl(settings.databaseUrl),
          schemaExists: false, tables: [], error: world.pgError,
        }
      }
      return {
        ok: true, latencyMs: 3, summary: redactDatabaseUrl(settings.databaseUrl),
        schemaExists: world.tables.length > 0,
        tables: world.tables.map(t => ({
          name: t.name,
          rows: t.rows.length,
          maxRevision: t.rows.length && 'revision' in t.rows[0]
            ? Math.max(...t.rows.map(r => Number(r.revision))) : null,
          digest: digestRows(t.rows),
        })),
        error: null,
      }
    },
    async inspectObjectStore(settings) {
      const world = worldOf(settings)
      if (!world.objOnline) {
        return {
          ok: false, latencyMs: 2, summary: redactObjectStore(settings.objectStore),
          bucketExists: false, objectCount: 0, totalBytes: 0, error: world.objError,
        }
      }
      let totalBytes = 0
      for (const buf of world.objects.values()) totalBytes += buf.length
      return {
        ok: true, latencyMs: 2, summary: redactObjectStore(settings.objectStore),
        bucketExists: true, objectCount: world.objects.size, totalBytes, error: null,
      }
    },
    async listObjects(settings, withSha256) {
      const world = worldOf(settings)
      if (!world.objOnline) throw new Error(world.objError)
      return [...world.objects.entries()].map(([key, buf]) => ({
        key,
        size: buf.length,
        etag: createHash('md5').update(buf).digest('hex'),
        sha256: withSha256 ? sha256Hex(buf) : null,
      }))
    },
    async snapshotDatabase(settings) {
      const world = worldOf(settings)
      if (!world.pgOnline) throw new Error(world.pgError)
      return {
        schemaExists: world.tables.length > 0,
        tables: structuredClone(world.tables),
        foreignKeys: structuredClone(world.foreignKeys),
      }
    },
    async applyDatabaseSnapshot(settings, snapshot) {
      const world = worldOf(settings)
      if (!world.pgOnline) throw new Error(world.pgError)
      const order = topologicalSortTables(snapshot.tables.map(t => t.name), snapshot.foreignKeys)
      const existingNames = new Set(world.tables.map(t => t.name))
      const tablesCreated = order.filter(name => !existingNames.has(name))
      const byName = new Map(snapshot.tables.map(t => [t.name, t]))
      let rowsSynced = 0
      world.tables = order.map(name => {
        const snap = structuredClone(byName.get(name))
        rowsSynced += snap.rows.length
        return snap
      })
      world.foreignKeys = structuredClone(snapshot.foreignKeys)
      return { tablesCreated, tablesSynced: order, rowsSynced }
    },
    async syncObjects(source, target, options) {
      const src = worldOf(source)
      const dst = worldOf(target)
      if (!src.objOnline) throw new Error(src.objError)
      if (!dst.objOnline) throw new Error(dst.objError)
      let copied = 0
      let skipped = 0
      let deleted = 0
      let bytesCopied = 0
      for (const [key, buf] of src.objects.entries()) {
        const existing = dst.objects.get(key)
        const same = existing && (options.verifySha256
          ? sha256Hex(existing) === sha256Hex(buf)
          : existing.length === buf.length && createHash('md5').update(existing).digest('hex') === createHash('md5').update(buf).digest('hex'))
        if (same) {
          skipped++
        } else {
          dst.objects.set(key, Buffer.from(buf))
          copied++
          bytesCopied += buf.length
        }
      }
      if (options.deleteExtraObjects) {
        for (const key of [...dst.objects.keys()]) {
          if (!src.objects.has(key)) {
            dst.objects.delete(key)
            deleted++
          }
        }
      }
      return { copied, skipped, deleted, bytesCopied, verifiedSha256: options.verifySha256 }
    },
  }
}

async function openServer(t, ctx = new Context()) {
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.equal(route.auth, 'required', route.path)
      assert.ok(!routes.has(route.path), `路由重复注册：${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  t.after(() => ctx.fiber.dispose())
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes.get(url.pathname) ?? [...routes.values()].find(candidate =>
      candidate.kind === 'prefix' && (url.pathname === candidate.path || url.pathname.startsWith(candidate.path + '/')))
    if (route?.handler) return route.handler(req, res)
    if (!route) return res.writeHead(404).end()
    const response = await route.resource(new Request(url, { method: req.method }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const request = (path, options = {}) => {
    const method = options.method ?? 'GET'
    const headers = { ...(method !== 'GET' ? { origin: baseUrl } : {}), ...(options.headers ?? {}) }
    return fetch(baseUrl + path, { ...options, method, headers })
  }
  async function api(path, { method = 'GET', body, status = 200, headers } = {}) {
    const response = await request(storageProfilesApiPrefix + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(headers ?? {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await response.json()
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.status, status, JSON.stringify(json))
    assert.equal(json.code, status < 300 ? 0 : status)
    return json
  }
  return { ctx, routes, baseUrl, request, api }
}

async function writeConfigFixture(dir, filename, { dbUrl, endPoint, port, bucket, useSSL = false }) {
  const file = join(dir, filename)
  await writeFile(file, JSON.stringify({
    databaseUrl: dbUrl,
    objectStore: {
      endPoint,
      port,
      useSSL,
      accessKey: 'SUPER_SECRET_ACCESS_KEY',
      secretKey: 'SUPER_SECRET_PRIVATE_KEY',
      bucket,
    },
  }), { mode: 0o600 })
  return file
}

test('数据源纯规则：ID 校验、凭据脱敏、外键拓扑排序与环路拦截', () => {
  assert.equal(validateProfileId('ecs-remote_01'), 'ecs-remote_01')
  assert.throws(() => validateProfileId('Bad ID!'), /数据源 ID/)

  assert.equal(
    redactDatabaseUrl('postgresql://admin:TopSecret123@10.0.0.8:5432/tunnel_prod?sslmode=require'),
    '10.0.0.8:5432/tunnel_prod',
  )
  assert.doesNotMatch(
    redactDatabaseUrl('postgresql://admin:TopSecret123@10.0.0.8:5432/tunnel_prod'),
    /admin|TopSecret123/,
  )
  assert.equal(
    redactObjectStore({ endPoint: 'ecs.internal', port: 9000, useSSL: true, bucket: 'tunnel-assets' }),
    'https://ecs.internal:9000/tunnel-assets',
  )

  const sorted = topologicalSortTables(
    ['terrain_container_bindings', 'terrain_instances', 'terrain_versions', 'terrain_models'],
    [
      { child: 'terrain_versions', parent: 'terrain_models' },
      { child: 'terrain_instances', parent: 'terrain_models' },
      { child: 'terrain_container_bindings', parent: 'terrain_instances' },
    ],
  )
  assert.ok(sorted.indexOf('terrain_models') < sorted.indexOf('terrain_versions'))
  assert.ok(sorted.indexOf('terrain_models') < sorted.indexOf('terrain_instances'))
  assert.ok(sorted.indexOf('terrain_instances') < sorted.indexOf('terrain_container_bindings'))

  assert.throws(
    () => topologicalSortTables(['a', 'b'], [{ child: 'a', parent: 'b' }, { child: 'b', parent: 'a' }]),
    /循环外键依赖/,
  )

  const diff = compareInventories(
    { id: 'remote', name: '远程库', role: 'remote' },
    { id: 'local', name: '本地库', role: 'local' },
    [{ name: 't1', rows: 2, maxRevision: 3, digest: 'aaa' }, { name: 't2', rows: 1, maxRevision: 1, digest: 'bbb' }],
    [{ name: 't1', rows: 2, maxRevision: 2, digest: 'ccc' }],
    [{ key: 'a.glb', size: 10, etag: 'e1' }, { key: 'b.glb', size: 20, etag: 'e2' }],
    [{ key: 'a.glb', size: 10, etag: 'e1' }, { key: 'extra.glb', size: 5, etag: 'e3' }],
    false,
  )
  assert.equal(diff.inSync, false)
  assert.deepEqual(diff.database.sourceOnlyTables, ['t2'])
  assert.deepEqual(diff.database.differingTables, ['t1'])
  assert.equal(diff.objectStore.matchedCount, 1)
  assert.deepEqual(diff.objectStore.sourceOnly.map(x => x.key), ['b.glb'])
  assert.deepEqual(diff.objectStore.targetOnly.map(x => x.key), ['extra.glb'])

  // 多段上传 ETag (-N) 与单段 MD5 ETag 核验规则
  const plainMd5 = 'ca1452f5fb7b1717c0cc64193eb82ea2'
  const multipartEtag = '3d0df81d25a994ba0a97896b35f2d3c4-4'
  assert.equal(isMultipartEtag(multipartEtag), true)
  assert.equal(isMultipartEtag(plainMd5), false)
  assert.equal(isPlainMd5Etag(plainMd5), true)
  assert.equal(isPlainMd5Etag(multipartEtag), false)

  // 未经核验时 ETag 不同视为不一致
  assert.equal(
    areObjectsEquivalent(
      { key: 'big.glb', size: 52896840, etag: multipartEtag },
      { key: 'big.glb', size: 52896840, etag: plainMd5 },
      false,
      true,
    ),
    false,
  )
  // 经 contentMd5 核验一致后视为相同
  assert.equal(
    areObjectsEquivalent(
      { key: 'big.glb', size: 52896840, etag: multipartEtag, contentMd5: plainMd5 },
      { key: 'big.glb', size: 52896840, etag: plainMd5, contentMd5: plainMd5 },
      false,
      true,
    ),
    true,
  )
  // 经双向 sourceEtag 元数据核验一致后视为相同（双向对称）
  assert.equal(
    areObjectsEquivalent(
      { key: 'huge.glb', size: 100_000_000, etag: 'aaa-7' },
      { key: 'huge.glb', size: 100_000_000, etag: 'bbb-2', sourceEtag: 'aaa-7' },
      false,
      true,
    ),
    true,
  )
  assert.equal(
    areObjectsEquivalent(
      { key: 'huge.glb', size: 100_000_000, etag: 'bbb-2', sourceEtag: 'aaa-7' },
      { key: 'huge.glb', size: 100_000_000, etag: 'aaa-7' },
      false,
      true,
    ),
    true,
  )
  // 同尺寸但 contentMd5 不同时仍判定有差异
  assert.equal(
    areObjectsEquivalent(
      { key: 'big.glb', size: 52896840, etag: multipartEtag, contentMd5: '00000000000000000000000000000000' },
      { key: 'big.glb', size: 52896840, etag: plainMd5, contentMd5: plainMd5 },
      false,
      true,
    ),
    false,
  )

  const reconciledDiff = compareInventories(
    { id: 'local', name: '本地库', role: 'local' },
    { id: 'remote', name: '远程库', role: 'remote' },
    [{ name: 't1', rows: 1, maxRevision: 1, digest: 'aaa' }],
    [{ name: 't1', rows: 1, maxRevision: 1, digest: 'aaa' }],
    [{ key: 'big.glb', size: 52896840, etag: multipartEtag, contentMd5: plainMd5 }],
    [{ key: 'big.glb', size: 52896840, etag: plainMd5, contentMd5: plainMd5 }],
    false,
  )
  assert.equal(reconciledDiff.inSync, true)
  assert.equal(reconciledDiff.objectStore.matchedCount, 1)
  assert.equal(reconciledDiff.objectStore.differing.length, 0)
})

test('数据源 CRUD、凭据脱敏、预检切库、二次确认、热重载业务插件与顶栏徽章', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-storage-profiles-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const localDbUrl = 'postgresql://local_user:LocalPass99@127.0.0.1:5432/tunnel_local'
  const remoteDbUrl = 'postgresql://ecs_user:RemotePass88@100.64.0.10:5432/tunnel_ecs'
  const localConfigFile = await writeConfigFixture(dir, 'storage-config.local.json', {
    dbUrl: localDbUrl, endPoint: '127.0.0.1', port: 9000, bucket: 'tunnel-local',
  })
  const remoteConfigFile = await writeConfigFixture(dir, 'storage-config.ecs.json', {
    dbUrl: remoteDbUrl, endPoint: '100.64.0.10', port: 9000, bucket: 'tunnel-ecs', useSSL: true,
  })

  const worlds = new Map([
    [localDbUrl, makeMemoryWorld({ tables: [{ name: 'dictionaries', columns: [], constraints: [], indexes: [], rows: [{ id: 1, revision: 2 }] }], objects: { 'managed/a.glb': 'glb-a' } })],
    [remoteDbUrl, makeMemoryWorld({ tables: [{ name: 'dictionaries', columns: [], constraints: [], indexes: [], rows: [{ id: 1, revision: 5 }] }], objects: { 'managed/a.glb': 'glb-a-v2' } })],
  ])
  const driver = createMockDriver(worlds)

  const { ctx, request, api } = await openServer(t)
  await ctx.plugin(pluginManager).await()
  await ctx.plugin(dictionaries, { stateFile: ':memory:' }).await()
  await ctx.plugin(imageAdjustments, { stateFile: ':memory:' }).await()

  let trackedMounts = 0
  let lastSeenConfigFile
  const probePlugin = {
    name: 'dsh-tunnel-device-simulator',
    inject: ['webServer'],
    async apply(scope) {
      trackedMounts++
      lastSeenConfigFile = await resolveEffectiveStorageConfigFile({
        root: scope.root,
        ephemeral: true,
        fallbackToEnvAndHome: false,
      })
    },
  }
  await ctx.plugin(probePlugin).await()
  assert.equal(trackedMounts, 1)
  assert.equal(lastSeenConfigFile, undefined)

  await ctx.plugin(storageProfiles, {
    stateFile: join(dir, 'profiles.json'),
    pointerFile: join(dir, 'active-pointer.json'),
    driver,
  }).await()

  // 未切库前：不覆写默认存储，顶栏无环境徽章。
  const initialPage = await (await request('/twin/plugins')).text()
  assert.doesNotMatch(initialPage, /id="admin-storage-badge"/)

  // 1. 新增本地源与远程源，并确认响应中不包含任何明文密码或密钥。
  const createdLocal = await api('/profiles', {
    method: 'POST',
    body: { id: 'local-pg', name: '本地调试库', role: 'local', mode: 'postgres-minio', storageConfigFile: localConfigFile, description: '本机 Docker' },
  })
  assert.equal(createdLocal.data.databaseSummary, '127.0.0.1:5432/tunnel_local')
  assert.equal(createdLocal.data.objectStoreSummary, 'http://127.0.0.1:9000/tunnel-local')
  assert.doesNotMatch(JSON.stringify(createdLocal), /LocalPass99|SUPER_SECRET/)

  await api('/profiles', {
    method: 'POST',
    body: { id: 'ecs-remote', name: '阿里云 ECS 库', role: 'remote', mode: 'postgres-minio', storageConfigFile: remoteConfigFile },
  })
  await api('/profiles', {
    method: 'POST',
    body: { id: 'local-sqlite', name: '本地内置 SQLite', role: 'local', mode: 'local-fallback', storageConfigFile: null },
  })

  // 跨源写拒绝 403
  const crossOrigin = await request(storageProfilesApiPrefix + '/profiles', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'x', name: 'x', role: 'local', mode: 'local-fallback', storageConfigFile: null }),
  })
  assert.equal(crossOrigin.status, 403)

  // 更新乐观锁冲突 409
  await api('/profiles/local-pg', {
    method: 'PUT',
    body: { name: '本地调试库 v2', role: 'local', mode: 'postgres-minio', storageConfigFile: localConfigFile, expectRevision: 1 },
  })
  await api('/profiles/local-pg', {
    method: 'PUT',
    status: 409,
    body: { name: '旧修订', role: 'local', mode: 'postgres-minio', storageConfigFile: localConfigFile, expectRevision: 1 },
  })

  // 2. 单库校验
  const verified = await api('/profiles/ecs-remote/verify', { method: 'POST', body: {} })
  assert.equal(verified.data.ok, true)
  assert.equal(verified.data.postgres.tables.length, 1)
  assert.equal(verified.data.objectStore.objectCount, 1)

  // 3. 切到远程库未带 confirmRemote 时返回 409
  await api('/switch', { method: 'POST', status: 409, body: { profileId: 'ecs-remote' } })

  // 4. 远端异常时预检拦住切库（返回 503）
  worlds.get(remoteDbUrl).pgOnline = false
  await api('/switch', { method: 'POST', status: 503, body: { profileId: 'ecs-remote', confirmRemote: true } })
  assert.equal(getActiveStorageOverride(ctx.root), undefined)
  worlds.get(remoteDbUrl).pgOnline = true

  // 5. 切到本地 SQLite 回退源（业务插件热重载生效，且顶栏出现本地库绿色徽章）
  const switchedLocal = await api('/switch', { method: 'POST', body: { profileId: 'local-sqlite' } })
  assert.equal(switchedLocal.data.activeProfileId, 'local-sqlite')
  assert.ok(switchedLocal.data.reloadedPlugins.includes('dsh-tunnel-dictionaries'))
  assert.ok(switchedLocal.data.reloadedPlugins.includes('dsh-tunnel-image-adjustments'))
  assert.ok(switchedLocal.data.reloadedPlugins.includes('dsh-tunnel-device-simulator'))
  assert.ok(!switchedLocal.data.reloadedPlugins.includes('dsh-tunnel-plugin-manager'))
  assert.ok(!switchedLocal.data.reloadedPlugins.includes('dsh-tunnel-storage-profiles'))
  assert.equal(trackedMounts, 2)
  assert.equal(lastSeenConfigFile, undefined)

  const localBadgeHtml = await (await request('/twin/plugins')).text()
  assert.match(localBadgeHtml, /id="admin-storage-badge"[^>]*data-storage-role="local"/)
  assert.match(localBadgeHtml, /本地库 · 本地内置 SQLite/)

  // 6. 当前激活源禁止删除（409）
  await api('/profiles/local-sqlite', { method: 'DELETE', status: 409, body: { expectRevision: 1 } })

  // 7. 切到远程库但业务插件加载失败时自动回滚到之前激活源
  // （dictionaries/imageAdjustments 不连接 mock URL 会失败；借此顺便验证热重载失败自动回滚保护！）
  await api('/switch', { method: 'POST', status: 500, body: { profileId: 'ecs-remote', confirmRemote: true } })
  const afterRollback = await api('')
  assert.equal(afterRollback.data.activeProfileId, 'local-sqlite')
  assert.equal(getActiveStorageOverride(ctx.root)?.profileId, 'local-sqlite')

  // 通过插件管理停用会连接真实 PG 的插件（同时验证热重载后插件管理仍可正常启停它们），保留 probePlugin 验证成功切到远程库与顶栏警示徽章
  const disableDictionaries = '/twin/api/plugins/dictionaries/disable'
  assert.equal((await request(disableDictionaries, { method: 'POST' })).status, 409)
  assert.equal((await request(disableDictionaries + '?impact=device-simulator%3Aoptional', { method: 'POST' })).status, 200)
  assert.equal((await request('/twin/api/plugins/image-adjustments/disable', { method: 'POST' })).status, 200)
  const switchedRemote = await api('/switch', { method: 'POST', body: { profileId: 'ecs-remote', confirmRemote: true } })
  assert.equal(switchedRemote.data.activeProfileId, 'ecs-remote')
  assert.equal(lastSeenConfigFile, remoteConfigFile)

  const remoteBadgeHtml = await (await request('/twin/plugins')).text()
  assert.match(remoteBadgeHtml, /id="admin-storage-badge"[^>]*data-storage-role="remote"/)
  assert.match(remoteBadgeHtml, /远程库 · 阿里云 ECS 库/)

  // 8. 恢复 Profile 默认
  await api('/reset-active', { method: 'POST', body: {} })
  assert.equal(getActiveStorageOverride(ctx.root), undefined)
  const resetHtml = await (await request('/twin/plugins')).text()
  assert.doesNotMatch(resetHtml, /id="admin-storage-badge"/)

  // 9. 删除已不再激活的源
  await api('/profiles/local-sqlite', { method: 'DELETE', body: { expectRevision: 1 } })
  assert.equal((await api('')).data.profiles.some(p => p.id === 'local-sqlite'), false)
})

test('双库对账与双向同步：远程→本地拉取同步、本地→远程上传同步及远程写入确认保护', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-storage-sync-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const localDbUrl = 'postgresql://u:p@127.0.0.1:5432/local_db'
  const remoteDbUrl = 'postgresql://u:p@100.64.0.20:5432/ecs_db'
  const localConfigFile = await writeConfigFixture(dir, 'local.json', { dbUrl: localDbUrl, endPoint: '127.0.0.1', port: 9000, bucket: 'local-b' })
  const remoteConfigFile = await writeConfigFixture(dir, 'ecs.json', { dbUrl: remoteDbUrl, endPoint: '100.64.0.20', port: 9000, bucket: 'ecs-b', useSSL: true })

  const localWorld = makeMemoryWorld({
    tables: [
      { name: 'parents', columns: [], constraints: [], indexes: [], rows: [{ id: 1, name: 'old-parent', revision: 1 }] },
    ],
    objects: {
      'managed/shared.glb': 'same-bytes',
      'managed/model-1.glb': 'stale-local-model',
      'managed/local-extra.glb': 'only-on-local',
    },
  })
  const remoteWorld = makeMemoryWorld({
    tables: [
      { name: 'parents', columns: [], constraints: [], indexes: [], rows: [{ id: 1, name: 'ecs-parent', revision: 4 }, { id: 2, name: 'ecs-parent-2', revision: 1 }] },
      { name: 'children', columns: [], constraints: [], indexes: [], rows: [{ id: 10, parent_id: 1, revision: 2 }] },
    ],
    foreignKeys: [{ child: 'children', parent: 'parents' }],
    objects: {
      'managed/shared.glb': 'same-bytes',
      'managed/model-1.glb': 'fresh-ecs-model-v2',
      'terrain/t1.glb': 'ecs-terrain-mesh',
    },
  })

  const driver = createMockDriver(new Map([[localDbUrl, localWorld], [remoteDbUrl, remoteWorld]]))
  const { ctx, api } = await openServer(t)

  let probeReloads = 0
  await ctx.plugin({
    name: 'dsh-tunnel-device-gateway',
    inject: ['webServer'],
    async apply() { probeReloads++ },
  }).await()

  await ctx.plugin(storageProfiles, {
    stateFile: ':memory:',
    driver,
    profiles: [
      { id: 'local-pg', name: '本地调试库', role: 'local', mode: 'postgres-minio', storageConfigFile: localConfigFile },
      { id: 'ecs-remote', name: '阿里云 ECS', role: 'remote', mode: 'postgres-minio', storageConfigFile: remoteConfigFile },
    ],
  }).await()
  await api('/switch', { method: 'POST', body: { profileId: 'local-pg' } })
  const reloadsBeforeSync = probeReloads

  // 1. 远程 → 本地对账预览
  const diffBefore = await api('/compare', {
    method: 'POST',
    body: { sourceId: 'ecs-remote', targetId: 'local-pg', verifySha256: true },
  })
  assert.equal(diffBefore.data.inSync, false)
  assert.match(diffBefore.data.direction, /远程拉取到本地/)
  assert.deepEqual(diffBefore.data.database.sourceOnlyTables, ['children'])
  assert.deepEqual(diffBefore.data.database.differingTables, ['parents'])
  assert.equal(diffBefore.data.objectStore.matchedCount, 1)
  assert.deepEqual(diffBefore.data.objectStore.sourceOnly.map(o => o.key), ['terrain/t1.glb'])
  assert.deepEqual(diffBefore.data.objectStore.differing.map(o => o.key), ['managed/model-1.glb'])
  assert.deepEqual(diffBefore.data.objectStore.targetOnly.map(o => o.key), ['managed/local-extra.glb'])

  // 2. 执行远程 → 本地拉取同步（先不清理目标端多余对象）
  const pullRes = await api('/sync', {
    method: 'POST',
    body: { sourceId: 'ecs-remote', targetId: 'local-pg', scope: 'all', deleteExtraObjects: false, verifySha256: true },
  })
  assert.match(pullRes.data.direction, /远程拉取到本地/)
  assert.deepEqual(pullRes.data.database.tablesCreated, ['children'])
  assert.deepEqual(pullRes.data.database.tablesSynced, ['parents', 'children'])
  assert.equal(pullRes.data.database.rowsSynced, 3)
  assert.equal(pullRes.data.objectStore.copied, 2)
  assert.equal(pullRes.data.objectStore.skipped, 1)
  assert.equal(pullRes.data.objectStore.deleted, 0)
  // 目标是当前激活库 -> 自动热重载有状态业务插件
  assert.ok(pullRes.data.reloadedPlugins.includes('dsh-tunnel-device-gateway'))
  assert.equal(probeReloads, reloadsBeforeSync + 1)
  assert.ok(localWorld.objects.has('managed/local-extra.glb'))

  // 3. 开启清理多余对象再同步一次，验证双库完全一致
  const cleanPull = await api('/sync', {
    method: 'POST',
    body: { sourceId: 'ecs-remote', targetId: 'local-pg', scope: 'objects', deleteExtraObjects: true },
  })
  assert.equal(cleanPull.data.database, null)
  assert.equal(cleanPull.data.objectStore.copied, 0)
  assert.equal(cleanPull.data.objectStore.deleted, 1)
  const diffAfterPull = await api('/compare', {
    method: 'POST',
    body: { sourceId: 'ecs-remote', targetId: 'local-pg', verifySha256: true },
  })
  assert.equal(diffAfterPull.data.inSync, true)

  // 4. 在本地库修改数据并新增模型，验证本地 → 远程上传同步！
  localWorld.tables.find(tbl => tbl.name === 'parents').rows.push({ id: 3, name: 'new-from-local', revision: 1 })
  localWorld.objects.set('managed/from-local-pc.glb', Buffer.from('uploaded-from-local-dev'))

  // 写远程库不带 confirmTargetId 或填错 -> 409 拦截
  await api('/sync', {
    method: 'POST', status: 409,
    body: { sourceId: 'local-pg', targetId: 'ecs-remote', scope: 'all' },
  })
  await api('/sync', {
    method: 'POST', status: 409,
    body: { sourceId: 'local-pg', targetId: 'ecs-remote', scope: 'all', confirmTargetId: 'wrong-id' },
  })

  // 带正确 confirmTargetId -> 成功上传同步到远程库！
  const pushRes = await api('/sync', {
    method: 'POST',
    body: { sourceId: 'local-pg', targetId: 'ecs-remote', scope: 'all', verifySha256: true, confirmTargetId: 'ecs-remote' },
  })
  assert.match(pushRes.data.direction, /本地上传到远程/)
  assert.equal(pushRes.data.database.rowsSynced, 4)
  assert.equal(pushRes.data.objectStore.copied, 1)
  assert.equal(pushRes.data.objectStore.skipped, 3)
  assert.deepEqual(pushRes.data.reloadedPlugins, [])
  assert.equal(remoteWorld.objects.get('managed/from-local-pc.glb')?.toString(), 'uploaded-from-local-dev')

  const diffAfterPush = await api('/compare', {
    method: 'POST',
    body: { sourceId: 'local-pg', targetId: 'ecs-remote', verifySha256: true },
  })
  assert.equal(diffAfterPush.data.inSync, true)
})

test('插件管理集成：支持 bootstrap 启停、详情配置面板、诊断清空与服务注销', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-storage-pm-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dir, { recursive: true, force: true })
  })

  const { ctx, request } = await openServer(t)
  await ctx.plugin(pluginManager).await()

  assert.equal((await request(storageProfilesApiPrefix)).status, 404)
  assert.equal((await request(storageProfilesConfigModuleUrl)).status, 404)

  const enableRes = await request('/twin/api/plugins/storage-profiles/enable', { method: 'POST' })
  assert.equal(enableRes.status, 200)
  assert.ok(ctx.get(storageProfilesService))
  assert.equal((await request(storageProfilesApiPrefix)).status, 200)
  assert.equal((await request(storageProfilesConfigModuleUrl)).status, 200)
  assert.equal((await request('/twin/storage-profiles/assets/config-panel.css')).status, 200)

  const detail = (await (await request('/twin/api/plugins/storage-profiles/detail')).json()).data
  assert.equal(detail.status, 'running')
  assert.equal(detail.runtimeConfig.panelModuleUrl, storageProfilesConfigModuleUrl)
  assert.match(detail.architecture, /data-source="src\/storage-profiles-plugin\.ts#apply"/)
  assert.equal(detail.diagnostics.canClear, true)

  const clearRes = await request('/twin/api/plugins/storage-profiles/diagnostics/clear', { method: 'POST' })
  assert.equal(clearRes.status, 200)

  const disableRes = await request('/twin/api/plugins/storage-profiles/disable', { method: 'POST' })
  assert.equal(disableRes.status, 200)
  assert.equal((await request(storageProfilesApiPrefix)).status, 404)
  assert.equal((await request(storageProfilesConfigModuleUrl)).status, 404)
})
