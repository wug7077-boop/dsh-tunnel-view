import { createHash } from 'node:crypto'
import { PassThrough, type Readable } from 'node:stream'
import { Client } from 'minio'
import pg from 'pg'
import { HttpDomainError } from './domain-error.js'
import type { StorageSettings } from './storage-settings.js'
import type {
  StorageDiffReport,
  StorageHealthReport,
  StorageSyncReport,
  StorageSyncScope,
  StorageTableSummary,
} from './storage-profiles-contract.js'
import {
  areObjectsEquivalent,
  compareInventories,
  describeSyncDirection,
  isMultipartEtag,
  isPlainMd5Etag,
  redactDatabaseUrl,
  redactObjectStore,
  topologicalSortTables,
  type ObjectRecord,
  type TableForeignKeyEdge,
} from './storage-profiles-rules.js'
import type { StoredProfileRecord } from './storage-profiles-store.js'

const targetSchema = 'tunnel_view'

function quoteIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"'
}

function qualifiedTable(tableName: string): string {
  return `${quoteIdent(targetSchema)}.${quoteIdent(tableName)}`
}

export interface TableColumnDef {
  name: string
  typeSql: string
  notNull: boolean
  identity: '' | 'a' | 'd'
  defaultSql: string | null
  isJson: boolean
}

export interface TableConstraintDef {
  name: string
  type: 'p' | 'u' | 'c' | 'f'
  definition: string
}

export interface TableSnapshot {
  name: string
  columns: TableColumnDef[]
  constraints: TableConstraintDef[]
  indexes: string[]
  rows: Record<string, unknown>[]
}

export interface DatabaseSnapshot {
  schemaExists: boolean
  tables: TableSnapshot[]
  foreignKeys: TableForeignKeyEdge[]
}

export interface StorageBackendDriver {
  inspectPostgres(settings: StorageSettings): Promise<StorageHealthReport['postgres']>
  inspectObjectStore(settings: StorageSettings): Promise<StorageHealthReport['objectStore']>
  listObjects(settings: StorageSettings, withSha256: boolean): Promise<ObjectRecord[]>
  reconcileObjects?(
    source: StorageSettings,
    target: StorageSettings,
    sourceObjects: ObjectRecord[],
    targetObjects: ObjectRecord[],
  ): Promise<void>
  snapshotDatabase(settings: StorageSettings): Promise<DatabaseSnapshot>
  applyDatabaseSnapshot(settings: StorageSettings, snapshot: DatabaseSnapshot): Promise<{
    tablesCreated: string[]
    tablesSynced: string[]
    rowsSynced: number
  }>
  syncObjects(
    source: StorageSettings,
    target: StorageSettings,
    options: { deleteExtraObjects: boolean; verifySha256: boolean },
  ): Promise<{ copied: number; skipped: number; deleted: number; bytesCopied: number; verifiedSha256: boolean }>
}

async function withPgClient<T>(databaseUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 15000 })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end().catch(() => {})
  }
}

function openMinio(settings: StorageSettings) {
  const { bucket, ...options } = settings.objectStore
  return { bucket, client: new Client(options) }
}

async function streamHash(stream: Readable, algorithm: 'sha256' | 'md5'): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

function readObjectMeta(metaData: Record<string, unknown> | undefined, name: string): string | null {
  if (!metaData) return null
  const lower = name.toLowerCase()
  const prefixed = `x-amz-meta-${lower}`
  for (const [k, v] of Object.entries(metaData)) {
    const key = k.toLowerCase()
    if ((key === lower || key === prefixed) && typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return null
}

/** 保持 PostgreSQL 原始文本表达，避免 node-postgres 将 timestamp/timestamptz 转为毫秒精度 JS Date 丢失微秒 */
const rawTextQueryTypes: pg.CustomTypesConfig = {
  getTypeParser: (() => (value: string) => value) as pg.CustomTypesConfig['getTypeParser'],
}

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index])
    }
  }))
  return results
}

function extractSequenceFromDefault(defaultSql: string | null): { schema: string; name: string } | null {
  if (!defaultSql) return null
  const match = /nextval\(\s*'([^']+)'(?:::regclass)?\s*\)/i.exec(defaultSql)
  if (!match) return null
  const raw = match[1].replace(/"/g, '')
  const parts = raw.split('.')
  if (parts.length === 2) return { schema: parts[0], name: parts[1] }
  return { schema: targetSchema, name: parts[0] }
}

