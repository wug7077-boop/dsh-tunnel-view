import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PluginStorage, Query, Row } from './plugin-storage.js'
import { HttpDomainError } from './domain-error.js'

type Input = Record<string, unknown>
type Values = (boolean | string)[]
interface Seed {
  id: string
  name: string
  values: Values
  revision?: number
  bindings?: { id: string; revision: number }[]
}
interface Schema<T extends Input> {
  prefix: string
  columns: Record<string, string>
  encode(input: Input): Values
  decode(row: Row): T
  seed(query: Query, remote: boolean): Promise<Seed[]>
}

function fail(status: number, message: string): never { throw new HttpDomainError(status, message) }
function expect(actual: number, value: unknown) {
  if (!Number.isSafeInteger(value)) fail(400, '请提供有效的 expectRevision。')
  if (actual !== value) fail(409, '记录已更新，请重新加载后保存。')
}

/** A deployment already using remote storage can still have plugin state in the former SQLite file. */
export async function readLegacyRows(q: Query, remote: boolean, file: string, table: string, select: string): Promise<Row[]> {
  const exists = "SELECT name FROM sqlite_schema WHERE type='table' AND name=?"
  if (!remote) return (await q(exists, [table])).length ? q(select) : []
  if (file === ':memory:') return []
  if (!isAbsolute(file)) throw new Error('stateFile 需要绝对路径。')
  try { await access(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const local = new DatabaseSync(file, { readOnly: true })
  try {
    return local.prepare(exists).get(table) ? local.prepare(select).all() : []
  } finally { local.close() }
}

export async function openPluginInstanceStore<T extends Input>(db: PluginStorage, schema: Schema<T>) {
  const prefix = (db.remote ? 'tunnel_view.' : '') + schema.prefix
  const instances = prefix + '_instances'
  const bindings = prefix + '_container_bindings'
  // A plugin-local clock protects writes and gives the board a revision even after a deletion.
  const clock = prefix + '_revision'
  const columns = Object.keys(schema.columns)
  const marks = columns.map(() => '?').join(',')
  const insert = (q: Query, id: string, name: string, values: Values, revision: number) =>
    q(`INSERT INTO ${instances} (id,name,${columns},revision) VALUES (?,?,${marks},?) RETURNING *`, [id, name, ...values, revision])
  const schemaExists = "SELECT 1 FROM pg_namespace WHERE nspname = 'tunnel_view'"
  const initialize = async (q: Query) => {
    if (db.remote) {
      await q("SELECT pg_advisory_xact_lock(hashtext('tunnel_view.plugin_instances.init'))")
      if (!(await q(schemaExists)).length) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
      const [tables] = await q('SELECT to_regclass(?) AS instances, to_regclass(?) AS bindings, to_regclass(?) AS clock',
        [instances, bindings, clock])
      if (tables.instances && tables.bindings && tables.clock && (await q(`SELECT id FROM ${clock} WHERE id=1`)).length) return
    }
    await q(`CREATE TABLE IF NOT EXISTS ${instances} (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      ${Object.entries(schema.columns).map(([name, type]) => name + ' ' + type + ' NOT NULL').join(',')},
      revision INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
    await q(`CREATE TABLE IF NOT EXISTS ${bindings} (container_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL REFERENCES ${instances}(id) ON DELETE RESTRICT, enabled BOOLEAN NOT NULL,
      revision INTEGER NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
    await q(`CREATE TABLE IF NOT EXISTS ${clock} (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)`)
    if ((await q(`SELECT id FROM ${clock}`)).length) return
    let revision = 1
    if (!(await q(`SELECT id FROM ${instances} LIMIT 1`)).length) {
      for (const seed of await schema.seed(q, db.remote)) {
        await insert(q, seed.id, seed.name, seed.values, seed.revision ?? 1)
        revision = Math.max(revision, seed.revision ?? 1)
        for (const binding of seed.bindings ?? []) {
          await q(`INSERT INTO ${bindings} (container_id,instance_id,enabled,revision) VALUES (?,?,TRUE,?)`,
            [binding.id, seed.id, binding.revision])
          revision = Math.max(revision, binding.revision)
        }
      }
    }
    await q(`INSERT INTO ${clock} VALUES (1,?)`, [revision])
  }
  try {
    await db.transaction(initialize).catch(async error => {
      // Another plugin may commit the shared namespace while CREATE SCHEMA waits on its transaction.
      if (!db.remote || error.code !== '23505' || error.constraint !== 'pg_namespace_nspname_index') throw error
      if (!(await db.transaction(q => q(schemaExists), true)).length) throw error
      await db.transaction(initialize)
    })
  } catch (error) { await db.close(); throw error }

  const decode = (row: Row) => ({ ...schema.decode(row), id: String(row.id), name: String(row.name), revision: Number(row.revision) })
  const binding = (row: Row) => ({
    containerId: String(row.container_id), instanceId: String(row.instance_id),
    enabled: Boolean(row.enabled), revision: Number(row.revision)
  })
  const change = <R>(work: (q: Query, revision: number) => Promise<R>) => db.transaction(async q => {
    const [row] = await q(`UPDATE ${clock} SET revision=revision+1 WHERE id=1 RETURNING revision`)
    return work(q, Number(row.revision))
  })
  const get = async (q: Query, id: string) => (await q(`SELECT * FROM ${instances} WHERE id=?`, [id]))[0] ?? fail(404, '找不到实例。')
  return {
    close: db.close,
    describeBinding: (id: string) => db.transaction(async q => {
      const [row] = await q(`SELECT i.name,b.enabled FROM ${bindings} b JOIN ${instances} i ON i.id=b.instance_id WHERE b.container_id=?`, [id])
      return row ? String(row.name) + (row.enabled ? '' : '（已停用）') : null
    }, true),
    snapshot: () => db.transaction(async q => ({
      revision: Number((await q(`SELECT revision FROM ${clock} WHERE id=1`))[0].revision),
      instances: (await q(`SELECT * FROM ${instances} ORDER BY name,id`)).map(decode),
      bindings: (await q(`SELECT * FROM ${bindings} ORDER BY container_id`)).map(binding),
    }), true),
    saveInstance: (id: string | undefined, input: Input, copy = false) => change(async (q, revision) => {
      const current = id ? decode(await get(q, id)) : undefined
      if (current) expect(current.revision, input.expectRevision)
      const name = input.name === undefined && !copy ? current?.name : input.name
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 128) fail(400, '实例名称须为 1 到 128 个字符。')
      const key = !copy && id || randomUUID()
      if ((await q(`SELECT id FROM ${instances} WHERE name=? AND id<>?`, [name.trim(), key])).length) fail(409, '实例名称已存在。')
      const values = schema.encode(copy && current ? current : { ...current, ...input })
      const rows = key !== id ? await insert(q, key, name.trim(), values, revision) :
        await q(`UPDATE ${instances} SET name=?,${columns.map(c => c + '=?')},revision=?,updated_at=CURRENT_TIMESTAMP WHERE id=? RETURNING *`,
          [name.trim(), ...values, revision, key])
      return decode(rows[0])
    }),
    removeInstance: (id: string, expected: unknown) => change(async q => {
      expect(Number((await get(q, id)).revision), expected)
      const refs = await q(`SELECT container_id FROM ${bindings} WHERE instance_id=? ORDER BY container_id`, [id])
      if (refs.length) fail(409, '实例仍被容器引用：' + refs.map(row => row.container_id).join('、'))
      await q(`DELETE FROM ${instances} WHERE id=?`, [id])
    }),
    saveBinding: (id: string, input: Input) => change(async (q, revision) => {
      const [old] = await q(`SELECT revision FROM ${bindings} WHERE container_id=?`, [id])
      expect(Number(old?.revision ?? 0), input.expectRevision)
      if (typeof input.instanceId !== 'string' || typeof input.enabled !== 'boolean') fail(400, '请选择实例并指定启用状态。')
      await get(q, input.instanceId)
      const [row] = await q(`INSERT INTO ${bindings} (container_id,instance_id,enabled,revision) VALUES (?,?,?,?)
        ON CONFLICT(container_id) DO UPDATE SET instance_id=excluded.instance_id,enabled=excluded.enabled,
        revision=excluded.revision,updated_at=CURRENT_TIMESTAMP RETURNING *`, [id, input.instanceId, input.enabled, revision])
      return binding(row)
    }),
    removeBinding: (id: string, expected?: unknown) => db.transaction(async q => {
      await q(`SELECT revision FROM ${clock} WHERE id=1${db.remote ? ' FOR UPDATE' : ''}`)
      const [old] = await q(`SELECT revision FROM ${bindings} WHERE container_id=?`, [id])
      if (expected !== undefined) expect(Number(old?.revision ?? 0), expected)
      if (!old) return
      await q(`DELETE FROM ${bindings} WHERE container_id=?`, [id])
      await q(`UPDATE ${clock} SET revision=revision+1 WHERE id=1`)
    }),
  }
}
