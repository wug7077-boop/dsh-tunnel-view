import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { access, mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { serializeFileWrite } from './scene-config-write.js'
import { readStorageSettings } from './storage-settings.js'

export interface PluginStorageConfig {
  /** PostgreSQL 独立表所在库的配置文件，须为绝对路径；未指定时依次找 DSH_TUNNEL_STORAGE_CONFIG 与 ${DSH_HOME}/storage-config.json。 */
  storageConfigFile?: string
  /** 本地 SQLite 回退文件，须为绝对路径或 :memory:；文件名由各插件自己指定。 */
  stateFile: string
}

type Param = string | number | boolean | null
export type Row = Record<string, unknown>
/** SQL 统一用 `?` 作占位符，PostgreSQL 下改写为 $1、$2……。 */
export type Query = (sql: string, params?: Param[]) => Promise<Row[]>

/** 插件独立表的存储基座：表结构与 404/409 语义归各插件仓储，这里只管连接与事务。 */
export interface PluginStorage {
  /** true 表示 PostgreSQL（表建在 tunnel_view 模式下），false 表示本地 SQLite。 */
  remote: boolean
  /** 已打开的本地数据库的规范路径。 */
  localFile?: string
  /** 在一个事务里执行操作，操作抛错即回滚并把异常原样抛出；readOnly 用于一致性读取。 */
  transaction<T>(operation: (query: Query) => Promise<T>, readOnly?: boolean): Promise<T>
  close(): Promise<void>
}

/** Keep a store's table initialization and seed atomic when another plugin creates the namespace first. */
export async function initializePluginTables(db: PluginStorage, lockName: string, initialize: (q: Query) => Promise<void>) {
  if (!db.remote) return db.transaction(initialize)
  const schemaExists = "SELECT 1 FROM pg_namespace WHERE nspname = 'tunnel_view'"
  const provision = async (q: Query) => {
    await q('SELECT pg_advisory_xact_lock(hashtext(?))', [lockName])
    if (!(await q(schemaExists)).length) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
    await initialize(q)
  }
  try {
    await db.transaction(provision)
  } catch (error) {
    if (!(error instanceof pg.DatabaseError) || error.code !== '23505' || error.constraint !== 'pg_namespace_nspname_index') throw error
    if (!(await db.transaction(q => q(schemaExists), true)).length) throw error
    await db.transaction(provision)
  }
}

/**
 * 按 storageConfigFile → DSH_TUNNEL_STORAGE_CONFIG → ${DSH_HOME}/storage-config.json 取第一个存在的配置；
 * 配置损坏或不可读时直接抛出，不回落本地库。配置文件与资产、地形共用，须同时含 databaseUrl 与 objectStore。
 * 只建数据库连接，不建 schema 与表，也不触碰资产目录的表和咨询锁。
 */
export type StorageTarget = { databaseUrl: string } | { stateFile: string }

export async function resolvePluginStorage(config: PluginStorageConfig): Promise<StorageTarget> {
  const candidates = [config.storageConfigFile, process.env.DSH_TUNNEL_STORAGE_CONFIG,
    join(process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view'), 'storage-config.json')]
  let file: string | undefined
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    if (!isAbsolute(candidate)) throw new Error('存储配置须使用绝对路径。')
    try {
      await access(candidate)
      file = candidate
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (file !== undefined) {
    const { databaseUrl } = await readStorageSettings(file)
    return { databaseUrl }
  }
  return { stateFile: config.stateFile }
}

// 跨插件提交由外层持有正式目录锁。显式参加的同库操作复用事务；分库时按目录、环境库的顺序持锁。
const identities = new WeakMap<PluginStorage, string | PluginStorage>()
const transactionScope = new AsyncLocalStorage<ReadonlyArray<{ identity: string | PluginStorage; query?: Query }>>()

export async function sharePluginTransaction<T>(db: PluginStorage, query: Query, operation: () => Promise<T>) {
  const scope = { identity: identities.get(db) ?? db, query: query as Query | undefined }
  try { return await transactionScope.run([scope, ...(transactionScope.getStore() ?? [])], operation) }
  finally { scope.query = undefined }
}

export function joinPluginTransaction<T>(db: PluginStorage, operation: (query: Query) => Promise<T>, readOnly = false) {
  const identity = identities.get(db) ?? db
  const scope = transactionScope.getStore()?.find(scope => scope.query && scope.identity === identity)
  return scope?.query ? operation(scope.query) : db.transaction(operation, readOnly)
}

export async function openPluginStorage(target: StorageTarget): Promise<PluginStorage> {
  const db = 'databaseUrl' in target ? postgresStorage(target.databaseUrl) : await sqliteStorage(target.stateFile)
  identities.set(db, 'databaseUrl' in target ? target.databaseUrl : db.localFile ?? db)
  return db
}

export async function connectPluginStorage(config: PluginStorageConfig): Promise<PluginStorage> {
  return openPluginStorage(await resolvePluginStorage(config))
}

/** 只替换 SQL 代码里的问号；带引号的文本、标识符和注释都按原样传给驱动。 */
function postgresPlaceholders(sql: string): string {
  // 普通标识符可以含 $。整词跳过，避免把词中的 $tag$ 当作字符串开头。
  const tokens = /e'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|\?/gi
  let result = ''
  let start = 0
  let parameter = 0
  for (let match; (match = tokens.exec(sql)) !== null;) {
    const token = match[0]
    if (token === '?') {
      result += sql.slice(start, match.index) + '$' + ++parameter
      start = tokens.lastIndex
    } else if (token === '/*') {
      const delimiters = /\/\*|\*\//g
      delimiters.lastIndex = tokens.lastIndex
      let depth = 1
      while (depth > 0) {
        const delimiter = delimiters.exec(sql)
        if (!delimiter) break
        depth += delimiter[0] === '/*' ? 1 : -1
      }
      tokens.lastIndex = depth === 0 ? delimiters.lastIndex : sql.length
    } else if (token.startsWith('$')) {
      const end = sql.indexOf(token, tokens.lastIndex)
      tokens.lastIndex = end < 0 ? sql.length : end + token.length
    }
  }
  return result + sql.slice(start)
}

function postgresStorage(connectionString: string): PluginStorage {
  const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 5000 })
  // pg 会丢弃断开的空闲连接。
  pool.on('error', () => {})
  return {
    remote: true,
    async transaction(operation, readOnly) {
      const connection = await pool.connect()
      const runSql = (sql: string, params: Param[] = []) => connection.query(postgresPlaceholders(sql), params)
      let active = true
      const callbackQuery: Query = async (sql, params) => {
        if (!active) throw new Error('PostgreSQL 事务已结束。')
        return (await runSql(sql, params)).rows
      }
      let rolledBack = false
      let discard = false
      const onError = () => { discard = true }
      connection.on('error', onError)
      try {
        await runSql(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
        let result
        try { result = await operation(callbackQuery) } finally { active = false }
        const commit = await runSql('COMMIT')
        rolledBack = commit.command === 'ROLLBACK'
        if (commit.command !== 'COMMIT') throw new Error('PostgreSQL 事务未提交：' + commit.command)
        return result
      } catch (error) {
        if (!rolledBack) {
          try { await runSql('ROLLBACK') } catch { discard = true }
        }
        throw error
      } finally {
        connection.off('error', onError)
        connection.release(discard)
      }
    },
    close: () => pool.end(),
  }
}

async function sqliteStorage(stateFile: string): Promise<PluginStorage> {
  if (stateFile !== ':memory:' && !isAbsolute(stateFile)) throw new Error('stateFile 需要绝对路径，或使用 :memory:。')
  const ephemeral = stateFile === ':memory:'
  if (!ephemeral) await mkdir(dirname(stateFile), { recursive: true })
  // 同一文件的读改写串行执行；内存库每个连接各成一队。
  const db = new DatabaseSync(stateFile)
  let queueKey: string
  try {
    queueKey = ephemeral ? ':memory:#' + randomUUID() : await realpath(stateFile)
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  } catch (error) {
    db.close()
    throw error
  }
  return {
    remote: false, localFile: ephemeral ? undefined : queueKey,
    transaction: (operation, readOnly) => serializeFileWrite(queueKey, async () => {
      const priorQueryOnly = readOnly && db.prepare('PRAGMA query_only').get()?.query_only
      if (readOnly) db.exec('PRAGMA query_only = ON')
      let active = true
      const query: Query = async (sql, params = []) => {
        if (!active || !db.isTransaction) throw new Error('SQLite 事务已结束。')
        return db.prepare(sql).all(...params.map(p => typeof p === 'boolean' ? Number(p) : p))
      }
      try {
        db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
        const result = await operation(query)
        db.exec('COMMIT')
        return result
      } catch (error) {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch { /* 保留最初的事务错误。 */ }
        }
        throw error
      } finally {
        active = false
        if (readOnly) db.exec(priorQueryOnly ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
      }
    }),
    close: () => serializeFileWrite(queueKey, async () => { db.close() }),
  }
}
