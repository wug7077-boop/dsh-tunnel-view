import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import type { BusinessInstance, EngineeringObjectRef, EngineeringSpaceKind } from '../engineering-objects-contract.js'
import { replaceSceneJson } from '../scene-config-write.js'
import { failure, type Catalog, type State } from './store.js'

export interface BusinessRecord extends Omit<BusinessInstance, 'binding'> {
  target: { ref: EngineeringObjectRef; name: string } | null
}

export function objectKey(ref: EngineeringObjectRef) {
  return ref.kind + ':' + ref.id
}

type PlanWrite = (current: BusinessRecord | undefined, catalog: State | undefined) => BusinessRecord

interface BusinessStore {
  init(): Promise<void>
  close(): Promise<void>
  get(id: string): Promise<BusinessRecord | undefined>
  list(spaceKind?: EngineeringSpaceKind): Promise<BusinessRecord[]>
  bindings(refs: EngineeringObjectRef[]): Promise<BusinessRecord[]>
  write(id: string, target: EngineeringObjectRef | null, plan: PlanWrite): Promise<BusinessRecord>
}

function occupied(row: BusinessRecord | undefined): never {
  return failure(409, row ? '该空间已绑定「' + row.name + '」（' + row.id + '）。' : '该空间刚被占用，请刷新后重试。')
}

function localStore(catalog: Catalog, directory: string | undefined): BusinessStore {
  const file = () => join(directory ?? failure(503, '请在独立 DSH 配置中设置 management.dataDir。'), 'business-objects.json')
  async function read(): Promise<BusinessRecord[]> {
    try {
      const saved = JSON.parse(await readFile(file(), 'utf8'))
      if (saved?.schemaVersion !== 1 || !Array.isArray(saved.instances)) return failure(503, '业务实例目录格式无法识别。')
      return saved.instances
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  return {
    async init() {},
    async close() {},
    async get(id) { return (await read()).find(row => row.id === id) },
    async list(spaceKind) {
      const rows = await read()
      return spaceKind ? rows.filter(row => row.businessType.kind === 'space' && row.businessType.spaceKind === spaceKind) : rows
    },
    async bindings(refs) {
      const keys = new Set(refs.map(objectKey))
      return (await read()).filter(row => row.target && keys.has(objectKey(row.target.ref)))
    },
    write(id, target, plan) {
      return catalog.withLocalSnapshot(async state => {
        const rows = await read()
        const index = rows.findIndex(row => row.id === id)
        const next = plan(rows[index], state)
        if (target) {
          const key = objectKey(target)
          const other = rows.find(row => row.id !== id && row.target && objectKey(row.target.ref) === key)
          if (other) occupied(other)
        }
        if (index === -1) rows.push(next)
        else rows[index] = next
        await replaceSceneJson(file(), { schemaVersion: 1, instances: rows })
        return next
      })
    },
  }
}

function postgresStore(catalog: Catalog, connectionString: string): BusinessStore {
  const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 5000 })
  pool.on('error', () => {})
  return {
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS tunnel_view.business_instances (
        id text PRIMARY KEY,
        revision bigint NOT NULL,
        target_kind text,
        target_id bigint,
        body jsonb NOT NULL,
        CHECK ((target_kind IS NULL) = (target_id IS NULL)),
        CONSTRAINT business_instances_target_unique UNIQUE (target_kind, target_id)
      )`)
    },
    close: () => pool.end(),
    async get(id) {
      const { rows } = await pool.query('SELECT body FROM tunnel_view.business_instances WHERE id = $1', [id])
      return rows[0]?.body
    },
    async list(spaceKind) {
      const { rows } = spaceKind
        ? await pool.query(`SELECT body FROM tunnel_view.business_instances
          WHERE body->'businessType'->>'kind' = 'space' AND body->'businessType'->>'spaceKind' = $1`, [spaceKind])
        : await pool.query('SELECT body FROM tunnel_view.business_instances')
      return rows.map(row => row.body)
    },
    async bindings(refs) {
      const { rows } = await pool.query(`SELECT body FROM tunnel_view.business_instances
        WHERE (target_kind, target_id) IN (SELECT kind, id FROM jsonb_to_recordset($1::jsonb) AS ref(kind text, id bigint))`,
      [JSON.stringify(refs)])
      return rows.map(row => row.body)
    },
    async write(id, target, plan) {
      const transaction = await pool.connect()
      try {
        await transaction.query('BEGIN')
        const state = target ? await catalog.readForBinding(transaction) : undefined
        const { rows } = await transaction.query('SELECT body FROM tunnel_view.business_instances WHERE id = $1', [id])
        const current = rows[0]?.body as BusinessRecord | undefined
        const next = plan(current, state)
        const values = [id, next.revision, next.target?.ref.kind ?? null, next.target?.ref.id ?? null, next]
        if (current) {
          const saved = await transaction.query(`UPDATE tunnel_view.business_instances
            SET revision = $2, target_kind = $3, target_id = $4, body = $5 WHERE id = $1 AND revision = $6`,
          [...values, current.revision])
          if (!saved.rowCount) return failure(409, '业务实例已更新，请刷新后重新编辑。')
        } else {
          await transaction.query(`INSERT INTO tunnel_view.business_instances (id, revision, target_kind, target_id, body)
            VALUES ($1, $2, $3, $4, $5)`, values)
        }
        await transaction.query('COMMIT')
        return next
      } catch (error) {
        await transaction.query('ROLLBACK').catch(() => undefined)
        if (target && (error as { constraint?: string }).constraint === 'business_instances_target_unique') {
          const { rows } = await transaction.query(`SELECT body FROM tunnel_view.business_instances
            WHERE target_kind = $1 AND target_id = $2`, [target.kind, target.id])
          return occupied(rows[0]?.body)
        }
        throw error
      } finally {
        transaction.release()
      }
    },
  }
}

export function openBusinessStore(catalog: Catalog, directory: string | undefined, connectionString?: string) {
  return connectionString ? postgresStore(catalog, connectionString) : localStore(catalog, directory)
}
