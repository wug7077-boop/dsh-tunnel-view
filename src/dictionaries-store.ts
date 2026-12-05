import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import pg, { type PoolClient } from 'pg'
import { HttpDomainError } from './domain-error.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'
import {
  fixedPhysicalDictionaryKeys, physicalDictionaryCodes, physicalDictionaryDefaults,
  type DictionaryCategory, type DictionaryItem, type DictionaryReadOptions, type PhysicalDictionaryCode, type PlacementObjectType,
} from './dictionaries-contract.js'

interface StoredCategory {
  id: number
  code: string
  name: string
  remark: string
  isBuiltin: boolean
  revision: number
}

interface StoredItem {
  id: number
  categoryId: number
  key: string
  label: string
  sortOrder: number
  enabled: boolean
  isBuiltin: boolean
  revision: number
}

interface DictionaryState {
  schemaVersion: 1
  nextCategoryId: number
  nextItemId: number
  categories: StoredCategory[]
  items: StoredItem[]
}

export interface CategoryCreateInput { code: string; name: string; remark: string }
export interface CategoryUpdateInput { name: string; remark: string; expectRevision: number }
export interface ItemCreateInput { key: string; label: string; sortOrder: number; enabled: boolean }
export interface ItemUpdateInput { label: string; sortOrder: number; enabled: boolean; expectRevision: number }

export interface DictionaryStore {
  init(): Promise<void>
  close(): Promise<void>
  categories(): Promise<DictionaryCategory[]>
  createCategory(input: CategoryCreateInput): Promise<DictionaryCategory>
  updateCategory(id: number, input: CategoryUpdateInput): Promise<DictionaryCategory>
  deleteCategory(id: number, expectRevision: number): Promise<void>
  items(code: string, enabledOnly: boolean, read?: DictionaryReadOptions): Promise<DictionaryItem[]>
  createItem(code: string, input: ItemCreateInput): Promise<DictionaryItem>
  updateItem(code: string, id: number, input: ItemUpdateInput): Promise<DictionaryItem>
  deleteItem(code: string, id: number, expectRevision: number): Promise<void>
  placementObjectTypes(enabledOnly: boolean): Promise<PlacementObjectType[]>
}

const physicalCategoryDetails: Record<PhysicalDictionaryCode, { name: string; remark: string }> = {
  point_value_type: {
    name: '点位数据类型', remark: '物理点位的数据类型中文名称（协议键固定，供数据源管理与设备模拟台展示）。',
  },
  point_access_mode: {
    name: '点位访问权限', remark: '物理点位的读写访问权限中文名称。',
  },
  point_quality: {
    name: '点位数据质量', remark: '物理点位采集质量状态的中文名称。',
  },
  device_point_name: {
    name: '标准设备点位名称', remark: '常用物理点位键的中文名称词表，支持新增并在设备模拟台快捷选用。',
  },
  device_enum_label: {
    name: '常用点位枚举值', remark: '常用点位枚举值的业务中文标签，支持扩展与改名。',
  },
}

/** 内置种子：类别与条目只在缺失时补入，不覆盖用户改过的名称、备注和排序。 */
const seeds: readonly { code: string; name: string; remark: string; items: readonly (readonly [string, string])[] }[] = [
  {
    code: 'assembly_type', name: '顶层类型', remark: '装配与业务对象的顶层分类。',
    items: [['device', '设备'], ['structure', '构件']],
  },
  {
    code: 'device_type', name: '设备类型', remark: '隧道机电设备的主类型。',
    items: [['jet_fan', '射流风机'], ['lighting', '灯具'], ['controller', '控制器'],
      ['co_sensor', 'CO传感器'], ['lane_indicator', '车道指示器'], ['traffic_light', '交通信号灯']],
  },
  {
    code: 'structure_type', name: '设施与构件类型', remark: '隧道设施与构件的主类型。',
    items: [['exit_sign', '疏散指示牌'], ['speed_sign', '限速标志'], ['guardrail', '护栏'],
      ['fire_hydrant', '消防栓'], ['emergency_phone', '紧急电话'], ['vms_board', '可变情报板'], ['inspection_door', '检修门']],
  },
  ...physicalDictionaryCodes.map(code => ({
    code, ...physicalCategoryDetails[code], items: Object.entries(physicalDictionaryDefaults[code]),
  })),
]

/** 参与业务对象类型候选的类别；顶层类型只用于分类，不直接定型。 */
const placementCategories = ['device_type', 'structure_type']

