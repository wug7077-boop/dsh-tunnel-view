import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const databaseUrl = process.env.TUNNEL_TEST_POSTGRES_URL
export async function postgresFixture(t) {
  const { Pool } = await import('pg')
  const admin = new Pool({ connectionString: databaseUrl })
  const name = 'dsh_store_test_' + randomUUID().replaceAll('-', '')
  await admin.query('CREATE DATABASE ' + name)
  const dir = await mkdtemp(join(tmpdir(), 'store-pg-'))
  const url = new URL(databaseUrl)
  url.pathname = '/' + name
  const database = new Pool({ connectionString: url.href })
  const config = { storageConfigFile: join(dir, 'storage.json') }
  const stores = []
  let runtimeRoleCreated = false
  const role = name + '_runtime'
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()))
    await database.end()
    await rm(dir, { force: true, recursive: true })
    try {
      await admin.query('DROP DATABASE ' + name)
      if (runtimeRoleCreated) await admin.query('DROP ROLE ' + role)
    } finally { await admin.end() }
  })
  const objectStore = { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'test', secretKey: 'test', bucket: 'test' }
  await writeFile(config.storageConfigFile, JSON.stringify({ databaseUrl: url.href, objectStore }))
  async function runtimeConfig() {
    const password = randomBytes(24).toString('hex')
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
    runtimeRoleCreated = true
    await database.query('GRANT USAGE ON SCHEMA tunnel_view TO ' + role)
    await database.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA tunnel_view TO ' + role)
    const { rows: [rights] } = await database.query(`SELECT
      has_schema_privilege($1, 'tunnel_view', 'USAGE') AS usage,
      has_schema_privilege($1, 'tunnel_view', 'CREATE') AS create`, [role])
    assert.deepEqual(rights, { usage: true, create: false })
    const runtimeUrl = new URL(url)
    runtimeUrl.username = role
    runtimeUrl.password = password
    const storageConfigFile = join(dir, 'runtime.json')
    await writeFile(storageConfigFile, JSON.stringify({ databaseUrl: runtimeUrl.href, objectStore }))
    return { storageConfigFile }
  }
  return { admin, database, name, stores, config, runtimeConfig }
}
