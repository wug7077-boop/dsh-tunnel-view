import {
  connectPluginStorage,
  joinPluginTransaction,
  sharePluginTransaction,
  initializePluginTables,
  type PluginStorageConfig,
  type Query,
} from './plugin-storage.js'
import { HttpDomainError } from './domain-error.js'

export function invalid(message: string): never {
  throw new HttpDomainError(400, message)
}
export function identifier(v: unknown): string {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 && v === v.trim() ? v : invalid('标识或名称无效。')
}
export function positive(v: unknown): number {
  return Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : invalid('需要正整数。')
}
export function enabled(v: unknown) {
  return typeof v === 'boolean' ? Number(v) : invalid('enabled 必须为布尔值。')
}
export function record(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : invalid('需要对象。')
}
export function strings(v: unknown): Record<string, string> {
  const entries = Object.entries(record(v ?? {}))
  if (entries.length > 64) invalid('映射过多。')
  return Object.fromEntries(entries.map(([key, val]) => [identifier(key), identifier(val)]))
}
type Field = { column: string; parse: (value: unknown) => string | number; read?: (value: unknown) => unknown }
export type Fields = Record<string, Field>
export const field = (column: string, parse = identifier): Field => ({ column, parse })
export const integer = (column: string): Field => ({ column, parse: positive, read: Number })
export const flag: Field = { column: 'enabled', parse: enabled, read: Boolean }
export const json = (column: string, normalize: (v: unknown) => unknown): Field => ({
  column,
  parse: (v) => JSON.stringify(normalize(v)),
  read: (v) => JSON.parse(String(v)),
})
export interface TableSpec {
  table: string
  fields: Fields
  constraints?: string[]
  indexes?: string[]
  additions?: Record<string, string>
}
export interface RevisionRow {
  id: string
  revision: number
}
type RowMap<T> = { [K in keyof T]: RevisionRow }
export async function openRevisionTables<T extends RowMap<T>>(
  config: PluginStorageConfig,
  specs: Record<keyof T, TableSpec>,
) {
  const keys = Object.keys(specs) as (keyof T)[]
  const tables = keys.map((key) => specs[key])
  const db = await connectPluginStorage(config)
  const qualify = (value: string) => value.replace(/@(\w+)/g, (_, table) => (db.remote ? 'tunnel_view.' : '') + table)
  try {
    const ready =
      db.remote &&
      (await db.transaction(async (q) => {
        for (const spec of tables)
          if (!(await q('SELECT to_regclass(?) AS t', [qualify('@' + spec.table)]))[0].t) return false
        return true
      }, true))
    if (!ready)
      await initializePluginTables(db, tables[0].table, async (q) => {
        for (const { table, fields, constraints = [], indexes = [] } of tables) {
          const cols = Object.values(fields).map(
            (f) => f.column + (f.read === Number || f === flag ? ' INTEGER' : ' TEXT') + ' NOT NULL',
          )
          await q(
            qualify(
              'CREATE TABLE IF NOT EXISTS @' +
                table +
                ' (id TEXT PRIMARY KEY,revision INTEGER NOT NULL,' +
                [...cols, ...constraints].join(',') +
                ')',
            ),
          )
          for (const index of indexes) await q(qualify(index))
        }
      })
    for (const { table, additions } of tables) {
      if (!additions) continue
      await db.transaction(async (q) => {
        const columns = db.remote
          ? await q(
              "SELECT column_name AS name FROM information_schema.columns WHERE table_schema='tunnel_view' AND table_name=?",
              [table],
            )
          : await q('PRAGMA table_info(' + table + ')')
        for (const [column, definition] of Object.entries(additions))
          if (!columns.some((c) => c.name === column))
            await q('ALTER TABLE ' + qualify('@' + table) + ' ADD COLUMN ' + column + ' ' + definition)
      })
    }
  } catch (error) {
    await db.close()
    throw error
  }
  function table(key: keyof T) {
    const spec = Object.hasOwn(specs, key) && specs[key]
    if (!spec) throw new HttpDomainError(404, '资源不存在。')
    return { fields: spec.fields, sql: qualify('@' + spec.table) }
  }
  function decode<K extends keyof T>(raw: Record<string, unknown>, fields: Fields): T[K] {
    return {
      id: String(raw.id),
      revision: Number(raw.revision),
      ...Object.fromEntries(
        Object.entries(fields).map(([key, f]) => [key, f.read ? f.read(raw[f.column]) : raw[f.column]]),
      ),
    } as T[K]
  }
  async function list<K extends keyof T>(key: K, query?: Query) {
    const { fields, sql } = table(key)
    const select = async (q: Query) =>
      (await q('SELECT * FROM ' + sql + ' ORDER BY id')).map((row) => decode<K>(row, fields))
    return query ? select(query) : joinPluginTransaction(db, select, true)
  }
  function revision(v: unknown) {
    return Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : invalid('缺少有效 expectRevision。')
  }
  async function mutate<K extends keyof T>(
    key: K,
    body: Record<string, unknown>,
    remove = false,
    prepare?: (current: T[K] | undefined) => Record<string, unknown>,
  ) {
    const id = identifier(body.id),
      rev = revision(body.expectRevision),
      { fields, sql } = table(key)
    const cols = Object.values(fields).map((f) => f.column)
    try {
      return await joinPluginTransaction(db, async (q) => {
        let input = body
        if (prepare) {
          const [row] = await q('SELECT * FROM ' + sql + ' WHERE id=?' + (db.remote ? ' FOR UPDATE' : ''), [id])
          if ((row ? Number(row.revision) : 0) !== rev) throw new HttpDomainError(409, '修订已变更。')
          input = prepare(row && decode<K>(row, fields))
        }
        const values = remove ? [] : Object.entries(fields).map(([key, f]) => f.parse(input[key]))
        const rows = remove
          ? await q('DELETE FROM ' + sql + ' WHERE id=? AND revision=? RETURNING *', [id, rev])
          : rev === 0
            ? await q(
                'INSERT INTO ' +
                  sql +
                  ' (id,revision,' +
                  cols.join(',') +
                  ') VALUES (?,1,' +
                  cols.map(() => '?').join(',') +
                  ') RETURNING *',
                [id, ...values],
              )
            : await q(
                'UPDATE ' +
                  sql +
                  ' SET revision=revision+1,' +
                  cols.map((c) => c + '=?').join(',') +
                  ' WHERE id=? AND revision=? RETURNING *',
                [...values, id, rev],
              )
        if (!rows.length) throw new HttpDomainError(409, '修订已变更。')
        return decode<K>(rows[0], fields)
      })
    } catch (err) {
      if (
        err instanceof Error &&
        (/constraint|unique|foreign key/i.test(err.message) || /^23/.test(String((err as { code?: string }).code)))
      )
        throw new HttpDomainError(409, '标识、唯一性或引用完整性冲突。')
      throw err
    }
  }
  return {
    list,
    mutate,
    async migrateField<K extends keyof T>(
      key: K,
      id: string,
      rev: number,
      field: keyof T[K] & string,
      old: unknown,
      value: unknown,
    ) {
      const { fields, sql } = table(key),
        f = fields[field]
      return joinPluginTransaction(
        db,
        async (q) =>
          (
            await q(
              'UPDATE ' +
                sql +
                ' SET ' +
                f.column +
                '=? WHERE id=? AND revision=? AND ' +
                f.column +
                '=? RETURNING revision',
              [f.parse(value), id, rev, f.parse(old)],
            )
          ).length > 0,
      )
    },
    close: db.close,
    atomic: <R>(operation: () => Promise<R>) =>
      joinPluginTransaction(db, (q) => sharePluginTransaction(db, q, operation)),
    snapshot: () =>
      db.transaction(async (q) => {
        const rows = {} as { [K in keyof T]: T[K][] }
        for (const key of keys) rows[key] = await list(key, q)
        return rows
      }, true),
  }
}
export type RevisionTables<T extends RowMap<T>> = Awaited<ReturnType<typeof openRevisionTables<T>>>