const empty = (): DictionaryState => ({ schemaVersion: 1, nextCategoryId: 1, nextItemId: 1, categories: [], items: [] })

function isState(value: unknown): value is DictionaryState {
  const row = value as DictionaryState
  return row !== null && typeof row === 'object' && row.schemaVersion === 1 &&
    Number.isSafeInteger(row.nextCategoryId) && Number.isSafeInteger(row.nextItemId) &&
    Array.isArray(row.categories) && Array.isArray(row.items)
}

const fail = (status: number, message: string): never => {
  throw new HttpDomainError(status, message)
}

const sortedItems = (state: DictionaryState, categoryId: number) => state.items
  .filter(row => row.categoryId === categoryId)
  .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)

function categoryWire(state: DictionaryState, row: StoredCategory): DictionaryCategory {
  const items = state.items.filter(item => item.categoryId === row.id)
  return { ...row, itemCount: items.length, enabledItemCount: items.filter(item => item.enabled).length }
}

function seedState(state: DictionaryState) {
  for (const category of seeds) {
    let row = state.categories.find(item => item.code === category.code)
    if (!row) {
      row = { id: state.nextCategoryId++, code: category.code, name: category.name, remark: category.remark,
        isBuiltin: true, revision: 1 }
      state.categories.push(row)
    }
    for (const [index, [key, label]] of category.items.entries()) {
      if (state.items.some(item => item.categoryId === row.id && item.key === key)) continue
      state.items.push({ id: state.nextItemId++, categoryId: row.id, key, label, sortOrder: (index + 1) * 10,
        enabled: true, isBuiltin: true, revision: 1 })
    }
  }
}

function requireRevision(expected: number, actual: number, name: string) {
  if (expected !== actual) fail(409, name + '已更新，请刷新后重试。')
}

function categoryOf(state: DictionaryState, id: number) {
  return state.categories.find(row => row.id === id) ?? fail(404, '找不到数据字典类别。')
}

function itemOf(state: DictionaryState, categoryId: number, id: number) {
  return state.items.find(row => row.id === id && row.categoryId === categoryId) ?? fail(404, '找不到数据字典条目。')
}

