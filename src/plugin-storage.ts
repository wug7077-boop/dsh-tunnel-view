import { randomUUID } from 'node:crypto'
import { access, mkdir } from 'node:fs/promises'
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
/** SQL 统一用 `?` 作占位符，PostgreSQL 下改写为 $1、$2……，所以字面量里不能出现问号。 */
export type Query = (sql: string, params?: Param[]) => Promise<Row[]>

/** 插件独立表的存储基座：表结构与 404/409 语义归各插件仓储，这里只管连接与事务。 */
export interface PluginStorage {
  /** true 表示 PostgreSQL（表建在 tunnel_view 模式下），false 表示本地 SQLite。 */
  remote: boolean
  /** 在一个事务里执行操作，操作抛错即回滚并把异常原样抛出；readOnly 用于一致性读取。 */
  transaction<T>(operation: (query: Query) => Promise<T>, readOnly?: boolean): Promise<T>
  close(): Promise<void>
}

/**
 * 按 storageConfigFile → DSH_TUNNEL_STORAGE_CONFIG → ${DSH_HOME}/storage-config.json 取第一个存在的配置；
 * 配置损坏或不可读时直接抛出，不回落本地库。配置文件与资产、地形共用，须同时含 databaseUrl 与 objectStore。
 * 只建数据库连接，不建 schema 与表，也不触碰资产目录的表和咨询锁。
 */
export async function connectPluginStorage(config: PluginStorageConfig): Promise<PluginStorage> {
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
    return postgresStorage(databaseUrl)
  }
  return sqliteStorage(config.stateFile)
}

function postgresStorage(connectionString: string): PluginStorage {
  const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 5000 })
  // pg 会丢弃断开的空闲连接。
  pool.on('error', () => {})
  return {
    remote: true,
    async transaction(operation, readOnly) {
      const connection = await pool.connect()
      const query: Query = async (sql, params = []) => {
        let i = 0
        return (await connection.query(sql.replace(/\?/g, () => '$' + ++i), params)).rows
      }
      try {
        await query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
        const result = await operation(query)
        await query('COMMIT')
        return result
      } catch (error) {
        await query('ROLLBACK').catch(() => {})
        throw error
      } finally { connection.release() }
    },
    close: () => pool.end(),
  }
}

async function sqliteStorage(stateFile: string): Promise<PluginStorage> {
  if (stateFile !== ':memory:' && !isAbsolute(stateFile)) throw new Error('stateFile 需要绝对路径，或使用 :memory:。')
  const ephemeral = stateFile === ':memory:'
  if (!ephemeral) await mkdir(dirname(stateFile), { recursive: true })
  // 同一文件的读改写串行执行；内存库每个连接各成一队。
  const queueKey = ephemeral ? ':memory:#' + randomUUID() : stateFile
  const db = new DatabaseSync(stateFile)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  const query: Query = async (sql, params = []) =>
    db.prepare(sql).all(...params.map(p => typeof p === 'boolean' ? Number(p) : p))
  return {
    remote: false,
    transaction: (operation, readOnly) => serializeFileWrite(queueKey, async () => {
      db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
      try {
        const result = await operation(query)
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }),
    close: () => serializeFileWrite(queueKey, async () => { db.close() }),
  }
}
