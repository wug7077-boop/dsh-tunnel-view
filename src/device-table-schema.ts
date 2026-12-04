// Shared by the runtime stores and the administrator's offline provisioning command.
type Table = { columns: string[]; constraints?: string[]; indexes?: Record<string, string> }
const text = (names: string) => names.split(' ').map((name) => name + ' TEXT NOT NULL')
const integers = (names: string) => names.split(' ').map((name) => name + ' INTEGER NOT NULL')
const revision = (columns: string[], constraints?: string[], indexes?: Record<string, string>): Table => ({
  columns: ['id TEXT PRIMARY KEY', 'revision INTEGER NOT NULL', ...columns],
  constraints,
  indexes,
})
const address = text('driver_kind source_id')
const projected = [...text('definition'), ...integers('generation retired revision')]
export const deviceTables: Record<string, Table> = {
  dg_sources: revision([...text('name base_url secret_ref'), ...integers('enabled')]),
  ds_sources: revision([...text('name scenario_json'), ...integers('enabled')]),
  dl_devices: revision([...text('name profile_key'), ...integers('enabled')]),
  dl_endpoints: revision(
    text('device_id driver_kind source_instance_id external_device_key point_map_json command_map_json'),
    [
      'FOREIGN KEY(device_id) REFERENCES @dl_devices(id)',
      'UNIQUE(id,device_id)',
      'UNIQUE(driver_kind,source_instance_id,external_device_key)',
    ],
  ),
  dl_bindings: revision(
    [
      ...text('business_id expected_type_key device_id active_endpoint_id role_overrides_json'),
      ...integers('expected_placement_id enabled'),
      "pairing_json TEXT NOT NULL DEFAULT 'null'",
    ],
    ['FOREIGN KEY(active_endpoint_id,device_id) REFERENCES @dl_endpoints(id,device_id)'],
    { dl_binding_business: 'business_id', dl_binding_device: 'device_id' },
  ),
  dl_role_maps: revision(
    [
      ...text('action_preset role_key module_key confirmed_model_sha'),
      ...integers('meta_model_id confirmed_module_revision'),
    ],
    ['UNIQUE(meta_model_id,action_preset,role_key)'],
  ),
  src_instances: {
    columns: [...address, ...text('name driver_config secret_ref'), ...integers('enabled revision removed')],
    constraints: ['PRIMARY KEY(driver_kind,source_id)'],
  },
  src_devices: {
    columns: [...address, ...text('external_device_key'), ...projected],
    constraints: ['PRIMARY KEY(driver_kind,source_id,external_device_key)'],
  },
  src_points: {
    columns: [...address, ...text('external_device_key point_key'), ...projected],
    constraints: ['PRIMARY KEY(driver_kind,source_id,external_device_key,point_key)'],
  },
  sim_devices: revision(
    [...text('source_id external_device_key name template'), ...integers('enabled')],
    ['UNIQUE(source_id,external_device_key)'],
  ),
  sim_points: revision(text('device_id point_key definition'), [
    'UNIQUE(device_id,point_key)',
    'FOREIGN KEY(device_id) REFERENCES @sim_devices(id) ON DELETE CASCADE',
  ]),
  sim_seed_imports: revision([...text('source_id'), "source_json TEXT NOT NULL DEFAULT 'null'"]),
}

type ColumnQuery = (sql: string, params?: string[]) => Promise<Record<string, unknown>[]>
export class DeviceIndexConflict extends Error {}

// Inspect by schema-wide relation name: PostgreSQL shares that namespace across all tables and indexes.
async function hasBindingIndex(
  query: ColumnQuery,
  schema: string,
  table: string,
  name: string,
  column: string,
) {
  const [index] = await query(
    `SELECT t.relname AS table_name, tn.nspname AS table_schema, i.indisunique, i.indisvalid, i.indisready,
            i.indpred IS NOT NULL AS partial, pg_get_expr(i.indpred, i.indrelid) AS predicate,
            pg_get_indexdef(i.indexrelid) AS definition,
            pg_get_indexdef(i.indexrelid, 1, false) AS key_column, i.indnatts, am.amname
       FROM pg_catalog.pg_class x
       JOIN pg_catalog.pg_namespace xn ON xn.oid=x.relnamespace
       LEFT JOIN pg_catalog.pg_index i ON i.indexrelid=x.oid
       LEFT JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
       LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid=t.relnamespace
       LEFT JOIN pg_catalog.pg_am am ON am.oid=x.relam
      WHERE xn.nspname=? AND x.relname=?`,
    [schema, name],
  )
  if (!index) return false
  const owner = index.table_name ? index.table_schema + '.' + index.table_name : schema + '.' + name
  function conflict(reason: string): never {
    throw new DeviceIndexConflict('索引 ' + name + ' 冲突（' + owner + '）：' + reason)
  }
  if (!index.definition) conflict('同名对象不是索引。')
  if (index.table_schema !== schema || index.table_name !== table)
    conflict('索引归属其他表，目标表为 ' + table + '。')
  if (!index.indisvalid || !index.indisready) conflict('索引尚未生效。')
  if (!index.indisunique) conflict('需要唯一索引。')
  if (!index.partial || index.predicate !== '(enabled = 1)') conflict('需要部分索引 WHERE enabled = 1。')
  if (
    index.indnatts !== 1 ||
    index.key_column !== column ||
    index.amname !== 'btree' ||
    !String(index.definition).includes(' USING btree (' + column + ') WHERE ')
  )
    conflict('需要在列 ' + column + ' 上建立唯一约束。')
  return true
}
export async function deviceSchemaPlan(query: ColumnQuery, names: string[], schema?: string) {
  const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"'
  const qualify = (sql: string) =>
    sql.replace(/@(\w+)/g, (_, name) => (schema ? quote(schema) + '.' : '') + quote(name))
  const missing: string[] = [],
    statements: string[] = []
  for (const table of names) {
    const spec = deviceTables[table]
    const columns = schema
      ? await query(
          'SELECT c.column_name AS name FROM information_schema.tables t JOIN information_schema.columns c USING (table_catalog,table_schema,table_name) WHERE t.table_schema=? AND t.table_name=?',
          [schema, table],
        )
      : await query('PRAGMA table_info(' + quote(table) + ')')
    const target = qualify('@' + table)
    if (!columns.length) {
      missing.push(table)
      statements.push(
        qualify(
          'CREATE TABLE IF NOT EXISTS @' +
            table +
            ' (' +
            [...spec.columns, ...(spec.constraints ?? [])].join(',') +
            ')',
        ),
      )
    } else {
      const known = new Set(columns.map((c) => c.name))
      for (const definition of spec.columns) {
        const name = definition.split(' ')[0]
        if (known.has(name)) continue
        missing.push(table + '.' + name)
        statements.push('ALTER TABLE ' + target + ' ADD COLUMN ' + (schema ? 'IF NOT EXISTS ' : '') + definition)
      }
    }
    if (spec.indexes) {
      const local = schema ? [] : await query('PRAGMA index_list(' + quote(table) + ')')
      for (const [name, column] of Object.entries(spec.indexes)) {
        const present = schema
          ? await hasBindingIndex(query, schema, table, name, column)
          : local.some(index => index.name === name)
        if (present) continue
        missing.push(name)
        statements.push('CREATE UNIQUE INDEX IF NOT EXISTS ' + quote(name) + ' ON ' + target + '(' + column + ') WHERE enabled=1')
      }
    }
  }
  return { missing, statements }
}
