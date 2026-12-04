import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import pg from 'pg'
// Source checkouts can provision before building. The packed plugin carries the same compiled schema.
const source = new URL('../../src/device-table-schema.ts', import.meta.url)
const { deviceSchemaPlan, deviceTables } = await import(
  existsSync(source) ? source.href : '../../dist/device-table-schema.js'
)

const usage =
  'node scripts/tools/provision-device-tables.mjs [--storage-config FILE | --connection-string URL] [--schema NAME] [--runtime-role ROLE]'
async function main() {
  const { values } = parseArgs({
    options: {
      'storage-config': { type: 'string' },
      'connection-string': { type: 'string' },
      schema: { type: 'string', default: 'tunnel_view' },
      'runtime-role': { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) return console.log(usage)
  const schema = values.schema,
    role = values['runtime-role']
  const quote = (name) => {
    if (!name || name.includes('\0') || Buffer.byteLength(name) > 63) throw new Error('identifier')
    return '"' + name.replaceAll('"', '""') + '"'
  }
  const ns = quote(schema),
    runtime = role === undefined ? undefined : quote(role)
  const configFile = values['storage-config'] ?? process.env.DSH_TUNNEL_STORAGE_CONFIG
  const connectionString =
    values['connection-string'] ??
    (configFile ? JSON.parse(await readFile(configFile, 'utf8')).databaseUrl : process.env.DATABASE_URL)
  if (!connectionString && (configFile || !process.env.PGDATABASE)) throw new Error('configuration')
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['device-provision:' + schema])
    await client.query('CREATE SCHEMA IF NOT EXISTS ' + ns)
    const names = Object.keys(deviceTables)
    const query = async (sql, params) => {
      let n = 0
      return (
        await client.query(
          sql.replace(/\?/g, () => '$' + ++n),
          params,
        )
      ).rows
    }
    const { statements } = await deviceSchemaPlan(query, names, schema)
    for (const statement of statements) await client.query(statement)
    // Some deployments retain their own legacy scene rows. Preserve their entire layout.
    await client.query(
      'CREATE TABLE IF NOT EXISTS ' +
        ns +
        ".dl_scenes (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, scene_json TEXT NOT NULL DEFAULT '{}')",
    )
    if (runtime) {
      await client.query('GRANT USAGE ON SCHEMA ' + ns + ' TO ' + runtime)
      const tables = [...names.filter((n) => n !== 'ds_sources' && n !== 'dg_sources'), 'dl_scenes']
      await client.query(
        'GRANT SELECT,INSERT,UPDATE,DELETE ON ' + tables.map((n) => ns + '.' + n).join(',') + ' TO ' + runtime,
      )
      await client.query('GRANT SELECT ON ' + ns + '.ds_sources,' + ns + '.dg_sources TO ' + runtime)
    }
    await client.query('COMMIT')
    console.log('设备表预配完成。')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await client.end()
  }
}
main().catch((error) => {
  const code = /^[A-Z\d]{5}$/.test(error.code ?? '') ? ' (' + error.code + ')' : ''
  console.error('设备表预配失败' + code + '。请核对连接配置、迁移角色权限和运行角色名称。\n' + usage)
  process.exitCode = 1
})
