import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg, { type PoolClient } from 'pg'
import {
  businessTypeKey, type BusinessCatalogType, type BusinessInstance, type BusinessTypeRef, type EngineeringObjectRef,
  type PlacementBusinessTypeInput,
} from '../engineering-objects-contract.js'
import { replaceSceneJson } from '../scene-config-write.js'
import { failure, requireRevision, unique, type Catalog, type State } from './store.js'

export interface BusinessRecord extends Omit<BusinessInstance, 'binding'> {
  target: { ref: EngineeringObjectRef; name: string } | null
}

export function objectKey(ref: EngineeringObjectRef) {
  return ref.kind + ':' + ref.id
}

interface PlacementTypeSelection { placementId: number; revision: number; typeId: number }
interface PlacementTypeRecord { placementId: number; revision: number; type: BusinessCatalogType }

type PlanWrite = (current: BusinessRecord | undefined, catalog: State | undefined, type?: BusinessCatalogType) => BusinessRecord

interface BusinessStore {
  init(): Promise<void>
  close(): Promise<void>
  get(id: string): Promise<BusinessRecord | undefined>
  list(type?: BusinessTypeRef): Promise<BusinessRecord[]>
  bindings(refs: EngineeringObjectRef[]): Promise<BusinessRecord[]>
  listTypes(): Promise<BusinessCatalogType[]>
  /** 按名称取业务对象类型，不存在时创建；用于把启用的字典条目同步为稳定 id 的类型行。 */
  ensureType(name: string): Promise<BusinessCatalogType>
  createType(name: string): Promise<BusinessCatalogType>
  placementTypes(ids: number[]): Promise<PlacementTypeRecord[]>
  setPlacementType(id: number, input: PlacementBusinessTypeInput): Promise<{ id: number; revision: number }>
  registerMetaInstances(snapshot: State): Promise<boolean>
  write(id: string, target: EngineeringObjectRef | null, plan: PlanWrite): Promise<BusinessRecord>
  /** 删除未绑定或引用失效的业务实例；显式删除过的元模型实例身份会被记住，避免自动登记复活。 */
  delete(id: string, expectRevision: number): Promise<boolean>
}

function occupied(target: EngineeringObjectRef, row: BusinessRecord | undefined): never {
  const name = target.kind === 'placement' ? '该摆放' : '该空间'
  return failure(409, row ? name + '已绑定「' + row.name + '」（' + row.id + '）。' : name + '刚被占用，请刷新后重试。')
}

function ordinaryPlacement(state: State, id: number) {
  if (unique(state.placements, id, '摆放实例').metaModelId != null) return failure(409, '元模型摆放沿用元模型类型。')
}

function checkTypeChange(bound: boolean) {
  if (bound) return failure(409, '请先解除当前业务绑定，再更换业务对象类型。')
}

function duplicateType(): never {
  return failure(409, '已存在同名业务对象类型。')
}

function metaRegistration() {
  const registered = new Set<string>()
  const pendingSource = (row: State['placements'][number]) => row.metaModelId != null && !registered.has(String(row.id))
  return {
    needed: (state: State) => state.placements.some(pendingSource),
    records(state: State): BusinessRecord[] {
      const pending = state.placements.filter(pendingSource)
      if (!pending.length) return []
      const templates = new Map(state.templates.map(row => [row.id, row]))
      const models = new Set(state.models.map(row => row.id))
      const records: BusinessRecord[] = []
      for (const row of pending) {
        const template = templates.get(row.metaModelId!)
        if (!template || !models.has(row.modelId)) continue
        records.push({
          id: String(row.id), name: row.name, revision: 1, status: null, documents: [],
          businessType: { kind: 'meta-model', metaModelId: template.id, name: template.name },
          target: { ref: { kind: 'placement', id: row.id }, name: row.name },
        })
      }
      return records
    },
    remember(records: BusinessRecord[]) {
      for (const row of records) registered.add(row.id)
    },
  }
}

