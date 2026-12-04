import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import pg from 'pg'
// Source checkouts can provision before building. The packed plugin carries the same compiled schema.
const source = new URL('../../src/device-table-schema.ts', import.meta.url)
const { deviceSchemaPlan, deviceTables, DeviceIndexConflict } = await import(
  existsSync(source) ? source.href : '../../dist/device-table-schema.js'
)

const usage =
  'node scripts/tools/provision-device-tables.mjs [--storage-config FILE] [--schema NAME] [--runtime-role ROLE]（也可使用 DATABASE_URL、PG_CONNECTION_STRING 或 PG* 环境变量）'
async function main() {
  if (process.argv.slice(2).some(arg => arg === '--connection-string' || arg.startsWith('--connection-string='))) {
    console.error('请改用 --storage-config <path> 或数据库环境变量传递连接配置。')
    process.exitCode = 1
    return
  }
  const { values } = parseArgs({
    options: {
      'storage-config': { type: 'string' },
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
  const connectionString = configFile
    ? JSON.parse(await readFile(configFile, 'utf8')).databaseUrl
    : process.env.DATABASE_URL || process.env.PG_CONNECTION_STRING
  if (configFile && !connectionString) throw new Error('configuration')
  if (!connectionString && !Object.keys(process.env).some(key => /^PG[A-Z]+$/.test(key))) throw new Error('configuration')
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['device-provision:' + schema])
    const namespace = await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])
    if (!namespace.rowCount) await client.query('CREATE SCHEMA ' + ns)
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
    if (statements.length && (await deviceSchemaPlan(query, names, schema)).missing.length)
      throw new Error('设备表预配未完成。')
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
  if (error instanceof DeviceIndexConflict) console.error(error.message)
  console.error('设备表预配失败' + code + '。请核对连接配置、迁移角色权限和运行角色名称。\n' + usage)
  process.exitCode = 1
})