function localStore(stateFile: string): DictionaryStore {
  let memory: DictionaryState | undefined
  async function readState(): Promise<DictionaryState> {
    if (stateFile === ':memory:') return memory ? structuredClone(memory) : empty()
    try {
      const saved: unknown = JSON.parse(await readFile(stateFile, 'utf8'))
      if (!isState(saved)) throw new HttpDomainError(503, '数据字典文件格式无法识别。')
      return saved
    } catch (error) {
      if (error instanceof HttpDomainError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      if (error instanceof SyntaxError) throw new HttpDomainError(503, '数据字典文件格式无法识别。')
      throw error
    }
  }
  function write<T>(change: (state: DictionaryState) => T): Promise<T> {
    return serializeFileWrite(stateFile, async () => {
      const state = await readState()
      const result = change(state)
      if (stateFile === ':memory:') memory = state
      else await replaceSceneJson(stateFile, state)
      return result
    })
  }
  return {
    async init() {
      if (stateFile === ':memory:') {
        if (!memory) memory = empty()
        seedState(memory)
        return
      }
      await write(state => seedState(state))
    },
    async close() {},
    async categories() {
      const state = await readState()
      return state.categories.map(row => categoryWire(state, row))
    },
    createCategory(input) {
      return write(state => {
        if (state.categories.some(row => row.code === input.code)) return fail(409, '字典类别编码「' + input.code + '」已存在。')
        const row: StoredCategory = { id: state.nextCategoryId++, code: input.code, name: input.name, remark: input.remark,
          isBuiltin: false, revision: 1 }
        state.categories.push(row)
        return categoryWire(state, row)
      })
    },
    updateCategory(id, { name, remark, expectRevision }) {
      return write(state => {
        const row = categoryOf(state, id)
        requireRevision(expectRevision, row.revision, '数据字典类别')
        Object.assign(row, { name, remark, revision: row.revision + 1 })
        return categoryWire(state, row)
      })
    },
    deleteCategory(id, expectRevision) {
      return write(state => {
        const row = categoryOf(state, id)
        if (row.isBuiltin) fail(400, '内置字典类别不可删除。')
        requireRevision(expectRevision, row.revision, '数据字典类别')
        state.categories = state.categories.filter(item => item !== row)
        state.items = state.items.filter(item => item.categoryId !== id)
      })
    },
    async items(code, enabledOnly) {
      const state = await readState()
      const category = state.categories.find(row => row.code === code) ?? fail(404, '找不到数据字典类别「' + code + '」。')
      return sortedItems(state, category.id).filter(item => !enabledOnly || item.enabled)
    },
    createItem(code, input) {
      return write(state => {
        const category = state.categories.find(row => row.code === code) ?? fail(404, '找不到数据字典类别「' + code + '」。')
        if (state.items.some(item => item.categoryId === category.id && item.key === input.key)) {
          return fail(409, '字典条目键「' + input.key + '」已存在。')
        }
        const row: StoredItem = { id: state.nextItemId++, categoryId: category.id, key: input.key, label: input.label,
          sortOrder: input.sortOrder, enabled: input.enabled, isBuiltin: false, revision: 1 }
        state.items.push(row)
        return { ...row }
      })
    },
    updateItem(code, id, { label, sortOrder, enabled, expectRevision }) {
      return write(state => {
        const category = state.categories.find(row => row.code === code) ?? fail(404, '找不到数据字典类别「' + code + '」。')
        const row = itemOf(state, category.id, id)
        requireRevision(expectRevision, row.revision, '数据字典条目')
        if (!enabled && fixedPhysicalDictionaryKeys(code).includes(row.key)) fail(400, '固定协议条目不可停用。')
        Object.assign(row, { label, sortOrder, enabled, revision: row.revision + 1 })
        return { ...row }
      })
    },
    deleteItem(code, id, expectRevision) {
      return write(state => {
        const category = state.categories.find(row => row.code === code) ?? fail(404, '找不到数据字典类别「' + code + '」。')
        const row = itemOf(state, category.id, id)
        if (fixedPhysicalDictionaryKeys(code).includes(row.key)) fail(400, '固定协议条目不可删除。')
        if (row.isBuiltin) fail(400, '内置字典条目不可删除，可停用。')
        requireRevision(expectRevision, row.revision, '数据字典条目')
        state.items = state.items.filter(item => item !== row)
      })
    },
    async placementObjectTypes(enabledOnly) {
      const state = await readState()
      const rows: PlacementObjectType[] = []
      for (const category of state.categories) {
        if (!placementCategories.includes(category.code)) continue
        for (const item of sortedItems(state, category.id)) {
          if (enabledOnly && !item.enabled) continue
          rows.push({ categoryCode: category.code, categoryName: category.name, key: item.key,
            label: item.label, enabled: item.enabled })
        }
      }
      return rows
    },
  }
}

function postgresStore(connectionString: string): DictionaryStore {
  const pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 3000 })
  pool.on('error', () => {})
  async function inTransaction<T>(
    operation: (transaction: PoolClient) => Promise<T>, read?: DictionaryReadOptions,
  ) {
    const { timeoutMs, signal } = read ?? {}
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))
      throw new RangeError('字典查询时限无效。')
    signal?.throwIfAborted()
    const transaction = await pool.connect()
    let released = false
    const cancel = () => {
      released = true
      transaction.release(true)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      signal?.throwIfAborted()
      await transaction.query(read ? 'BEGIN READ ONLY' : 'BEGIN')
      // The timeout applies inside this transaction, including when the URL disables it.
      if (timeoutMs !== undefined) await transaction.query(`SET LOCAL statement_timeout = ${timeoutMs}`)
      signal?.throwIfAborted()
      const value = await operation(transaction)
      signal?.throwIfAborted()
      await transaction.query('COMMIT')
      return value
    } catch (error) {
      if (!released) await transaction.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (!released) transaction.release()
    }
  }
  const itemWire = (row: Record<string, unknown>): DictionaryItem => ({
    id: Number(row.id), categoryId: Number(row.dictionary_id), key: row.key as string, label: row.label as string,
    sortOrder: Number(row.sort_order), enabled: row.enabled as boolean, isBuiltin: row.is_builtin as boolean,
    revision: Number(row.revision),
  })
  async function categories(): Promise<DictionaryCategory[]> {
    const { rows } = await pool.query(`SELECT d.id, d.code, d.name, d.remark, d.is_builtin, d.revision,
      count(i.id)::int AS item_count, count(i.id) FILTER (WHERE i.enabled)::int AS enabled_item_count
      FROM tunnel_view.dictionaries d LEFT JOIN tunnel_view.dictionary_items i ON i.dictionary_id = d.id
      GROUP BY d.id ORDER BY d.id`)
    return rows.map(row => ({
      id: Number(row.id), code: row.code, name: row.name, remark: row.remark, isBuiltin: row.is_builtin,
      revision: Number(row.revision), itemCount: row.item_count, enabledItemCount: row.enabled_item_count,
    }))
  }
  async function categoryByCode(code: string, transaction: PoolClient | typeof pool = pool) {
    const { rows } = await transaction.query('SELECT id FROM tunnel_view.dictionaries WHERE code = $1', [code])
    return rows[0] ? Number(rows[0].id) : fail(404, '找不到数据字典类别「' + code + '」。')
  }
  return {
    async init() {
      const { rows } = await pool.query(`SELECT
        to_regclass('tunnel_view.dictionaries') IS NOT NULL
        AND to_regclass('tunnel_view.dictionary_items') IS NOT NULL AS ready`)
      if (!rows[0]?.ready) {
        await pool.query(`CREATE TABLE IF NOT EXISTS tunnel_view.dictionaries (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          code text NOT NULL UNIQUE,
          name text NOT NULL,
          remark text NOT NULL DEFAULT '',
          is_builtin boolean NOT NULL DEFAULT false,
          revision bigint NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS tunnel_view.dictionary_items (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          dictionary_id bigint NOT NULL REFERENCES tunnel_view.dictionaries(id) ON DELETE CASCADE,
          key text NOT NULL,
          label text NOT NULL,
          sort_order integer NOT NULL DEFAULT 0,
          enabled boolean NOT NULL DEFAULT true,
          is_builtin boolean NOT NULL DEFAULT false,
          revision bigint NOT NULL DEFAULT 1,
          CONSTRAINT dictionary_items_key_unique UNIQUE (dictionary_id, key)
        )`)
      }
      await inTransaction(async transaction => {
        for (const category of seeds) {
          await transaction.query(`INSERT INTO tunnel_view.dictionaries (code, name, remark, is_builtin)
            VALUES ($1, $2, $3, true) ON CONFLICT (code) DO NOTHING`, [category.code, category.name, category.remark])
          const { rows } = await transaction.query('SELECT id FROM tunnel_view.dictionaries WHERE code = $1', [category.code])
          const id = rows[0]?.id
          if (!id) continue
          for (const [index, [key, label]] of category.items.entries()) {
            await transaction.query(`INSERT INTO tunnel_view.dictionary_items (dictionary_id, key, label, sort_order, enabled, is_builtin)
              VALUES ($1, $2, $3, $4, true, true) ON CONFLICT (dictionary_id, key) DO NOTHING`, [id, key, label, (index + 1) * 10])
          }
        }
      })
    },
    close: () => pool.end(),
    categories,
    async createCategory(input) {
      const { rows } = await pool.query(`INSERT INTO tunnel_view.dictionaries (code, name, remark)
        VALUES ($1, $2, $3) ON CONFLICT (code) DO NOTHING RETURNING id`, [input.code, input.name, input.remark])
      if (!rows.length) fail(409, '字典类别编码「' + input.code + '」已存在。')
      return (await categories()).find(row => row.id === Number(rows[0].id))!
    },
    async updateCategory(id, { name, remark, expectRevision }) {
      const { rows } = await pool.query(`UPDATE tunnel_view.dictionaries SET name = $2, remark = $3, revision = revision + 1
        WHERE id = $1 AND revision = $4 RETURNING id`, [id, name, remark, expectRevision])
      if (!rows.length) {
        const existing = await pool.query('SELECT revision FROM tunnel_view.dictionaries WHERE id = $1', [id])
        if (!existing.rows.length) fail(404, '找不到数据字典类别。')
        fail(409, '数据字典类别已更新，请刷新后重试。')
      }
      return (await categories()).find(row => row.id === id)!
    },
    deleteCategory(id, expectRevision) {
      return inTransaction(async transaction => {
        const { rows } = await transaction.query('SELECT is_builtin, revision FROM tunnel_view.dictionaries WHERE id = $1 FOR UPDATE', [id])
        const row = rows[0]
        if (!row) fail(404, '找不到数据字典类别。')
        if (row.is_builtin) fail(400, '内置字典类别不可删除。')
        if (Number(row.revision) !== expectRevision) fail(409, '数据字典类别已更新，请刷新后重试。')
        await transaction.query('DELETE FROM tunnel_view.dictionary_items WHERE dictionary_id = $1', [id])
        await transaction.query('DELETE FROM tunnel_view.dictionaries WHERE id = $1', [id])
      })
    },
    async items(code, enabledOnly, read) {
      const queryItems = async (client: PoolClient | typeof pool) => {
        const id = await categoryByCode(code, client)
        read?.signal?.throwIfAborted()
        const { rows } = await client.query(`SELECT * FROM tunnel_view.dictionary_items
          WHERE dictionary_id = $1 ${enabledOnly ? 'AND enabled' : ''} ORDER BY sort_order, id`, [id])
        return rows.map(itemWire)
      }
      return read ? inTransaction(queryItems, read) : queryItems(pool)
    },
    async createItem(code, input) {
      const id = await categoryByCode(code)
      const { rows } = await pool.query(`INSERT INTO tunnel_view.dictionary_items (dictionary_id, key, label, sort_order, enabled)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (dictionary_id, key) DO NOTHING RETURNING *`,
      [id, input.key, input.label, input.sortOrder, input.enabled])
      if (!rows.length) fail(409, '字典条目键「' + input.key + '」已存在。')
      return itemWire(rows[0])
    },
    async updateItem(code, id, { label, sortOrder, enabled, expectRevision }) {
      const categoryId = await categoryByCode(code)
      const fixedKeys = fixedPhysicalDictionaryKeys(code)
      const { rows } = await pool.query(`UPDATE tunnel_view.dictionary_items
        SET label = $3, sort_order = $4, enabled = $5, revision = revision + 1
        WHERE id = $1 AND dictionary_id = $2 AND revision = $6 AND ($5 OR NOT (key = ANY($7::text[]))) RETURNING *`,
      [id, categoryId, label, sortOrder, enabled, expectRevision, fixedKeys])
      if (rows.length) return itemWire(rows[0])
      const existing = await pool.query('SELECT key, revision FROM tunnel_view.dictionary_items WHERE id = $1 AND dictionary_id = $2',
        [id, categoryId])
      if (!existing.rows.length) fail(404, '找不到数据字典条目。')
      requireRevision(expectRevision, Number(existing.rows[0].revision), '数据字典条目')
      if (!enabled && fixedKeys.includes(existing.rows[0].key)) fail(400, '固定协议条目不可停用。')
      return fail(409, '数据字典条目已更新，请刷新后重试。')
    },
    deleteItem(code, id, expectRevision) {
      return inTransaction(async transaction => {
        const categoryId = await categoryByCode(code, transaction)
        const { rows } = await transaction.query(`SELECT key, is_builtin, revision FROM tunnel_view.dictionary_items
          WHERE id = $1 AND dictionary_id = $2 FOR UPDATE`, [id, categoryId])
        const row = rows[0]
        if (!row) fail(404, '找不到数据字典条目。')
        if (fixedPhysicalDictionaryKeys(code).includes(row.key)) fail(400, '固定协议条目不可删除。')
        if (row.is_builtin) fail(400, '内置字典条目不可删除，可停用。')
        if (Number(row.revision) !== expectRevision) fail(409, '数据字典条目已更新，请刷新后重试。')
        await transaction.query('DELETE FROM tunnel_view.dictionary_items WHERE id = $1 AND dictionary_id = $2', [id, categoryId])
      })
    },
    async placementObjectTypes(enabledOnly) {
      const { rows } = await pool.query(`SELECT d.code AS category_code, d.name AS category_name, i.key, i.label, i.enabled
        FROM tunnel_view.dictionaries d JOIN tunnel_view.dictionary_items i ON i.dictionary_id = d.id
        WHERE d.code = ANY($1::text[]) ${enabledOnly ? 'AND i.enabled' : ''}
        ORDER BY d.id, i.sort_order, i.id`, [placementCategories])
      return rows.map(row => ({ categoryCode: row.category_code, categoryName: row.category_name,
        key: row.key, label: row.label, enabled: row.enabled }))
    },
  }
}

export function openDictionaryStore(stateFile: string, connectionString?: string): DictionaryStore {
  if (connectionString) return postgresStore(connectionString)
  if (stateFile !== ':memory:' && !isAbsolute(stateFile)) {
    throw new Error('dictionaries.stateFile 需要绝对路径，或使用 :memory:。')
  }
  return localStore(stateFile)
}