function mergeRegistrations(rows: BusinessRecord[], records: BusinessRecord[], retired?: ReadonlySet<string>) {
  if (!records.length) return false
  const ids = new Set(rows.map(row => row.id))
  const targets = new Set(rows.flatMap(row => row.target ? [objectKey(row.target.ref)] : []))
  const count = rows.length
  for (const row of records) {
    // An explicitly detached or deleted instance still owns its original identity.
    if (ids.has(row.id) || retired?.has(row.id)) continue
    const key = objectKey(row.target!.ref)
    rows.push(targets.has(key) ? { ...row, target: null } : row)
    ids.add(row.id)
    targets.add(key)
  }
  return rows.length !== count
}

function localStore(catalog: Catalog, directory: string | undefined): BusinessStore {
  const legacy = metaRegistration()
  const file = () => join(directory ?? failure(503, '请在独立 DSH 配置中设置 management.dataDir。'), 'business-objects.json')
  interface BusinessState {
    schemaVersion: 1
    instances: BusinessRecord[]
    types: BusinessCatalogType[]
    placementTypes: PlacementTypeSelection[]
    /** 显式删除过的元模型实例身份，重启后仍阻止自动登记复活。 */
    retired: string[]
  }
  async function read(): Promise<BusinessState> {
    try {
      const saved = JSON.parse(await readFile(file(), 'utf8'))
      if (saved?.schemaVersion !== 1 || !Array.isArray(saved.instances)) return failure(503, '业务实例目录格式无法识别。')
      const { types = [], placementTypes = [], retired = [] } = saved
      if (!Array.isArray(types) || !Array.isArray(placementTypes) || !Array.isArray(retired)) {
        return failure(503, '业务类型目录格式无法识别。')
      }
      return { ...saved, types, placementTypes, retired }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { schemaVersion: 1, instances: [], types: [], placementTypes: [], retired: [] }
      }
      throw error
    }
  }
  const save = (data: BusinessState) => replaceSceneJson(file(), data)
  return {
    async init() {},
    async close() {},
    async get(id) { return (await read()).instances.find(row => row.id === id) },
    async list(type) {
      const { instances: rows } = await read()
      if (!type) return rows
      const key = businessTypeKey(type)
      return rows.filter(row => businessTypeKey(row.businessType) === key)
    },
    async bindings(refs) {
      const keys = new Set(refs.map(objectKey))
      return (await read()).instances.filter(row => row.target && keys.has(objectKey(row.target.ref)))
    },
    async listTypes() { return (await read()).types },
    ensureType(name) {
      return catalog.withLocalSnapshot(async () => {
        const data = await read()
        const existing = data.types.find(row => row.name === name)
        if (existing) return existing
        const id = data.types.reduce((highest, row) => Math.max(highest, row.id), 0) + 1
        const type: BusinessCatalogType = { kind: 'catalog', id, name }
        data.types.push(type)
        await save(data)
        return type
      })
    },
    createType(name) {
      return catalog.withLocalSnapshot(async () => {
        const data = await read()
        if (data.types.some(row => row.name === name)) return duplicateType()
        const id = data.types.reduce((highest, row) => Math.max(highest, row.id), 0) + 1
        const type: BusinessCatalogType = { kind: 'catalog', id, name }
        data.types.push(type)
        await save(data)
        return type
      })
    },
    async placementTypes(ids) {
      if (!ids.length) return []
      const requested = new Set(ids)
      const data = await read()
      const types = new Map(data.types.map(type => [type.id, type]))
      return data.placementTypes.flatMap(({ placementId, typeId, revision }) => {
        const type = types.get(typeId)
        return requested.has(placementId) && type ? [{ placementId, type, revision }] : []
      })
    },
    setPlacementType(id, { typeId, expectRevision }) {
      return catalog.withLocalSnapshot(async state => {
        ordinaryPlacement(state, id)
        const data = await read()
        const current = data.placementTypes.find(row => row.placementId === id)
        requireRevision(expectRevision, current?.revision ?? 0)
        unique(data.types, typeId, '业务对象类型')
        if (current?.typeId === typeId) return { id, revision: current.revision }
        checkTypeChange(data.instances.some(row => row.target?.ref.kind === 'placement' && row.target.ref.id === id))
        const revision = (current?.revision ?? 0) + 1
        if (current) Object.assign(current, { typeId, revision })
        else data.placementTypes.push({ placementId: id, typeId, revision })
        await save(data)
        return { id, revision }
      })
    },
    async registerMetaInstances(snapshot) {
      if (!legacy.needed(snapshot)) return false
      return catalog.withLocalSnapshot(async state => {
        const records = legacy.records(state)
        const data = await read()
        const changed = mergeRegistrations(data.instances, records, new Set(data.retired))
        if (changed) await save(data)
        legacy.remember(records)
        return changed
      })
    },
    write(id, target, plan) {
      return catalog.withLocalSnapshot(async state => {
        const data = await read()
        const rows = data.instances
        const records = legacy.records(state)
        mergeRegistrations(rows, records, new Set(data.retired))
        const index = rows.findIndex(row => row.id === id)
        const selection = target?.kind === 'placement' ? data.placementTypes.find(row => row.placementId === target.id) : undefined
        const type = selection && data.types.find(type => type.id === selection.typeId)
        const next = plan(rows[index], state, type)
        if (target) {
          const key = objectKey(target)
          const other = rows.find(row => row.id !== id && row.target && objectKey(row.target.ref) === key)
          if (other) occupied(target, other)
        }
        if (index === -1) rows.push(next)
        else rows[index] = next
        await save(data)
        legacy.remember(records)
        return next
      })
    },
    delete(id, expectRevision) {
      return catalog.withLocalSnapshot(async () => {
        const data = await read()
        const row = data.instances.find(item => item.id === id)
        if (!row) return failure(404, '找不到业务实例。')
        requireRevision(expectRevision, row.revision)
        data.instances = data.instances.filter(item => item.id !== id)
        if (/^\d+$/.test(id) && !data.retired.includes(id)) data.retired.push(id)
        await save(data)
        return true
      })
    },
  }
}

