import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { Client } from 'minio'
import pg from 'pg'
import { asRecord } from '../domain-error.js'
import { failure, type State } from './store.js'

export interface StorageSettings {
  databaseUrl: string
  objectStore: { endPoint: string; port: number; useSSL: boolean; accessKey: string; secretKey: string; bucket: string }
}

export async function readStorageSettings(file: string): Promise<StorageSettings> {
  if (!isAbsolute(file)) return failure(503, '存储配置须使用绝对路径。')
  const value = asRecord(JSON.parse(await readFile(file, 'utf8')))
  const objects = asRecord(value.objectStore)
  const { databaseUrl } = value
  const { endPoint, port, useSSL, accessKey, secretKey, bucket } = objects
  if (typeof databaseUrl !== 'string' || !/^postgres(?:ql)?:\/\//.test(databaseUrl) ||
      typeof endPoint !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof useSSL !== 'boolean' || typeof accessKey !== 'string' || typeof secretKey !== 'string' ||
      typeof bucket !== 'string' || !bucket.trim()) return failure(503, '数据库或对象库配置不完整。')
  return { databaseUrl, objectStore: { endPoint, port, useSSL, accessKey, secretKey, bucket } }
}

function checkState(value: State | undefined): State | undefined {
  if (value && (value.schemaVersion !== 1 || !Number.isSafeInteger(value.nextId) ||
      ![value.templates, value.models, value.resources, value.placements, value.spaces].every(Array.isArray))) {
    return failure(503, '数据库中的管理目录格式无法识别。')
  }
  return value
}

export function openRemoteStorage(settings: StorageSettings) {
  const pool = new pg.Pool({ connectionString: settings.databaseUrl, max: 6, connectionTimeoutMillis: 5000 })
  pool.on('error', () => {})
  const { bucket, ...options } = settings.objectStore
  const objects = new Client(options)
  let cached: { revision: string; state: State } | undefined
  async function init() {
    const existing = await pool.query("SELECT to_regclass('tunnel_view.catalog') AS catalog")
    if (existing.rows[0]?.catalog) return
    await pool.query('CREATE SCHEMA IF NOT EXISTS tunnel_view')
    await pool.query(
      'CREATE TABLE IF NOT EXISTS tunnel_view.catalog (id smallint PRIMARY KEY CHECK (id = 1), revision bigint NOT NULL, body jsonb NOT NULL)',
    )
  }
  async function read() {
    const previous = cached
    if (previous) {
      const { rows } = await pool.query('SELECT revision FROM tunnel_view.catalog WHERE id = 1')
      if (rows[0]?.revision === previous.revision) return previous.state
    }
    const { rows } = await pool.query('SELECT revision, body FROM tunnel_view.catalog WHERE id = 1')
    const state = checkState(rows[0]?.body)
    cached = state ? { revision: rows[0].revision, state } : undefined
    return state
  }
  async function readForBinding(transaction: pg.PoolClient) {
    const { rows } = await transaction.query('SELECT body FROM tunnel_view.catalog WHERE id = 1 FOR SHARE')
    if (rows.length) return checkState(rows[0].body)
    // A legacy profile may still read the local seed. Block a first upsert while that seed is used.
    await transaction.query('LOCK TABLE tunnel_view.catalog IN SHARE MODE')
    const initial = await transaction.query('SELECT body FROM tunnel_view.catalog WHERE id = 1')
    return checkState(initial.rows[0]?.body)
  }
  async function write<T>(initial: () => Promise<State>, mutate: (state: State) => T | Promise<T>) {
    const connection = await pool.connect()
    try {
      await connection.query('BEGIN')
      await connection.query('SELECT pg_advisory_xact_lock(20261123, 4178)')
      const { rows } = await connection.query('SELECT body FROM tunnel_view.catalog WHERE id = 1')
      const state = checkState(rows[0]?.body) ?? await initial()
      const result = await mutate(state)
      const saved = await connection.query(
        'INSERT INTO tunnel_view.catalog (id, revision, body) VALUES (1, 1, $1) ' +
        'ON CONFLICT (id) DO UPDATE SET revision = catalog.revision + 1, body = EXCLUDED.body RETURNING revision', [state])
      await connection.query('COMMIT')
      cached = { revision: saved.rows[0].revision, state }
      return result
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      connection.release()
    }
  }
  return {
    init, read, readForBinding, write, close: () => pool.end(),
    put: (file: string, key: string) => objects.fPutObject(bucket, key, file, { 'Content-Type': 'model/gltf-binary' }),
    get: (key: string) => objects.getObject(bucket, key),
  }
}
export type RemoteStorage = ReturnType<typeof openRemoteStorage>
