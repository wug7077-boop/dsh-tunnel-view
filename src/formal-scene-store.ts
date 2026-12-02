import { randomUUID } from 'node:crypto'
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
  stateFile?: string; storageConfigFile?: string; catalogFile?: string; spaceBindingsFile?: string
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
      if ((await q(`SELECT id FROM ${directoryTable} LIMIT 1`)).length) return
      const seed = await loadFormalCatalog(config.catalogFile)
      const spaces = await sceneSpaceBindings(seed.containers.map(c => c.id), config.spaceBindingsFile).read()
      await q(`INSERT INTO ${directoryTable} VALUES (1, ?, ?)`, [spaces.revision, JSON.stringify(seed.legacyAssets)])
      for (const [index, c] of seed.containers.entries()) {
        const camera = seed.cameraRules.find(r => r.enabled && r.owner.templateId === c.id)
        await q(`INSERT INTO ${containersTable} (id,name,template_kind,enabled,cameras,asset_selection,definition,revision,sort_order)
          VALUES (?,?,?,?,?,?,?,?,?)`, [c.id, c.name, c.definition.templateKind, c.enabled ?? true, JSON.stringify(camera?.params.presets ?? []),
          JSON.stringify(spaces.byContainer[c.id] ?? original), JSON.stringify(c.definition), c.revision, index])
      }
      for (const l of seed.layouts) {
        const builtin = ['layout-work', 'layout-overview'].includes(l.id)
        const grid = l.id === 'layout-overview' ? 'single' : l.id === 'layout-work' ? 'triple-work' :
          l.gridTemplate ?? ['single', l.config.slots[0]?.rect.h === 1 ? 'dual-h' : 'dual-v', 'triple-work', 'quad'][l.config.slots.length - 1]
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
  async function cleanup(id: string, required: string[]) {
    const plugins = registry()
    const offline = required.filter(key => !plugins?.list().some(slot => slot.id === key))
    if (offline.length) fail(503, '等待恢复容器配置插槽：' + offline.join('、'))
    try { await plugins?.cleanupBindings(id) }
    catch (error) { fail(503, error instanceof Error ? error.message : '容器绑定清理失败。') }
    await write(q => q(`DELETE FROM ${containersTable} WHERE id = ? AND deleting = TRUE`, [id]))
  }
  return {
    close: db.close,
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
        await q(`INSERT INTO ${containersTable} (id,name,template_kind,enabled,cameras,asset_selection,definition,revision,sort_order)
          SELECT ?,?,?,?,?,?,?,1,COALESCE(MAX(sort_order),-1)+1 FROM ${containersTable}`, [key, label(input.name), kind, input.enabled !== false,
          JSON.stringify(cameras(input.cameras ?? [])), JSON.stringify(selection ?? original), JSON.stringify({ ...definition, templateKind: kind })])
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
        revision(await requireContainer(q, id), input.expectRevision)
        await unreferenced(q, id)
      }
      await db.transaction(check, true)
      const plugins = registry()
      const bindings = await plugins?.describeBindings(id) ?? []
      if (bindings.length && input.confirm !== true) return { requiresConfirmation: true, bindings }
      const required = plugins?.list().map(slot => slot.id) ?? []
      await write(async q => {
        await check(q)
        await q(`UPDATE ${containersTable} SET deleting=TRUE,cleanup_plugins=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`, [JSON.stringify(required), id])
        await bump(q)
      })
      await cleanup(id, required)
      return { deleted: true }
    },
    async recover() {
      const pending = await db.transaction(q => q(`SELECT id,cleanup_plugins FROM ${containersTable} WHERE deleting=TRUE`), true)
      const results = await Promise.allSettled(pending.map(row => cleanup(String(row.id), parse(row.cleanup_plugins))))
      return results.every(result => result.status === 'fulfilled')
    },
    saveLayout: (id: string | null, input: Input) => write(async q => {
      const key = id ?? identifier(input.id ?? randomUUID())
      const old = id === null ? undefined : await requireLayout(q, key)
      if (old) revision(old, input.expectRevision)
      else if ((await q(`SELECT id FROM ${layoutsTable} WHERE id=?`, [key])).length) fail(409, '布局编号已存在。')
      const prior = old && layout(old)
      const grid = String(input.gridTemplate ?? prior?.gridTemplate ?? 'single')
      if (!Object.hasOwn(presets, grid)) fail(400, '未知的栅格模板。')
      if (prior?.builtin && grid !== prior.gridTemplate) fail(409, '内置布局须保留原栅格模板。')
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