function postgresStore(catalog: Catalog, connectionString: string): BusinessStore {
  const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 5000 })
  pool.on('error', () => {})
  const legacy = metaRegistration()
  async function inTransaction<T>(operation: (transaction: PoolClient) => Promise<T>) {
    const transaction = await pool.connect()
    try {
      await transaction.query('BEGIN')
      const value = await operation(transaction)
      await transaction.query('COMMIT')
      return value
    } catch (error) {
      await transaction.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      transaction.release()
    }
  }
  async function register(transaction: PoolClient, state: State) {
    const { rows: retiredRows } = await transaction.query('SELECT id FROM tunnel_view.business_retired_instances')
    const retired = new Set(retiredRows.map(row => row.id as string))
    const records = legacy.records(state).filter(row => !retired.has(row.id))
    if (!records.length) return { records, changed: false }
    const inserted = await transaction.query(`INSERT INTO tunnel_view.business_instances (id, revision, target_kind, target_id, body)
      SELECT source.body->>'id', 1, 'placement', (source.body->>'id')::bigint, source.body
      FROM jsonb_array_elements($1::jsonb) AS source(body)
      ORDER BY (source.body->>'id')::bigint ON CONFLICT DO NOTHING`, [JSON.stringify(records)])
    let count = inserted.rowCount ?? 0
    if (count < records.length) {
      // Preserve the old identity if its placement is already claimed. An existing row, including a detached one, wins.
      const detached = await transaction.query(`INSERT INTO tunnel_view.business_instances (id, revision, body)
        SELECT source.body->>'id', 1, jsonb_set(source.body, '{target}', 'null')
        FROM jsonb_array_elements($1::jsonb) AS source(body)
        ORDER BY (source.body->>'id')::bigint ON CONFLICT (id) DO NOTHING`, [JSON.stringify(records)])
      count += detached.rowCount ?? 0
    }
    return { records, changed: count > 0 }
  }
  const typeWire = (row: { id: string; name: string }): BusinessCatalogType => ({ kind: 'catalog', id: Number(row.id), name: row.name })
  async function lockPlacementType(transaction: PoolClient, id: number, lock: 'FOR SHARE' | 'FOR UPDATE') {
    // Read the locked selection before resolving its type. A concurrent edit can change the type while this lock waits.
    const { rows } = await transaction.query(`SELECT type_id, revision FROM tunnel_view.business_placement_types
      WHERE placement_id = $1 ${lock}`, [id])
    const row = rows[0]
    return row && { typeId: Number(row.type_id), revision: Number(row.revision) }
  }
  async function findType(transaction: PoolClient, id: number) {
    const { rows } = await transaction.query('SELECT id, name FROM tunnel_view.business_types WHERE id = $1', [id])
    return rows.length ? typeWire(rows[0]) : undefined
  }
  return {
    async init() {
      const { rows } = await pool.query(`SELECT
        to_regclass('tunnel_view.business_instances') IS NOT NULL
        AND to_regclass('tunnel_view.business_types') IS NOT NULL
        AND to_regclass('tunnel_view.business_placement_types') IS NOT NULL
        AND to_regclass('tunnel_view.business_retired_instances') IS NOT NULL AS ready`)
      if (rows[0]?.ready) return
      await pool.query(`CREATE TABLE IF NOT EXISTS tunnel_view.business_instances (
        id text PRIMARY KEY,
        revision bigint NOT NULL,
        target_kind text,
        target_id bigint,
        body jsonb NOT NULL,
        CHECK ((target_kind IS NULL) = (target_id IS NULL)),
        CONSTRAINT business_instances_target_unique UNIQUE (target_kind, target_id)
      );
      CREATE TABLE IF NOT EXISTS tunnel_view.business_types (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name text NOT NULL UNIQUE,
        revision bigint NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS tunnel_view.business_placement_types (
        placement_id bigint PRIMARY KEY,
        type_id bigint NOT NULL REFERENCES tunnel_view.business_types(id),
        revision bigint NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tunnel_view.business_retired_instances (
        id text PRIMARY KEY,
        deleted_at timestamptz NOT NULL DEFAULT now()
      )`)
    },
    close: () => pool.end(),
    async get(id) {
      const { rows } = await pool.query('SELECT body FROM tunnel_view.business_instances WHERE id = $1', [id])
      return rows[0]?.body
    },
    async list(type) {
      const { rows } = type
        ? await pool.query(`SELECT body FROM tunnel_view.business_instances
          WHERE body->'businessType' @> $1::jsonb`, [type])
        : await pool.query('SELECT body FROM tunnel_view.business_instances')
      return rows.map(row => row.body)
    },
    async bindings(refs) {
      const { rows } = await pool.query(`SELECT body FROM tunnel_view.business_instances
        WHERE (target_kind, target_id) IN (SELECT kind, id FROM jsonb_to_recordset($1::jsonb) AS ref(kind text, id bigint))`,
      [JSON.stringify(refs)])
      return rows.map(row => row.body)
    },
    async listTypes() {
      const { rows } = await pool.query('SELECT id, name FROM tunnel_view.business_types ORDER BY id')
      return rows.map(typeWire)
    },
    async ensureType(name) {
      const inserted = await pool.query(`INSERT INTO tunnel_view.business_types (name) VALUES ($1)
        ON CONFLICT (name) DO NOTHING RETURNING id, name`, [name])
      if (inserted.rows.length) return typeWire(inserted.rows[0])
      const { rows } = await pool.query('SELECT id, name FROM tunnel_view.business_types WHERE name = $1', [name])
      return typeWire(rows[0])
    },
    async createType(name) {
      const { rows } = await pool.query(`INSERT INTO tunnel_view.business_types (name) VALUES ($1)
        ON CONFLICT (name) DO NOTHING RETURNING id, name`, [name])
      return rows.length ? typeWire(rows[0]) : duplicateType()
    },
    async placementTypes(ids) {
      if (!ids.length) return []
      const { rows } = await pool.query(`SELECT p.placement_id, p.revision, t.id, t.name
        FROM tunnel_view.business_placement_types p JOIN tunnel_view.business_types t ON t.id = p.type_id
        WHERE p.placement_id = ANY($1::bigint[])`, [ids])
      return rows.map(row => ({ placementId: Number(row.placement_id), revision: Number(row.revision), type: typeWire(row) }))
    },
    setPlacementType(id, { typeId, expectRevision }) {
      return inTransaction(async transaction => {
        ordinaryPlacement(await catalog.readForBinding(transaction), id)
        const current = await lockPlacementType(transaction, id, 'FOR UPDATE')
        requireRevision(expectRevision, current?.revision ?? 0)
        if (current?.typeId === typeId) return { id, revision: current.revision }
        const type = await transaction.query('SELECT id FROM tunnel_view.business_types WHERE id = $1', [typeId])
        if (!type.rowCount) return failure(404, '找不到业务对象类型。')
        const bindings = await transaction.query(`SELECT 1 FROM tunnel_view.business_instances
          WHERE target_kind = 'placement' AND target_id = $1`, [id])
        checkTypeChange(Boolean(bindings.rowCount))
        const revision = expectRevision + 1
        const saved = await transaction.query(`INSERT INTO tunnel_view.business_placement_types AS selection (placement_id, type_id, revision)
          VALUES ($1, $2, $3) ON CONFLICT (placement_id) DO UPDATE SET type_id = EXCLUDED.type_id, revision = EXCLUDED.revision
          WHERE selection.revision = $4`, [id, typeId, revision, expectRevision])
        if (!saved.rowCount) return failure(409, '资料已更新，请刷新后重新编辑。')
        return { id, revision }
      })
    },
    async registerMetaInstances(snapshot) {
      if (!legacy.needed(snapshot)) return false
      const { records, changed } = await inTransaction(async transaction =>
        register(transaction, await catalog.readForBinding(transaction)))
      legacy.remember(records)
      return changed
    },
    async write(id, target, plan) {
      try {
        const { next, records } = await inTransaction(async transaction => {
          const state = target ? await catalog.readForBinding(transaction) : undefined
          const records = state ? (await register(transaction, state)).records : []
          const selection = target?.kind === 'placement' ? await lockPlacementType(transaction, target.id, 'FOR SHARE') : undefined
          const type = selection ? await findType(transaction, selection.typeId) : undefined
          const { rows } = await transaction.query('SELECT body FROM tunnel_view.business_instances WHERE id = $1', [id])
          const current = rows[0]?.body as BusinessRecord | undefined
          const next = plan(current, state, type)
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
          return { next, records }
        })
        legacy.remember(records)
        return next
      } catch (error) {
        if (target && (error as { constraint?: string }).constraint === 'business_instances_target_unique') {
          const { rows } = await pool.query(`SELECT body FROM tunnel_view.business_instances
            WHERE target_kind = $1 AND target_id = $2`, [target.kind, target.id])
          return occupied(target, rows[0]?.body)
        }
        throw error
      }
    },
    delete(id, expectRevision) {
      return inTransaction(async transaction => {
        const { rows } = await transaction.query(
          'SELECT revision FROM tunnel_view.business_instances WHERE id = $1 FOR UPDATE', [id])
        if (!rows.length) return failure(404, '找不到业务实例。')
        requireRevision(expectRevision, Number(rows[0].revision))
        await transaction.query('DELETE FROM tunnel_view.business_instances WHERE id = $1', [id])
        if (/^\d+$/.test(id)) {
          await transaction.query(`INSERT INTO tunnel_view.business_retired_instances (id) VALUES ($1)
            ON CONFLICT (id) DO NOTHING`, [id])
        }
        return true
      })
    },
  }
}

export function openBusinessStore(catalog: Catalog, directory: string | undefined, connectionString?: string) {
  return connectionString ? postgresStore(catalog, connectionString) : localStore(catalog, directory)
}