function serializeCellValue(value: unknown, column: TableColumnDef): unknown {
  if (value === null || value === undefined) return null
  if (column.isJson) return typeof value === 'string' ? value : JSON.stringify(value)
  return value
}

async function listSchemaTables(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
    [targetSchema],
  )
  return rows.map(r => r.tablename)
}

async function readAllSchemaColumns(client: pg.Client): Promise<Map<string, TableColumnDef[]>> {
  const { rows } = await client.query<{
    table_name: string
    name: string
    type_sql: string
    not_null: boolean
    identity: string
    default_sql: string | null
  }>(
    `SELECT c.relname AS table_name,
            a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type_sql,
            a.attnotnull AS not_null,
            a.attidentity::text AS identity,
            pg_get_expr(d.adbin, d.adrelid) AS default_sql
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
    [targetSchema],
  )
  const grouped = new Map<string, TableColumnDef[]>()
  for (const r of rows) {
    const list = grouped.get(r.table_name) ?? []
    list.push({
      name: r.name,
      typeSql: r.type_sql,
      notNull: Boolean(r.not_null),
      identity: (r.identity === 'a' || r.identity === 'd') ? r.identity : '',
      defaultSql: r.default_sql,
      isJson: r.type_sql === 'json' || r.type_sql === 'jsonb',
    })
    grouped.set(r.table_name, list)
  }
  return grouped
}

async function readAllSchemaConstraints(client: pg.Client): Promise<Map<string, TableConstraintDef[]>> {
  const { rows } = await client.query<{ table_name: string; name: string; contype: string; definition: string }>(
    `SELECT c.relname AS table_name, con.conname AS name, con.contype::text AS contype, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND con.contype IN ('p', 'u', 'c', 'f')
     ORDER BY c.relname, con.contype, con.conname`,
    [targetSchema],
  )
  const grouped = new Map<string, TableConstraintDef[]>()
  for (const r of rows) {
    const list = grouped.get(r.table_name) ?? []
    list.push({ name: r.name, type: r.contype as TableConstraintDef['type'], definition: r.definition })
    grouped.set(r.table_name, list)
  }
  return grouped
}

async function readAllSchemaIndexes(client: pg.Client): Promise<Map<string, string[]>> {
  const { rows } = await client.query<{ table_name: string; indexdef: string }>(
    `SELECT tbl.relname AS table_name, pg_get_indexdef(idx.indexrelid) AS indexdef
     FROM pg_index idx
     JOIN pg_class tbl ON tbl.oid = idx.indrelid
     JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
     LEFT JOIN pg_constraint con ON con.conindid = idx.indexrelid
     WHERE ns.nspname = $1 AND con.oid IS NULL
     ORDER BY tbl.relname, idx.indexrelid`,
    [targetSchema],
  )
  const grouped = new Map<string, string[]>()
  for (const r of rows) {
    const list = grouped.get(r.table_name) ?? []
    list.push(r.indexdef)
    grouped.set(r.table_name, list)
  }
  return grouped
}

async function readForeignKeys(client: pg.Client): Promise<TableForeignKeyEdge[]> {
  const { rows } = await client.query<{ child: string; parent: string }>(
    `SELECT child.relname AS child, parent.relname AS parent
     FROM pg_constraint con
     JOIN pg_class child ON child.oid = con.conrelid
     JOIN pg_namespace cns ON cns.oid = child.relnamespace
     JOIN pg_class parent ON parent.oid = con.confrelid
     JOIN pg_namespace pns ON pns.oid = parent.relnamespace
     WHERE con.contype = 'f' AND cns.nspname = $1 AND pns.nspname = $1`,
    [targetSchema],
  )
  return rows
}

function buildCreateTableSql(table: TableSnapshot): string {
  const columnClauses = table.columns.map(col => {
    const parts = [quoteIdent(col.name), col.typeSql]
    if (col.identity === 'a') parts.push('GENERATED ALWAYS AS IDENTITY')
    else if (col.identity === 'd') parts.push('GENERATED BY DEFAULT AS IDENTITY')
    else if (col.defaultSql) parts.push(`DEFAULT ${col.defaultSql}`)
    if (col.notNull) parts.push('NOT NULL')
    return parts.join(' ')
  })
  const nonFkConstraints = table.constraints
    .filter(c => c.type !== 'f')
    .map(c => `CONSTRAINT ${quoteIdent(c.name)} ${c.definition}`)
  return `CREATE TABLE IF NOT EXISTS ${qualifiedTable(table.name)} (${[...columnClauses, ...nonFkConstraints].join(', ')})`
}

export function createDefaultStorageBackendDriver(): StorageBackendDriver {
  return {
    async inspectPostgres(settings) {
      const started = Date.now()
      const summary = redactDatabaseUrl(settings.databaseUrl)
      try {
        return await withPgClient(settings.databaseUrl, async client => {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
          await client.query("SET LOCAL TIME ZONE 'UTC'")
          try {
            const schemaCheck = await client.query<{ exists: boolean }>(
              'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
              [targetSchema],
            )
            const schemaExists = Boolean(schemaCheck.rows[0]?.exists)
            const tables: StorageTableSummary[] = []
            if (schemaExists) {
              const names = await listSchemaTables(client)
              if (names.length > 0) {
                const columnsByTable = await readAllSchemaColumns(client)
                // 单条 UNION ALL 一次往返汇总全部表的行数、最大修订与规范化内容摘要，大幅降低远端高延迟下的校验耗时。
                const unionSql = names.map(name => {
                  const hasRevision = (columnsByTable.get(name) ?? []).some(col => col.name === 'revision')
                  const revExpr = hasRevision ? 'MAX("revision")::text' : 'NULL::text'
                  const literalName = `'${name.replace(/'/g, "''")}'`
                  return `SELECT ${literalName} AS name, COUNT(*)::int AS cnt, ${revExpr} AS max_rev, md5(COALESCE(string_agg(to_jsonb(t)::text, E'\\n' ORDER BY to_jsonb(t)::text), '')) AS digest FROM ${qualifiedTable(name)} AS t`
                }).join('\nUNION ALL\n')
                const { rows } = await client.query<{ name: string; cnt: number; max_rev: string | null; digest: string }>(unionSql)
                const byName = new Map(rows.map(r => [r.name, r]))
                for (const name of names) {
                  const row = byName.get(name)
                  const parsedRev = row?.max_rev !== null && row?.max_rev !== undefined ? Number(row.max_rev) : null
                  tables.push({
                    name,
                    rows: Number(row?.cnt ?? 0),
                    maxRevision: parsedRev !== null && Number.isFinite(parsedRev) ? parsedRev : null,
                    digest: row?.digest ? row.digest.slice(0, 16) : null,
                  })
                }
              }
            }
            await client.query('COMMIT')
            return {
              ok: true,
              latencyMs: Date.now() - started,
              summary,
              schemaExists,
              tables,
              error: null,
            }
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {})
            throw error
          }
        })
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          summary,
          schemaExists: false,
          tables: [],
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async inspectObjectStore(settings) {
      const started = Date.now()
      const summary = redactObjectStore(settings.objectStore)
      try {
        const { bucket, client } = openMinio(settings)
        const bucketExists = await client.bucketExists(bucket)
        if (!bucketExists) {
          return {
            ok: false,
            latencyMs: Date.now() - started,
            summary,
            bucketExists: false,
            objectCount: 0,
            totalBytes: 0,
            error: `对象存储桶「${bucket}」不存在。`,
          }
        }
        let objectCount = 0
        let totalBytes = 0
        for await (const obj of client.listObjectsV2(bucket, '', true)) {
          if (!obj.name) continue
          objectCount++
          totalBytes += Number(obj.size ?? 0)
        }
        return {
          ok: true,
          latencyMs: Date.now() - started,
          summary,
          bucketExists: true,
          objectCount,
          totalBytes,
          error: null,
        }
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          summary,
          bucketExists: false,
          objectCount: 0,
          totalBytes: 0,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async listObjects(settings, withSha256) {
      const { bucket, client } = openMinio(settings)
      const exists = await client.bucketExists(bucket)
      if (!exists) throw new HttpDomainError(503, `对象存储桶「${bucket}」不存在。`)
      const records: ObjectRecord[] = []
      for await (const obj of client.listObjectsV2(bucket, '', true)) {
        if (!obj.name) continue
        records.push({
          key: obj.name,
          size: Number(obj.size ?? 0),
          etag: typeof obj.etag === 'string' ? obj.etag.replace(/^"+|"+$/g, '') : null,
          sha256: null,
        })
      }
      if (withSha256 && records.length) {
        await mapConcurrent(records, 4, async item => {
          item.sha256 = await streamHash(await client.getObject(bucket, item.key), 'sha256')
        })
      }
      return records
    },

    async reconcileObjects(source, target, sourceObjects, targetObjects) {
      const targetMap = new Map(targetObjects.map(o => [o.key, o]))
      const candidates: Array<{ src: ObjectRecord; dst: ObjectRecord }> = []
      for (const s of sourceObjects) {
        const d = targetMap.get(s.key)
        if (!d || s.size !== d.size || !s.etag || !d.etag || s.etag === d.etag) continue
        if (isMultipartEtag(s.etag) || isMultipartEtag(d.etag)) {
          candidates.push({ src: s, dst: d })
        }
      }
      if (candidates.length === 0) return

      const srcStore = openMinio(source)
      const dstStore = openMinio(target)
      await mapConcurrent(candidates, 4, async ({ src, dst }) => {
        const [srcStat, dstStat] = await Promise.all([
          srcStore.client.statObject(srcStore.bucket, src.key).catch(() => null),
          dstStore.client.statObject(dstStore.bucket, dst.key).catch(() => null),
        ])
        src.sourceEtag = readObjectMeta(srcStat?.metaData, 'dtv-source-etag')
        dst.sourceEtag = readObjectMeta(dstStat?.metaData, 'dtv-source-etag')
        src.contentMd5 = isPlainMd5Etag(src.etag)
          ? src.etag!.toLowerCase()
          : readObjectMeta(srcStat?.metaData, 'dtv-content-md5')?.toLowerCase() ?? null
        dst.contentMd5 = isPlainMd5Etag(dst.etag)
          ? dst.etag!.toLowerCase()
          : readObjectMeta(dstStat?.metaData, 'dtv-content-md5')?.toLowerCase() ?? null

        // 若头部元数据已可确认一致或明确不同，无需拉取对象内容。
        if (areObjectsEquivalent(src, dst, false, true)) return
        if (src.contentMd5 && dst.contentMd5) return

        // 兜底：若仅一侧为多段上传且另一侧已有单段 MD5，则仅对多段一侧流式计算 MD5 进行精确核验。
        if (!src.contentMd5 && dst.contentMd5) {
          src.contentMd5 = await streamHash(await srcStore.client.getObject(srcStore.bucket, src.key), 'md5')
        } else if (!dst.contentMd5 && src.contentMd5) {
          dst.contentMd5 = await streamHash(await dstStore.client.getObject(dstStore.bucket, dst.key), 'md5')
        }
      })
    },

    async snapshotDatabase(settings) {
      return withPgClient(settings.databaseUrl, async client => {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        await client.query("SET LOCAL TIME ZONE 'UTC'")
        try {
          const schemaCheck = await client.query<{ exists: boolean }>(
            'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
            [targetSchema],
          )
          const schemaExists = Boolean(schemaCheck.rows[0]?.exists)
          if (!schemaExists) {
            await client.query('COMMIT')
            return { schemaExists: false, tables: [], foreignKeys: [] }
          }
          const tableNames = await listSchemaTables(client)
          const foreignKeys = await readForeignKeys(client)
          const columnsByTable = await readAllSchemaColumns(client)
          const constraintsByTable = await readAllSchemaConstraints(client)
          const indexesByTable = await readAllSchemaIndexes(client)
          const tables: TableSnapshot[] = []
          for (const name of tableNames) {
            const result = await client.query<Record<string, unknown>>({
              text: `SELECT * FROM ${qualifiedTable(name)}`,
              types: rawTextQueryTypes,
            })
            tables.push({
              name,
              columns: columnsByTable.get(name) ?? [],
              constraints: constraintsByTable.get(name) ?? [],
              indexes: indexesByTable.get(name) ?? [],
              rows: result.rows,
            })
          }
          await client.query('COMMIT')
          return { schemaExists: true, tables, foreignKeys }
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {})
          throw error
        }
      })
    },

    async applyDatabaseSnapshot(settings, snapshot) {
      if (!snapshot.schemaExists || snapshot.tables.length === 0) {
        return { tablesCreated: [], tablesSynced: [], rowsSynced: 0 }
      }
      const byName = new Map(snapshot.tables.map(t => [t.name, t]))
      const insertOrder = topologicalSortTables(snapshot.tables.map(t => t.name), snapshot.foreignKeys)
      const deleteOrder = [...insertOrder].reverse()

      return withPgClient(settings.databaseUrl, async client => {
        await client.query('BEGIN')
        await client.query("SET LOCAL TIME ZONE 'UTC'")
        try {
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(targetSchema)}`)
          const existing = new Set(await listSchemaTables(client))
          const tablesCreated: string[] = []
          for (const name of insertOrder) {
            if (existing.has(name)) continue
            const table = byName.get(name)!
            // 先创建 BIGSERIAL / nextval 依赖的序列，避免空库建表时报错
            const seqAttachments: { seqSql: string; colName: string }[] = []
            for (const col of table.columns) {
              const seq = extractSequenceFromDefault(col.defaultSql)
              if (!seq) continue
              const seqSql = `${quoteIdent(seq.schema)}.${quoteIdent(seq.name)}`
              await client.query(`CREATE SEQUENCE IF NOT EXISTS ${seqSql}`)
              seqAttachments.push({ seqSql, colName: col.name })
            }
            await client.query(buildCreateTableSql(table))
            for (const { seqSql, colName } of seqAttachments) {
              await client.query(`ALTER SEQUENCE ${seqSql} OWNED BY ${qualifiedTable(name)}.${quoteIdent(colName)}`)
            }
            tablesCreated.push(name)
          }
          // 补建新建表的二级索引与外键约束。
          for (const name of tablesCreated) {
            const table = byName.get(name)!
            for (const indexSql of table.indexes) {
              await client.query(indexSql.replace(/^CREATE (UNIQUE )?INDEX /i, 'CREATE $1INDEX IF NOT EXISTS '))
            }
            for (const fk of table.constraints.filter(c => c.type === 'f')) {
              await client.query(`ALTER TABLE ${qualifiedTable(name)} ADD CONSTRAINT ${quoteIdent(fk.name)} ${fk.definition}`)
            }
          }
          // 先按子表到父表的逆拓扑顺序清空待同步表，确保 ON DELETE RESTRICT 约束安全通过。
          for (const name of deleteOrder) {
            await client.query(`DELETE FROM ${qualifiedTable(name)}`)
          }
          // 再按父表到子表的拓扑顺序分批写入源表数据，显著降低远端往返延迟。
          let rowsSynced = 0
          for (const name of insertOrder) {
            const table = byName.get(name)!
            if (table.rows.length > 0 && table.columns.length > 0) {
              const colList = table.columns.map(c => quoteIdent(c.name)).join(', ')
              const overriding = table.columns.some(c => c.identity === 'a') ? ' OVERRIDING SYSTEM VALUE' : ''
              const colCount = table.columns.length
              const batchSize = Math.max(1, Math.min(200, Math.floor(60000 / colCount)))
              for (let offset = 0; offset < table.rows.length; offset += batchSize) {
                const slice = table.rows.slice(offset, offset + batchSize)
                const params: unknown[] = []
                const valueTuples: string[] = []
                for (let r = 0; r < slice.length; r++) {
                  const row = slice[r]
                  const base = r * colCount
                  const placeholders: string[] = []
                  for (let c = 0; c < colCount; c++) {
                    placeholders.push(`$${base + c + 1}`)
                    params.push(serializeCellValue(row[table.columns[c].name], table.columns[c]))
                  }
                  valueTuples.push(`(${placeholders.join(', ')})`)
                }
                const insertSql = `INSERT INTO ${qualifiedTable(name)} (${colList})${overriding} VALUES ${valueTuples.join(', ')}`
                await client.query(insertSql, params)
                rowsSynced += slice.length
              }
            }
            // 同步该表所有自增/序列列，防止后续新写入撞主键。
            for (const col of table.columns) {
              if (!col.identity && !(col.defaultSql && /nextval\(/i.test(col.defaultSql))) continue
              const seqRes = await client.query<{ seq: string | null }>(
                'SELECT pg_get_serial_sequence($1, $2) AS seq',
                [`${targetSchema}.${name}`, col.name],
              )
              const seq = seqRes.rows[0]?.seq
              if (!seq) continue
              const maxRes = await client.query<{ max_id: string | null }>(
                `SELECT MAX(${quoteIdent(col.name)})::text AS max_id FROM ${qualifiedTable(name)}`,
              )
              const maxId = maxRes.rows[0]?.max_id
              if (maxId !== null && maxId !== undefined) {
                await client.query('SELECT setval($1::regclass, $2::bigint, true)', [seq, maxId])
              } else {
                await client.query('SELECT setval($1::regclass, 1, false)', [seq])
              }
            }
          }
          await client.query('COMMIT')
          return { tablesCreated, tablesSynced: insertOrder, rowsSynced }
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {})
          throw error
        }
      })
    },

    async syncObjects(source, target, options) {
      const src = openMinio(source)
      const dst = openMinio(target)
      if (!(await src.client.bucketExists(src.bucket))) {
        throw new HttpDomainError(503, `源对象存储桶「${src.bucket}」不存在。`)
      }
      if (!(await dst.client.bucketExists(dst.bucket))) {
        throw new HttpDomainError(503, `目标对象存储桶「${dst.bucket}」不存在。`)
      }
      const [sourceList, targetList] = await Promise.all([
        this.listObjects(source, options.verifySha256),
        this.listObjects(target, options.verifySha256),
      ])
      if (!options.verifySha256 && this.reconcileObjects) {
        await this.reconcileObjects(source, target, sourceList, targetList)
      }
      const sourceMap = new Map(sourceList.map(item => [item.key, item]))
      const targetMap = new Map(targetList.map(item => [item.key, item]))

      const toCopy: ObjectRecord[] = []
      let skipped = 0
      for (const item of sourceList) {
        const existing = targetMap.get(item.key)
        const same = Boolean(existing && areObjectsEquivalent(item, existing, options.verifySha256, true))
        if (same) skipped++
        else toCopy.push(item)
      }

      let bytesCopied = 0
      await mapConcurrent(toCopy, 4, async item => {
        const stat = await src.client.statObject(src.bucket, item.key).catch(() => null)
        const contentType = stat?.metaData?.['content-type'] ?? stat?.metaData?.['Content-Type'] ?? 'application/octet-stream'
        const size = stat?.size ?? item.size
        const sourceStream = await src.client.getObject(src.bucket, item.key)
        const hash = options.verifySha256 && !item.sha256 ? createHash('sha256') : null
        let uploadStream: Readable = sourceStream
        if (hash) {
          const pass = new PassThrough()
          sourceStream.on('data', chunk => hash.update(chunk))
          sourceStream.on('error', err => pass.destroy(err))
          sourceStream.pipe(pass)
          uploadStream = pass
        }
        const uploadMeta: Record<string, string> = { 'Content-Type': contentType }
        const srcEtag = item.etag ?? (typeof stat?.etag === 'string' ? stat.etag.replace(/^"+|"+$/g, '') : null)
        if (srcEtag) uploadMeta['x-amz-meta-dtv-source-etag'] = srcEtag
        const srcMd5 = isPlainMd5Etag(srcEtag)
          ? srcEtag!.toLowerCase()
          : readObjectMeta(stat?.metaData, 'dtv-content-md5')?.toLowerCase() ?? item.contentMd5 ?? null
        if (srcMd5) uploadMeta['x-amz-meta-dtv-content-md5'] = srcMd5
        await dst.client.putObject(dst.bucket, item.key, uploadStream, size, uploadMeta)
        if (options.verifySha256) {
          const expected = item.sha256 ?? hash!.digest('hex')
          const actual = await streamHash(await dst.client.getObject(dst.bucket, item.key), 'sha256')
          if (actual !== expected) {
            throw new HttpDomainError(502, `对象同步后 SHA-256 校验不一致：${item.key}`)
          }
        }
        bytesCopied += size
      })

      let deleted = 0
      if (options.deleteExtraObjects) {
        const extraKeys = targetList.filter(item => !sourceMap.has(item.key)).map(item => item.key)
        await mapConcurrent(extraKeys, 4, async key => {
          await dst.client.removeObject(dst.bucket, key)
          deleted++
        })
      }

      return {
        copied: toCopy.length,
        skipped,
        deleted,
        bytesCopied,
        verifiedSha256: options.verifySha256,
      }
    },
  }
}

export async function verifyProfileHealth(
  record: StoredProfileRecord,
  settings: StorageSettings | null,
  driver: StorageBackendDriver,
): Promise<StorageHealthReport> {
  const checkedAt = new Date().toISOString()
  if (record.mode === 'local-fallback' || !settings) {
    return {
      profileId: record.id,
      mode: record.mode,
      ok: true,
      checkedAt,
      postgres: {
        ok: true,
        latencyMs: 0,
        summary: '本地 SQLite / JSON 文件模式',
        schemaExists: false,
        tables: [],
        error: null,
      },
      objectStore: {
        ok: true,
        latencyMs: 0,
        summary: '本地资产目录模式',
        bucketExists: true,
        objectCount: 0,
        totalBytes: 0,
        error: null,
      },
    }
  }
  const [postgres, objectStore] = await Promise.all([
    driver.inspectPostgres(settings),
    driver.inspectObjectStore(settings),
  ])
  return {
    profileId: record.id,
    mode: record.mode,
    ok: postgres.ok && objectStore.ok,
    checkedAt,
    postgres,
    objectStore,
  }
}

export async function compareProfiles(
  source: { record: StoredProfileRecord; settings: StorageSettings },
  target: { record: StoredProfileRecord; settings: StorageSettings },
  options: { verifySha256: boolean },
  driver: StorageBackendDriver,
): Promise<StorageDiffReport> {
  const [sourcePg, targetPg, sourceObjects, targetObjects] = await Promise.all([
    driver.inspectPostgres(source.settings),
    driver.inspectPostgres(target.settings),
    driver.listObjects(source.settings, options.verifySha256),
    driver.listObjects(target.settings, options.verifySha256),
  ])
  if (!sourcePg.ok) throw new HttpDomainError(503, `源数据库「${source.record.name}」不可用：${sourcePg.error}`)
  if (!targetPg.ok) throw new HttpDomainError(503, `目标数据库「${target.record.name}」不可用：${targetPg.error}`)
  if (!options.verifySha256 && driver.reconcileObjects) {
    await driver.reconcileObjects(source.settings, target.settings, sourceObjects, targetObjects)
  }
  return compareInventories(
    source.record,
    target.record,
    sourcePg.tables,
    targetPg.tables,
    sourceObjects,
    targetObjects,
    options.verifySha256,
  )
}

export async function executeProfileSync(
  source: { record: StoredProfileRecord; settings: StorageSettings },
  target: { record: StoredProfileRecord; settings: StorageSettings },
  options: { scope: StorageSyncScope; deleteExtraObjects: boolean; verifySha256: boolean },
  driver: StorageBackendDriver,
): Promise<Omit<StorageSyncReport, 'reloadedPlugins'>> {
  const startedAt = new Date().toISOString()
  let databaseResult: StorageSyncReport['database'] = null
  let objectResult: StorageSyncReport['objectStore'] = null

  if (options.scope === 'all' || options.scope === 'database') {
    const snapshot = await driver.snapshotDatabase(source.settings)
    databaseResult = await driver.applyDatabaseSnapshot(target.settings, snapshot)
  }

  if (options.scope === 'all' || options.scope === 'objects') {
    objectResult = await driver.syncObjects(source.settings, target.settings, {
      deleteExtraObjects: options.deleteExtraObjects,
      verifySha256: options.verifySha256,
    })
  }

  return {
    sourceId: source.record.id,
    targetId: target.record.id,
    direction: describeSyncDirection(source.record, target.record),
    scope: options.scope,
    startedAt,
    finishedAt: new Date().toISOString(),
    database: databaseResult,
    objectStore: objectResult,
  }
}
