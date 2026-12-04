import { randomUUID } from 'node:crypto'
import { readlink, readdir, rm, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'
import { homedir } from 'node:os'
import pg from 'pg'
import { join, basename, dirname } from 'node:path'
import type { ContainerConfigRegistry } from './container-config-contract.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import { loadFormalCatalog, type Camera, type Container, type FormalCatalog, type Slot } from './formal-scene-directory.js'
import { initializePluginTables, joinPluginTransaction, sharePluginTransaction, openPluginStorage, resolvePluginStorage, type Query, type Row } from './plugin-storage.js'
import type { ContainerAssetSelection } from './scene-assets-contract.js'
import { noRules, sceneSpaceBindings } from './scene-space-bindings.js'

type Input = Record<string, unknown>
const original: ContainerAssetSelection = { usesOriginal: true, spaceIds: [], ...noRules }
// 新建自定义容器不再默认沿用原场景范围，须由用户在场景容器页显式选择空间节点。
const created: ContainerAssetSelection = { usesOriginal: false, spaceIds: [], ...noRules }
const definition: Container['definition'] = { templateKind: 'custom', assetRefs: { tagRefs: [] }, features: { environment: { presetId: null } } }
const parse = <T>(value: unknown): T => typeof value === 'string' ? JSON.parse(value) : value as T
const fail = (status: number, message: string): never => { throw new HttpDomainError(status, message) }

function label(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fail(400, '名称不能为空。')
}
function identifier(value: unknown): string {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : fail(400, '编号须由字母、数字、下划线或短横线组成。')
}
function revision(row: Row, expected: unknown) {
  if (row.revision !== expected) fail(409, '记录已更新，请刷新后重试。')
}
function cameras(value: unknown): Camera[] {
  const vector = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  if (!Array.isArray(value) || !value.every(c => c && typeof c.name === 'string' && c.name.trim() &&
      vector(c.position) && vector(c.target))) return fail(400, '镜头须包含名称、位置与目标坐标。')
  return value
}
const presets: Record<string, number[][]> = {
  single: [[0, 0, 1, 1]],
  'dual-h': [[0, 0, .5, 1], [.5, 0, .5, 1]],
  'dual-v': [[0, 0, 1, .5], [0, .5, 1, .5]],
  'triple-work': [[0, 0, 2 / 3, 1], [2 / 3, 0, 1 / 3, .5], [2 / 3, .5, 1 / 3, .5]],
  quad: [[0, 0, .5, .5], [.5, 0, .5, .5], [0, .5, .5, .5], [.5, .5, .5, .5]],
}
function importedGrid(slots: Slot[]) {
  return Object.entries(presets).find(([, rects]) => rects.length === slots.length && slots.every(({ rect }, i) =>
    [rect.x, rect.y, rect.w, rect.h].every((value, axis) => value === rects[i][axis])))?.[0] ?? 'custom'
}

async function removeEnvironmentOverride(file: string | undefined, id: string) {
  if (!file) return
  await serializeFileWrite(file, async () => {
    let saved
    try { saved = JSON.parse(await readFile(file, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (!Number.isSafeInteger(saved.revision) || saved.overrides !== asRecord(saved.overrides)) {
      fail(503, '无法清理格式无效的环境绑定文件。')
    }
    if (!Object.hasOwn(saved.overrides, id)) return
    delete saved.overrides[id]
    if (saved.generations) delete saved.generations[id]
    await replaceSceneJson(file, { ...saved, revision: saved.revision + 1 })
  })
}

// 丢失数据库会话不代表宿主已退出。只有同一内核启动、同一 PID 命名空间中
// 已消失的 PID 才是可验证的退出证据。无法证明时保留持久占用，等待原回调结算。
async function processNamespace() {
  try {
    const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    return boot.trim() + '/' + await readlink('/proc/self/ns/pid')
  } catch { return null }
}
function ownerExited(owner: string, namespace: string | null) {
  const [origin, pid] = owner.split('|')
  if (!namespace || origin !== namespace || !/^[1-9]\d*$/.test(pid)) return false
  try { process.kill(Number(pid), 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

// 同一进程中的仓储共享回调状态。释放失败时记住对应代号和令牌，供后续恢复接管。
const settledClaims = new Map<string, { generation: string; databaseUrl: string }>()
const pendingOwners = new Set<string>()

function trySidecarLock(lock: DatabaseSync) {
  try { lock.exec('BEGIN IMMEDIATE'); return true }
  catch (error) {
    if ((error as { errcode?: number }).errcode === 5) return false
    throw error
  }
}
async function sweepSidecars(file: string, live: Set<unknown>) {
  const prefix = basename(file) + '.cleanup-'
  for (const entry of await readdir(dirname(file), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue
    const generation = entry.name.slice(prefix.length)
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(generation) || live.has(generation)) continue
    const path = join(dirname(file), entry.name)
    const lock = new DatabaseSync(path)
    try { if (trySidecarLock(lock)) await rm(path, { force: true }) }
    finally { lock.close() }
  }
}

function container(row: Row) {
  return { id: String(row.id), name: String(row.name), generation: String(row.cleanup_generation), legacyEnvironment: Boolean(row.legacy_environment),
    templateKind: String(row.template_kind), enabled: Boolean(row.enabled),
    revision: Number(row.revision), cameras: parse<Camera[]>(row.cameras), assetSelection: parse<ContainerAssetSelection>(row.asset_selection),
    definition: parse<Container['definition']>(row.definition) }
}
function layout(row: Row) {
  return { id: String(row.id), name: String(row.name), builtin: Boolean(row.builtin), gridTemplate: String(row.grid_template),
    revision: Number(row.revision), slots: parse<Slot[]>(row.slots).map(slot => ({ ...slot, containerId: slot.initial.templateId })) }
}

export async function openFormalSceneStore(config: {
  stateFile?: string; storageConfigFile?: string; catalogFile?: string; spaceBindingsFile?: string; environmentBindingsFile?: string; root?: object
}, registry: () => ContainerConfigRegistry | undefined) {
  const stateFile = config.stateFile ?? join(process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view'), 'data', 'formal-scene.sqlite')
  const target = await resolvePluginStorage({ stateFile, storageConfigFile: config.storageConfigFile, root: config.root })
  const db = await openPluginStorage(target)
  const localFile = db.localFile
  let lockPool: pg.Pool | undefined
  const namespace = db.remote ? await processNamespace() : null
  const prefix = db.remote ? 'tunnel_view.' : ''
  const containersTable = prefix + 'scene_containers'
  const layoutsTable = prefix + 'scene_layouts'
  const directoryTable = prefix + 'scene_directory_state'
  const json = db.remote ? 'JSONB' : 'TEXT'
  // 写操作先锁定同一行，保证检查布局引用到落墓碑之间没有其它宿主插入槽位。
  const write = <T>(op: (q: Query) => Promise<T>) => db.transaction(async q => {
    if (db.remote) await q(`SELECT id FROM ${directoryTable} WHERE id = 1 FOR UPDATE`)
    return op(q)
  })
  try {
    if ('databaseUrl' in target) {
      lockPool = new pg.Pool({ connectionString: target.databaseUrl, max: 6, connectionTimeoutMillis: 5000,
        application_name: 'formal-scene-cleanup' })
      lockPool.on('error', () => {})
    }
    await initializePluginTables(db, 'dsh-tunnel-view.formal-scene.init', async q => {
      const tables = db.remote ? (await q(`SELECT to_regclass('tunnel_view.scene_containers') AS c,
        to_regclass('tunnel_view.scene_layouts') AS l, to_regclass('tunnel_view.scene_directory_state') AS d`))[0] : null
      if (!tables?.c || !tables.l || !tables.d) {
        await q(`CREATE TABLE IF NOT EXISTS ${containersTable} (id TEXT PRIMARY KEY, name TEXT NOT NULL, template_kind TEXT NOT NULL,
          enabled BOOLEAN NOT NULL DEFAULT TRUE, deleting BOOLEAN NOT NULL DEFAULT FALSE, cleanup_plugins ${json} NOT NULL DEFAULT '[]',
          cameras ${json} NOT NULL, asset_selection ${json} NOT NULL, definition ${json} NOT NULL, revision INTEGER NOT NULL,
          sort_order INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
        await q(`CREATE TABLE IF NOT EXISTS ${layoutsTable} (id TEXT PRIMARY KEY, name TEXT NOT NULL, builtin BOOLEAN NOT NULL,
          grid_template TEXT NOT NULL, slots ${json} NOT NULL, revision INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
        await q(`CREATE TABLE IF NOT EXISTS ${directoryTable} (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, legacy_assets ${json} NOT NULL)`)
      }
      // 升级已有数据库。旧墓碑也分配唯一代号，重建同名容器不会复用。
      const columns = db.remote
        ? await q("SELECT column_name AS name FROM information_schema.columns WHERE table_schema='tunnel_view' AND table_name='scene_containers'")
        : await q(`PRAGMA table_info(${containersTable})`)
      for (const column of ['cleanup_generation', 'cleanup_owner']) {
        if (!columns.some(c => c.name === column)) {
          await q(`ALTER TABLE ${containersTable} ADD COLUMN ${column} TEXT`)
        }
      }
      for (const row of await q(`SELECT id FROM ${containersTable} WHERE cleanup_generation IS NULL`)) {
        await q(`UPDATE ${containersTable} SET cleanup_generation=? WHERE id=? AND cleanup_generation IS NULL`, [randomUUID(), String(row.id)])
      }
      if (!columns.some(c => c.name === 'legacy_environment')) {
        await q(`ALTER TABLE ${containersTable} ADD COLUMN legacy_environment BOOLEAN NOT NULL DEFAULT FALSE`)
        await q(`UPDATE ${containersTable} SET legacy_environment=TRUE`)
      }
      const metaColumns = db.remote
        ? await q("SELECT column_name AS name FROM information_schema.columns WHERE table_schema='tunnel_view' AND table_name='scene_directory_state'")
        : await q(`PRAGMA table_info(${directoryTable})`)
      if (!metaColumns.some(c => c.name === 'schema_version')) {
        await q(`ALTER TABLE ${directoryTable} ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 0`)
      }
      if (!metaColumns.some(c => c.name === 'environment_migrated'))
        await q(`ALTER TABLE ${directoryTable} ADD COLUMN environment_migrated BOOLEAN NOT NULL DEFAULT FALSE`)
      if (!metaColumns.some(c => c.name === 'environment_handover'))
        await q(`ALTER TABLE ${directoryTable} ADD COLUMN environment_handover TEXT`)
      const [meta] = await q(`SELECT schema_version FROM ${directoryTable} WHERE id=1`)
      if (!meta || Number(meta.schema_version) < 1) {
        for (const row of await q(`SELECT id, slots, grid_template FROM ${layoutsTable}`)) {
          const grid = importedGrid(parse<Slot[]>(row.slots))
          if (grid !== row.grid_template) await q(`UPDATE ${layoutsTable} SET grid_template=? WHERE id=?`, [grid, String(row.id)])
        }
        if (meta) await q(`UPDATE ${directoryTable} SET schema_version=1 WHERE id=1`)
      }
      if (localFile) {
        const live = await q(`SELECT cleanup_generation FROM ${containersTable}`)
        await sweepSidecars(localFile, new Set(live.map(row => row.cleanup_generation)))
      }
      if (meta) return
      const [counts] = await q(`SELECT (SELECT COUNT(*) FROM ${containersTable}) AS containers,
        (SELECT COUNT(*) FROM ${layoutsTable}) AS layouts`)
      if (Number(counts.containers) || Number(counts.layouts)) {
        await q(`INSERT INTO ${directoryTable} (id,revision,legacy_assets,schema_version) SELECT 1, COALESCE(MAX(revision), 0) + 1, '[]', 1 FROM ${containersTable}`)
        return
      }
      const seed = await loadFormalCatalog(config.catalogFile)
      const spaces = await sceneSpaceBindings(seed.containers.map(c => c.id), config.spaceBindingsFile).read()
      await q(`INSERT INTO ${directoryTable} (id,revision,legacy_assets,schema_version) VALUES (1, ?, ?, 1)`, [spaces.revision, JSON.stringify(seed.legacyAssets)])
      for (const [index, c] of seed.containers.entries()) {
        const camera = seed.cameraRules.find(r => r.enabled && r.owner.templateId === c.id)
        await q(`INSERT INTO ${containersTable} (id,name,template_kind,enabled,cameras,asset_selection,definition,revision,sort_order,cleanup_generation,legacy_environment)
          VALUES (?,?,?,?,?,?,?,?,?,?,TRUE)`, [c.id, c.name, c.definition.templateKind, c.enabled ?? true, JSON.stringify(camera?.params.presets ?? []),
          JSON.stringify(spaces.byContainer[c.id] ?? original), JSON.stringify(c.definition), c.revision, index, randomUUID()])
      }
      for (const l of seed.layouts) {
        const builtin = ['layout-work', 'layout-overview'].includes(l.id)
        const grid = importedGrid(l.config.slots)
        await q(`INSERT INTO ${layoutsTable} (id,name,builtin,grid_template,slots,revision) VALUES (?,?,?,?,?,?)`,
          [l.id, l.name, builtin, grid, JSON.stringify(l.config.slots), l.revision])
      }
    })
  } catch (error) { await Promise.all([db.close(), lockPool?.end()]); throw error }

  const rows = (q: Query) => q(`SELECT * FROM ${containersTable} WHERE deleting = FALSE ORDER BY sort_order, id`)
  const layouts = (q: Query) => q(`SELECT * FROM ${layoutsTable} ORDER BY id`)
  const requireContainer = async (q: Query, id: string) => (await q(`SELECT * FROM ${containersTable} WHERE id = ? AND deleting = FALSE`, [id]))[0]
    ?? fail(404, '找不到正式场景容器。')
  const requireLayout = async (q: Query, id: string) => (await q(`SELECT * FROM ${layoutsTable} WHERE id = ?`, [id]))[0] ?? fail(404, '找不到布局。')
  const legacyEnvironmentWritable = async (q: Query) => Boolean((await q(`SELECT (NOT environment_migrated AND environment_handover IS NULL) AS writable FROM ${directoryTable} WHERE id=1`))[0].writable)
  async function unreferenced(q: Query, id: string) {
    if ((await layouts(q)).some(row => layout(row).slots.some(s => s.containerId === id))) fail(409, '请先更换布局中引用此容器的槽位。')
  }
  const bump = (q: Query) => q(`UPDATE ${directoryTable} SET revision = revision + 1 WHERE id = 1 RETURNING revision`)
  // 钩子没有取消或世代参数。时间到期不能证明旧钩子已停止，因此用连接寿命锁，
  // 独立于业务事务，直到钩子真正结束或进程退出。挂起的钩子只占用该墓碑的锁。
  const running = new Set<string>()
  let closed = false
  let closing: Promise<void> | undefined
  const closeHandles = () => closing ??= Promise.all([db.close(), lockPool?.end()]).then(() => {})
  type Job = { id: string; revision: number; generation: string; required: string[] }
  function pendingJob(row: Row): Job {
    return { id: String(row.id), revision: Number(row.revision), generation: String(row.cleanup_generation), required: parse(row.cleanup_plugins) }
  }
  async function cleanup(job: Job, quiescedOwner?: string) {
    if (closed || running.has(job.generation)) return false
    running.add(job.generation)
    const owner = [namespace ?? 'unknown', process.pid, randomUUID()].join('|')
    let lost = false
    const fence = 'id=? AND revision=? AND cleanup_generation=? AND deleting=TRUE'
    const key = [job.id, job.revision, job.generation]
    const deleteRow = () => write(q => q(`DELETE FROM ${containersTable} WHERE ${fence} AND cleanup_owner=?`, [...key, owner]))
    async function cleanOwned(finish: () => Promise<unknown> = deleteRow) {
      if (closed || lost) return false
      const claimed = await write(async q => {
        const [current] = await q(`SELECT cleanup_owner FROM ${containersTable} WHERE ${fence}${db.remote ? ' FOR UPDATE' : ''}`, key)
        if (!current) return 'gone'
        const previous = current.cleanup_owner === null ? null : String(current.cleanup_owner)
        if (quiescedOwner !== undefined && previous !== quiescedOwner) return 'busy'
        if (lockPool && previous && settledClaims.get(previous)?.generation !== job.generation) {
          if (pendingOwners.has(previous)) return 'busy'
          if (previous !== quiescedOwner && !ownerExited(previous, namespace)) return 'busy'
        }
        await q(`UPDATE ${containersTable} SET cleanup_owner=? WHERE ${fence}`, [owner, ...key])
        return { previous }
      })
      if (typeof claimed === 'string') return claimed === 'gone' && quiescedOwner === undefined
      if (claimed.previous) settledClaims.delete(claimed.previous)
      let deleted = false
      try {
        if (closed || lost) return false
        const plugins = registry()
        const online = new Set(plugins?.list().map(slot => slot.id))
        const offline = job.required.filter(id => !online.has(id))
        if (offline.length) fail(503, '等待恢复容器配置插槽：' + offline.join('、'))
        await plugins?.cleanupBindings(job.id)
        if (closed || lost) return false
        if (config.environmentBindingsFile) {
          // 与其它宿主对环境文件的读改写按目录行互斥。
          await write(async q => {
            if (!lost && !closed && await legacyEnvironmentWritable(q)) await removeEnvironmentOverride(config.environmentBindingsFile, job.id)
          })
        }
        if (closed || lost) return false
        await finish()
        deleted = true
        return true
      } catch (error) {
        fail(503, error instanceof Error ? error.message : '容器绑定清理失败。')
      } finally {
        // 进入此处时所有已经开始的回调均已结算，此时才能解除持久隔离。
        if (!deleted) {
          try {
            await write(q => q(`UPDATE ${containersTable} SET cleanup_owner=NULL WHERE ${fence} AND cleanup_owner=?`, [...key, owner]))
          } catch (error) {
            if ('databaseUrl' in target) settledClaims.set(owner, { generation: job.generation, databaseUrl: target.databaseUrl })
            throw error
          }
        }
      }
    }
    try {
      if (lockPool) {
        pendingOwners.add(owner)
        const client = await lockPool.connect()
        const onLoss = () => { lost = true }
        client.on('error', onLoss)
        client.on('end', onLoss)
        let acquired = false
        try {
          const { rows: [row] } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 84)) AS acquired', [job.generation])
          acquired = row.acquired
          // 物理删除由持有会话锁的同一连接提交；掉线时即使尚未收到 error 也无法删除。
          return acquired && await cleanOwned(() => client.query(`DELETE FROM ${containersTable}
            WHERE id=$1 AND revision=$2 AND cleanup_generation=$3 AND cleanup_owner=$4 AND deleting=TRUE`, [...key, owner]))
        } finally {
          try {
            if (acquired && !lost) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 84))', [job.generation])
          } catch { lost = true }
          client.off('error', onLoss)
          client.off('end', onLoss)
          client.release(lost)
        }
      }
      if (!localFile) return await cleanOwned()
      // 单独的 SQLite 文件只用于持有该代墓碑的 OS 文件锁，不阻塞场景库读写。
      const path = localFile + '.cleanup-' + job.generation
      const lock = new DatabaseSync(path)
      let finished = false
      try {
        if (!trySidecarLock(lock)) return false
        finished = await cleanOwned() === true
        return finished
      } finally {
        lock.close()
        if (finished) await rm(path, { force: true })
      }
    } finally {
      pendingOwners.delete(owner)
      running.delete(job.generation)
      if (closed && !running.size) await closeHandles()
    }
  }
  return {
    async close() {
      closed = true
      // 已在运行的清理钩子结算后归还独立连接，插件卸载无需等待外部钩子。
      if (!running.size) await closeHandles()
    },
    legacyEnvironmentWritable: () => db.transaction(legacyEnvironmentWritable, true),
    withBindingWrite: (save: () => Promise<void>) => write(q => sharePluginTransaction(db, q, save)),
    async claimEnvironment(importBindings: () => Promise<void>, importComplete: () => Promise<boolean>) {
      // 两库分开部署时，进程可能在环境库提交后、正式库确认前退出。持久令牌在重试确认前封住历史文件。
      const token = randomUUID()
      await write(q => q(`UPDATE ${directoryTable} SET environment_handover=? WHERE id=1 AND NOT environment_migrated`, [token]))
      try {
        await write(async q => {
          await sharePluginTransaction(db, q, importBindings)
          await q(`UPDATE ${directoryTable} SET environment_migrated=TRUE,environment_handover=NULL WHERE id=1`)
        })
      } catch (error) {
        // 只有环境库确认未提交时才能恢复历史写入。并发的新交接有自己的令牌。
        if (!await importComplete().catch(() => true))
          await write(q => q(`UPDATE ${directoryTable} SET environment_handover=NULL WHERE id=1 AND environment_handover=?`, [token]))
        throw error
      }
    },
    withLegacyEnvironment: <T>(id: string, operation: (generation: string) => Promise<T>) => write(async q => {
      if (!await legacyEnvironmentWritable(q)) fail(503, '环境插件未上线，无法保存容器绑定。')
      const row = await requireContainer(q, id)
      return operation(String(row.cleanup_generation))
    }),
    async snapshot() {
      return joinPluginTransaction(db, async q => {
        const containers = (await rows(q)).map(container)
        const [meta] = await q(`SELECT revision, legacy_assets FROM ${directoryTable} WHERE id = 1`)
        const catalog: FormalCatalog = { containers, layouts: (await layouts(q)).map(layout).map(l => ({ ...l, config: { slots: l.slots } })),
          cameraRules: containers.map(c => ({ enabled: true, owner: { templateId: c.id, subject: null }, params: { presets: c.cameras } })),
          legacyAssets: parse(meta.legacy_assets) }
        return { catalog, containers, revision: Number(meta.revision), byContainer: Object.fromEntries(containers.map(c => [c.id, c.assetSelection])) }
      }, true)
    },
    listContainers: () => joinPluginTransaction(db, async q => (await rows(q)).map(container), true),
    hasContainer: (id: string) => db.transaction(async q => !!(await q(`SELECT id FROM ${containersTable} WHERE id = ? AND deleting = FALSE`, [id])).length, true),
    getContainer: (id: string) => db.transaction(async q => container(await requireContainer(q, id)), true),
    viewportLayouts: () => db.transaction(async q => {
      const active = await q(`SELECT id,cleanup_generation FROM ${containersTable} WHERE enabled=TRUE AND deleting=FALSE`)
      const generations = new Map(active.map(row => [row.id, String(row.cleanup_generation)]))
      return (await layouts(q)).map(layout).map(l => ({ ...l, slots: l.slots.map(slot =>
        ({ ...slot, containerGeneration: generations.get(slot.containerId) ?? null })) }))
    }, true),
    listLayouts: () => db.transaction(async q => (await layouts(q)).map(layout), true),
    getLayout: (id: string) => db.transaction(async q => layout(await requireLayout(q, id)), true),
    saveSelection: (id: string, expected: unknown, selection: ContainerAssetSelection) => write(async q => {
      await requireContainer(q, id)
      const [meta] = await q(`SELECT revision FROM ${directoryTable} WHERE id = 1`)
      if (meta.revision !== expected) fail(409, '空间绑定已更新，请重新加载后保存。')
      await q(`UPDATE ${containersTable} SET asset_selection=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP WHERE id=?`, [JSON.stringify(selection), id])
      const [next] = await bump(q)
      return { revision: next.revision }
    }),
    saveContainer: (id: string | null, input: Input, selection?: ContainerAssetSelection) => write(async q => {
      const key = id ?? identifier(input.id ?? randomUUID())
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') fail(400, '启用状态无效。')
      if (id === null) {
        if ((await q(`SELECT id FROM ${containersTable} WHERE id=?`, [key])).length) fail(409, '容器编号已存在。')
        const kind = label(input.templateKind ?? 'custom')
        await q(`INSERT INTO ${containersTable} (id,name,template_kind,enabled,cameras,asset_selection,definition,revision,sort_order,cleanup_generation)
          SELECT ?,?,?,?,?,?,?,1,COALESCE(MAX(sort_order),-1)+1,? FROM ${containersTable}`, [key, label(input.name), kind, input.enabled !== false,
          JSON.stringify(cameras(input.cameras ?? [])), JSON.stringify(selection ?? created), JSON.stringify({ ...definition, templateKind: kind }), randomUUID()])
      } else {
        const row = await requireContainer(q, key)
        revision(row, input.expectRevision)
        const c = container(row)
        if (input.enabled === false) await unreferenced(q, key)
        await q(`UPDATE ${containersTable} SET name=?,enabled=?,cameras=?,asset_selection=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [label(input.name ?? c.name), (input.enabled ?? c.enabled) as boolean, JSON.stringify(cameras(input.cameras ?? c.cameras)),
            JSON.stringify(selection ?? c.assetSelection), key])
      }
      await bump(q)
      return container(await requireContainer(q, key))
    }),
    async deleteContainer(id: string, input: Input) {
      const check = async (q: Query) => {
        const row = await requireContainer(q, id)
        revision(row, input.expectRevision)
        await unreferenced(q, id)
        return String(row.cleanup_generation)
      }
      const generation = await db.transaction(check, true)
      const plugins = registry()
      const required = new Set(plugins?.list().map(slot => slot.id))
      const bindings = await plugins?.describeBindings(id) ?? []
      if (bindings.length && input.confirm !== true) return { requiresConfirmation: true, bindings }
      for (const binding of bindings) required.add(binding.pluginId)
      const job = { id, revision: Number(input.expectRevision), generation, required: [...required] }
      await write(async q => {
        if (await check(q) !== generation) fail(409, '该编号的容器已重新创建。')
        await q(`UPDATE ${containersTable} SET deleting=TRUE,cleanup_plugins=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`, [JSON.stringify(job.required), id])
        await bump(q)
      })
      if (!await cleanup(job)) fail(503, '容器绑定正在清理。')
      return { deleted: true }
    },
    /** 调用方须先确认旧宿主已停止执行钩子。代号和所有者取自核实过的墓碑；已变化或仍被持锁时返回 false。 */
    async recoverQuiescedClaim(id: string, generation: string, owner: string) {
      if (!generation || !owner) return false
      const [row] = await db.transaction(q => q(`SELECT id,revision,cleanup_generation,cleanup_plugins FROM ${containersTable}
        WHERE id=? AND deleting=TRUE AND cleanup_generation=? AND cleanup_owner=?`, [id, generation, owner]), true)
      return row ? cleanup(pendingJob(row), owner) : false
    },
    async recover(background = false) {
      // 只回收本次快照之前已结算的令牌，兼容另一宿主已经完成显式恢复的情况。
      const settled = [...settledClaims].filter(([, claim]) => 'databaseUrl' in target && claim.databaseUrl === target.databaseUrl)
      const pending = await db.transaction(q => q(`SELECT id,revision,cleanup_generation,cleanup_owner,cleanup_plugins FROM ${containersTable} WHERE deleting=TRUE`), true)
      if (settled.length) {
        const owners = new Set(pending.map(row => row.cleanup_owner))
        for (const [token] of settled) if (!owners.has(token)) settledClaims.delete(token)
      }
      const jobs = pending.filter(row => !running.has(String(row.cleanup_generation))).map(row => cleanup(pendingJob(row)))
      const completion = Promise.allSettled(jobs)
      if (background) return pending.length === 0
      const results = await completion
      return pending.length === jobs.length && results.every(result => result.status === 'fulfilled' && result.value === true)
    },
    saveLayout: (id: string | null, input: Input) => write(async q => {
      const key = id ?? identifier(input.id ?? randomUUID())
      const old = id === null ? undefined : await requireLayout(q, key)
      if (old) revision(old, input.expectRevision)
      else if ((await q(`SELECT id FROM ${layoutsTable} WHERE id=?`, [key])).length) fail(409, '布局编号已存在。')
      const prior = old && layout(old)
      const grid = String(input.gridTemplate ?? prior?.gridTemplate ?? 'single')
      if (!Object.hasOwn(presets, grid)) fail(400, '未知的栅格模板。')
      if (prior?.builtin && prior.gridTemplate !== 'custom' && grid !== prior.gridTemplate) fail(409, '内置布局须保留原栅格模板。')
      const draft = input.slots ?? prior?.slots
      if (!Array.isArray(draft) || draft.length !== presets[grid].length) return fail(400, '槽位数与栅格模板不匹配。')
      const enabled = new Set((await rows(q)).filter(row => row.enabled).map(row => row.id))
      const ids = new Set<string>()
      const slots = draft.map((value, i): Slot => {
        const slot = asRecord(value)
        const previous = prior?.slots[i]
        const containerId = slot.containerId
        if (typeof containerId !== 'string' || !enabled.has(containerId)) return fail(400, '槽位容器不存在或已停用。')
        const slotId = identifier(slot.id ?? previous?.id ?? 'screen-' + String.fromCharCode(97 + i))
        if (ids.has(slotId)) fail(400, '槽位编号不能重复。')
        ids.add(slotId)
        const [x, y, w, h] = presets[grid][i]
        return { id: slotId, name: label(slot.name ?? previous?.name ?? slotId), rect: { x, y, w, h }, sortOrder: i,
          initial: { templateId: containerId, subject: previous?.containerId === containerId ? previous.initial.subject : null } }
      })
      const name = label(input.name ?? prior?.name)
      if (old) await q(`UPDATE ${layoutsTable} SET name=?,grid_template=?,slots=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`, [name, grid, JSON.stringify(slots), key])
      else await q(`INSERT INTO ${layoutsTable} (id,name,builtin,grid_template,slots,revision) VALUES (?,?,FALSE,?,?,1)`, [key, name, grid, JSON.stringify(slots)])
      return layout(await requireLayout(q, key))
    }),
    deleteLayout: (id: string, expected: unknown) => write(async q => {
      const row = await requireLayout(q, id)
      if (row.builtin) fail(409, '内置布局无法删除。')
      revision(row, expected)
      await q(`DELETE FROM ${layoutsTable} WHERE id=?`, [id])
      return { deleted: true }
    }),
  }
}
export type FormalSceneStore = Awaited<ReturnType<typeof openFormalSceneStore>>
