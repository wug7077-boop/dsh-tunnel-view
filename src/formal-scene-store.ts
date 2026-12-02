import { randomUUID } from 'node:crypto'
import { realpath, rm, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ContainerConfigRegistry } from './container-config-contract.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import { loadFormalCatalog, type Camera, type Container, type FormalCatalog, type Slot } from './formal-scene-directory.js'
import { connectPluginStorage, type Query, type Row } from './plugin-storage.js'
import type { ContainerAssetSelection } from './scene-assets-contract.js'
import { noRules, sceneSpaceBindings } from './scene-space-bindings.js'

type Input = Record<string, unknown>
const original: ContainerAssetSelection = { usesOriginal: true, spaceIds: [], ...noRules }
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
    await replaceSceneJson(file, { ...saved, revision: saved.revision + 1 })
  })
}

function container(row: Row) {
  return { id: String(row.id), name: String(row.name), templateKind: String(row.template_kind), enabled: Boolean(row.enabled),
    revision: Number(row.revision), cameras: parse<Camera[]>(row.cameras), assetSelection: parse<ContainerAssetSelection>(row.asset_selection),
    definition: parse<Container['definition']>(row.definition) }
}
function layout(row: Row) {
  return { id: String(row.id), name: String(row.name), builtin: Boolean(row.builtin), gridTemplate: String(row.grid_template),
    revision: Number(row.revision), slots: parse<Slot[]>(row.slots).map(slot => ({ ...slot, containerId: slot.initial.templateId })) }
}

export async function openFormalSceneStore(config: {
  stateFile?: string; storageConfigFile?: string; catalogFile?: string; spaceBindingsFile?: string; environmentBindingsFile?: string
}, registry: () => ContainerConfigRegistry | undefined) {
  const stateFile = config.stateFile ?? join(process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view'), 'data', 'formal-scene.sqlite')
  const db = await connectPluginStorage({ stateFile, storageConfigFile: config.storageConfigFile })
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
    await db.transaction(async q => {
      if (db.remote) {
        await q("SELECT pg_advisory_xact_lock(hashtext('dsh-tunnel-view.formal-scene.init'))")
        await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
      }
      await q(`CREATE TABLE IF NOT EXISTS ${containersTable} (id TEXT PRIMARY KEY, name TEXT NOT NULL, template_kind TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE, deleting BOOLEAN NOT NULL DEFAULT FALSE, cleanup_plugins ${json} NOT NULL DEFAULT '[]',
        cameras ${json} NOT NULL, asset_selection ${json} NOT NULL, definition ${json} NOT NULL, revision INTEGER NOT NULL,
        sort_order INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await q(`CREATE TABLE IF NOT EXISTS ${layoutsTable} (id TEXT PRIMARY KEY, name TEXT NOT NULL, builtin BOOLEAN NOT NULL,
        grid_template TEXT NOT NULL, slots ${json} NOT NULL, revision INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await q(`CREATE TABLE IF NOT EXISTS ${directoryTable} (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, legacy_assets ${json} NOT NULL)`)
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
      if ((await q(`SELECT id FROM ${directoryTable} WHERE id=1`)).length) return
      const [counts] = await q(`SELECT (SELECT COUNT(*) FROM ${containersTable}) AS containers,
        (SELECT COUNT(*) FROM ${layoutsTable}) AS layouts`)
      if (Number(counts.containers) || Number(counts.layouts)) {
        await q(`INSERT INTO ${directoryTable} SELECT 1, COALESCE(MAX(revision), 0) + 1, '[]' FROM ${containersTable}`)
        return
      }
      const seed = await loadFormalCatalog(config.catalogFile)
      const spaces = await sceneSpaceBindings(seed.containers.map(c => c.id), config.spaceBindingsFile).read()
      await q(`INSERT INTO ${directoryTable} VALUES (1, ?, ?)`, [spaces.revision, JSON.stringify(seed.legacyAssets)])
      for (const [index, c] of seed.containers.entries()) {
        const camera = seed.cameraRules.find(r => r.enabled && r.owner.templateId === c.id)
        await q(`INSERT INTO ${containersTable} (id,name,template_kind,enabled,cameras,asset_selection,definition,revision,sort_order,cleanup_generation)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, [c.id, c.name, c.definition.templateKind, c.enabled ?? true, JSON.stringify(camera?.params.presets ?? []),
          JSON.stringify(spaces.byContainer[c.id] ?? original), JSON.stringify(c.definition), c.revision, index, randomUUID()])
      }
      for (const l of seed.layouts) {
        const builtin = ['layout-work', 'layout-overview'].includes(l.id)
        const grid = importedGrid(l.config.slots)
        await q(`INSERT INTO ${layoutsTable} (id,name,builtin,grid_template,slots,revision) VALUES (?,?,?,?,?,?)`,
          [l.id, l.name, builtin, grid, JSON.stringify(l.config.slots), l.revision])
      }
    })
  } catch (error) { await db.close(); throw error }

  const rows = (q: Query) => q(`SELECT * FROM ${containersTable} WHERE deleting = FALSE ORDER BY sort_order, id`)
  const layouts = (q: Query) => q(`SELECT * FROM ${layoutsTable} ORDER BY id`)
  const requireContainer = async (q: Query, id: string) => (await q(`SELECT * FROM ${containersTable} WHERE id = ? AND deleting = FALSE`, [id]))[0]
    ?? fail(404, '找不到正式场景容器。')
  const requireLayout = async (q: Query, id: string) => (await q(`SELECT * FROM ${layoutsTable} WHERE id = ?`, [id]))[0] ?? fail(404, '找不到布局。')
  async function unreferenced(q: Query, id: string) {
    if ((await layouts(q)).some(row => layout(row).slots.some(s => s.containerId === id))) fail(409, '请先更换布局中引用此容器的槽位。')
  }
  const bump = (q: Query) => q(`UPDATE ${directoryTable} SET revision = revision + 1 WHERE id = 1 RETURNING revision`)
  // 钩子没有取消或世代参数。时间到期不能证明旧钩子已停止，因此用连接寿命锁，
  // 独立于业务事务，直到钩子真正结束或进程退出。挂起的钩子只占用该墓碑的锁。
  const lockDb = db.remote ? await connectPluginStorage({ stateFile, storageConfigFile: config.storageConfigFile }) : null
  const localFile = !db.remote && stateFile !== ':memory:' ? await realpath(stateFile) : undefined
  const running = new Set<string>()
  let closed = false
  type Job = { id: string; revision: number; generation: string; required: string[] }
  async function cleanup(job: Job) {
    if (closed || running.has(job.generation)) return false
    running.add(job.generation)
    const owner = randomUUID()
    const fence = 'id=? AND revision=? AND cleanup_generation=? AND deleting=TRUE'
    const key = [job.id, job.revision, job.generation]
    async function cleanOwned() {
      if (closed) return false
      const claimed = await write(q => q(`UPDATE ${containersTable} SET cleanup_owner=? WHERE ${fence} RETURNING id`, [owner, ...key]))
      if (!claimed.length) return true // 过期的恢复快照
      try {
        if (closed) return false
        const plugins = registry()
        const online = new Set(plugins?.list().map(slot => slot.id))
        const offline = job.required.filter(id => !online.has(id))
        if (offline.length) fail(503, '等待恢复容器配置插槽：' + offline.join('、'))
        await plugins?.cleanupBindings(job.id)
        if (closed) return false
        await write(async q => {
          const deleted = await q(`DELETE FROM ${containersTable} WHERE ${fence} AND cleanup_owner=? RETURNING id`, [...key, owner])
          if (deleted.length) await removeEnvironmentOverride(config.environmentBindingsFile, job.id)
        })
        return true
      } catch (error) {
        if (!closed) await write(q => q(`UPDATE ${containersTable} SET cleanup_owner=NULL WHERE ${fence} AND cleanup_owner=?`, [...key, owner]))
        fail(503, error instanceof Error ? error.message : '容器绑定清理失败。')
      }
    }
    try {
      if (lockDb) return await lockDb.transaction(async q => {
        const [row] = await q('SELECT pg_try_advisory_xact_lock(hashtextextended(?, 84)) AS acquired', [job.generation])
        return row.acquired ? cleanOwned() : false
      })
      if (!localFile) return await cleanOwned()
      // 单独的 SQLite 文件只用于持有该代墓碑的 OS 文件锁，不阻塞场景库读写。
      const path = localFile + '.cleanup-' + job.generation
      const lock = new DatabaseSync(path)
      let finished = false
      try {
        try { lock.exec('BEGIN IMMEDIATE') }
        catch (error) {
          if ((error as { errcode?: number }).errcode === 5) return false
          throw error
        }
        finished = await cleanOwned() === true
        return finished
      } finally {
        lock.close()
        if (finished) await rm(path, { force: true })
      }
    } finally { running.delete(job.generation) }
  }
  return {
    async close() {
      closed = true
      // 已在运行的清理钩子结算后归还独立连接，插件卸载无需等待外部钩子。
      const releaseLocks = lockDb?.close()
      if (!running.size) await releaseLocks
      await db.close()
    },
    withActiveContainer: <T>(id: string, operation: () => Promise<T>) => write(async q => {
      await requireContainer(q, id)
      return operation()
    }),
    async snapshot() {
      return db.transaction(async q => {
        const containers = (await rows(q)).map(container)
        const [meta] = await q(`SELECT revision, legacy_assets FROM ${directoryTable} WHERE id = 1`)
        const catalog: FormalCatalog = { containers, layouts: (await layouts(q)).map(layout).map(l => ({ ...l, config: { slots: l.slots } })),
          cameraRules: containers.map(c => ({ enabled: true, owner: { templateId: c.id, subject: null }, params: { presets: c.cameras } })),
          legacyAssets: parse(meta.legacy_assets) }
        return { catalog, containers, revision: Number(meta.revision), byContainer: Object.fromEntries(containers.map(c => [c.id, c.assetSelection])) }
      }, true)
    },
    listContainers: () => db.transaction(async q => (await rows(q)).map(container), true),
    hasContainer: (id: string) => db.transaction(async q => !!(await q(`SELECT id FROM ${containersTable} WHERE id = ? AND deleting = FALSE`, [id])).length, true),
    getContainer: (id: string) => db.transaction(async q => container(await requireContainer(q, id)), true),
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
          JSON.stringify(cameras(input.cameras ?? [])), JSON.stringify(selection ?? original), JSON.stringify({ ...definition, templateKind: kind }), randomUUID()])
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
    async recover() {
      const pending = await db.transaction(q => q(`SELECT id,revision,cleanup_generation,cleanup_plugins FROM ${containersTable} WHERE deleting=TRUE`), true)
      const results = await Promise.allSettled(pending.map(row => cleanup({ id: String(row.id), revision: Number(row.revision),
        generation: String(row.cleanup_generation), required: parse(row.cleanup_plugins) })))
      return results.every(result => result.status === 'fulfilled' && result.value === true)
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
