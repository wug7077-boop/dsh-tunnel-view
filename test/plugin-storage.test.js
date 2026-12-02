import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import pg from 'pg'
import { HttpDomainError } from '../dist/domain-error.js'
import { connectPluginStorage } from '../dist/plugin-storage.js'

/** 一份可用的存储配置：基座只用到 databaseUrl，对象库参数照格式填占位值。 */
const settings = databaseUrl => JSON.stringify({
  databaseUrl,
  objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'mock', secretKey: 'mock', bucket: 'mock' },
})

/** 隔离 DSH_HOME 与 DSH_TUNNEL_STORAGE_CONFIG，返回临时家目录。 */
async function isolateHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-plugin-storage-'))
  const previous = [process.env.DSH_HOME, process.env.DSH_TUNNEL_STORAGE_CONFIG]
  process.env.DSH_HOME = home
  delete process.env.DSH_TUNNEL_STORAGE_CONFIG
  t.after(async () => {
    for (const [name, value] of [['DSH_HOME', previous[0]], ['DSH_TUNNEL_STORAGE_CONFIG', previous[1]]]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  return home
}

/** 拦下连接池取连接的动作，记下连接串后直接失败：用来核对配置解析，不真的连库。 */
function captureConnections(t) {
  const seen = []
  t.mock.method(pg.Pool.prototype, 'connect', async function () {
    seen.push(this.options.connectionString)
    throw new Error('测试不连库')
  })
  return seen
}

/** 用与画质实例表同形的示例表走一遍。建 schema 与建表由各插件仓储负责，基座只提供事务。 */
async function exercise(storage, table) {
  const rows = () => storage.transaction(q => q(`SELECT id, name FROM ${table} ORDER BY id`), true)
  const insert = (id, name) => storage.transaction(q =>
    q(`INSERT INTO ${table} (id, name, enabled) VALUES (?, ?, ?) RETURNING *`, [id, name, true]))
  const rename = (id, name, expectRevision) => storage.transaction(q =>
    q(`UPDATE ${table} SET name = ?, revision = revision + 1 WHERE id = ? AND revision = ? RETURNING *`, [name, id, expectRevision]))

  await storage.transaction(q => q(`CREATE TABLE IF NOT EXISTS ${table}
    (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled BOOLEAN NOT NULL, revision INTEGER NOT NULL DEFAULT 1)`))
  // 布尔参数按驱动落库，读回都表示真。
  const [created] = await insert('default', '默认画质')
  assert.deepEqual([created.id, created.name, Boolean(created.enabled), Number(created.revision)], ['default', '默认画质', true, 1])
  await insert('night', '夜间画质')

  // 操作抛错即回滚，异常原样抛出，之后的连接照常可用。
  await assert.rejects(storage.transaction(async q => {
    await q(`INSERT INTO ${table} (id, name, enabled) VALUES (?, ?, ?)`, ['ghost', '不应留下', false])
    throw new HttpDomainError(409, '模拟后续步骤失败')
  }), error => error instanceof HttpDomainError && error.status === 409)
  assert.deepEqual((await rows()).map(({ id }) => id), ['default', 'night'])

  // 行级乐观锁：修订对上才更新并自增；修订过期或行不存在都不命中。
  const [saved] = await rename('default', '高清画质', 1)
  assert.deepEqual([saved.name, Number(saved.revision)], ['高清画质', 2])
  assert.deepEqual(await rename('default', '过期写入', 1), [])
  assert.deepEqual(await rename('missing', '不存在的行', 1), [])
  assert.deepEqual((await rows()).map(({ id, name }) => [id, name]), [['default', '高清画质'], ['night', '夜间画质']])
  const [[count]] = [await storage.transaction(q => q(`SELECT count(*) AS total FROM ${table}`), true)]
  assert.equal(Number(count.total), 2)
}

/** 两个事务拿同一修订并发改同一行，恰好一次命中，修订只前进一格。 */
async function race(storage, table) {
  const rename = () => storage.transaction(q =>
    q(`UPDATE ${table} SET revision = revision + 1 WHERE id = 'night' AND revision = 1 RETURNING revision`))
  const raced = await Promise.all([rename(), rename()])
  assert.deepEqual(raced.map(changed => changed.length).sort(), [0, 1])
  const [[row]] = [await storage.transaction(q => q(`SELECT revision FROM ${table} WHERE id = 'night'`), true)]
  assert.equal(Number(row.revision), 2)
}

test('存储配置依次取 storageConfigFile、DSH_TUNNEL_STORAGE_CONFIG、DSH_HOME 下第一个存在的；损坏的配置直接报错', async t => {
  const home = await isolateHome(t)
  const seen = captureConnections(t)
  const fallback = join(home, 'storage-config.json'), fromEnvironment = join(home, 'environment.json'),
    explicit = join(home, 'explicit.json')
  const open = async options => {
    const storage = await connectPluginStorage({ stateFile: ':memory:', ...options })
    try {
      // 远端分支惰性连接，跑一个事务才会去取连接。
      if (storage.remote) await assert.rejects(storage.transaction(() => {}), /测试不连库/)
      return storage.remote
    } finally { await storage.close() }
  }
  await assert.rejects(connectPluginStorage({ stateFile: 'relative.sqlite' }), /stateFile 需要绝对路径/)
  assert.equal(await open(), false)

  await writeFile(fallback, settings('postgresql://localhost/home'))
  assert.equal(await open(), true)
  process.env.DSH_TUNNEL_STORAGE_CONFIG = fromEnvironment
  await writeFile(fromEnvironment, settings('postgresql://localhost/environment'))
  await writeFile(explicit, settings('postgresql://localhost/explicit'))
  await open({ storageConfigFile: explicit })
  // 指定的文件不存在时继续往后找。
  await open({ storageConfigFile: join(home, 'missing.json') })
  await open()
  assert.deepEqual(seen, ['postgresql://localhost/home', 'postgresql://localhost/explicit',
    'postgresql://localhost/environment', 'postgresql://localhost/environment'])

  // 损坏或不完整的配置直接报错，不回落到后面的候选或本地库。
  await writeFile(explicit, '{')
  await assert.rejects(open({ storageConfigFile: explicit }), SyntaxError)
  await writeFile(fromEnvironment, '{')
  await assert.rejects(open(), SyntaxError)
  await rm(fromEnvironment)
  await writeFile(fallback, JSON.stringify({ databaseUrl: 'postgresql://localhost/broken' }))
  await assert.rejects(open(), error => error instanceof HttpDomainError && error.status === 503)
  await assert.rejects(open({ storageConfigFile: 'relative.json' }), /存储配置须使用绝对路径/)
  assert.equal(seen.length, 4)
})

test('内存 SQLite 经基座完成事务与行级乐观锁更新，各连接互不相通', async t => {
  await isolateHome(t)
  const table = 'image_adjustment_instances'
  const first = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(() => first.close())
  await exercise(first, table)
  await race(first, table)
  const second = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(() => second.close())
  await second.transaction(q => q(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY)`))
  assert.deepEqual(await second.transaction(q => q(`SELECT * FROM ${table}`)), [])
})

test('文件 SQLite 自动建目录并落盘：提交前其它连接读不到改动，同一文件的实例排队执行', { timeout: 5000 }, async t => {
  await isolateHome(t)
  const table = 'image_adjustment_instances'
  const directory = await mkdtemp(join(tmpdir(), 'dsh-plugin-storage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stateFile = join(directory, 'data', 'nested', 'image-adjustments.sqlite')
  const first = await connectPluginStorage({ stateFile })
  t.after(() => first.close())
  await exercise(first, table)
  await race(first, table)
  assert.ok((await stat(stateFile)).size > 0)
  // 写事务从第一条语句之前就持有写锁：期间别的连接申请写锁会被拒，不会等到事务中途读后升级才失败。
  const outsider = new DatabaseSync(stateFile)
  t.after(() => outsider.close())
  outsider.exec('PRAGMA busy_timeout = 50')
  let refused
  await first.transaction(async () => {
    try { outsider.exec('BEGIN IMMEDIATE'); outsider.exec('ROLLBACK'); refused = false } catch (error) { refused = /locked/.test(error.message) }
  })
  assert.equal(refused, true)

  const second = await connectPluginStorage({ stateFile })
  t.after(() => second.close())
  const name = async storage => (await storage.transaction(q => q(`SELECT name FROM ${table} WHERE id = 'default'`), true))[0].name
  let enter, release, queued
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const pending = first.transaction(async q => {
    await q(`UPDATE ${table} SET name = '未提交' WHERE id = 'default'`)
    let done = false
    queued = name(second).then(value => { done = true; return value })
    enter()
    await delay(20)
    // 同一文件的另一个实例要等这个事务结束；直接打开文件的连接读到的仍是提交前的值。
    assert.equal(done, false)
    const outside = new DatabaseSync(stateFile)
    try { assert.equal(outside.prepare(`SELECT name FROM ${table} WHERE id = 'default'`).get().name, '高清画质') } finally { outside.close() }
    await gate
  })
  await entered
  release()
  await pending
  assert.equal(await queued, '未提交')

  const reopened = await connectPluginStorage({ stateFile })
  t.after(() => reopened.close())
  assert.equal(await name(reopened), '未提交')
  const [[row]] = [await reopened.transaction(q => q(`SELECT revision FROM ${table} WHERE id = 'night'`), true)]
  assert.equal(Number(row.revision), 2)
})

test('PostgreSQL 分支按事务协议使用连接池：改写占位符、只读事务、失败回滚并释放连接', async t => {
  const home = await isolateHome(t)
  await writeFile(join(home, 'storage-config.json'), settings('postgresql://localhost/mock'))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const connections = []
  t.mock.method(pg.Pool.prototype, 'connect', async () => {
    const connection = { released: 0, statements: [] }
    connection.release = () => { connection.released++ }
    connection.query = async (sql, params = []) => {
      connection.statements.push({ sql, params })
      // 用内存 SQLite 充当数据库，只换方言。
      const local = sql.replace('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'BEGIN')
        .replaceAll('tunnel_view.', '').replace(/\$\d+/g, '?')
      return { rows: db.prepare(local).all(...params.map(value => typeof value === 'boolean' ? Number(value) : value)) }
    }
    connections.push(connection)
    return connection
  })
  const original = pg.Pool.prototype.end
  let ended = 0
  t.mock.method(pg.Pool.prototype, 'end', function (...args) { ended++; return original.apply(this, args) })
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  assert.equal(storage.remote, true)
  const table = 'tunnel_view.image_adjustment_instances'
  await exercise(storage, table)
  await storage.close()
  assert.equal(ended, 1)

  // 每个事务取一次连接，结束就释放；只读事务用只读的隔离级别开头。
  assert.ok(connections.length > 4)
  assert.deepEqual([...new Set(connections.map(({ released }) => released))], [1])
  const failed = connections.find(({ statements }) => statements.at(-1).sql === 'ROLLBACK')
  assert.deepEqual(failed.statements, [
    { sql: 'BEGIN', params: [] },
    { sql: 'INSERT INTO tunnel_view.image_adjustment_instances (id, name, enabled) VALUES ($1, $2, $3)', params: ['ghost', '不应留下', false] },
    { sql: 'ROLLBACK', params: [] },
  ])
  assert.deepEqual(connections[1].statements, [
    { sql: 'BEGIN', params: [] },
    { sql: 'INSERT INTO tunnel_view.image_adjustment_instances (id, name, enabled) VALUES ($1, $2, $3) RETURNING *', params: ['default', '默认画质', true] },
    { sql: 'COMMIT', params: [] },
  ])
  assert.ok(connections.some(({ statements }) => statements[0].sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'))
  assert.doesNotMatch(connections.flatMap(({ statements }) => statements.map(({ sql }) => sql)).join('\n'), /catalog|pg_advisory/i)
})

const databaseUrl = process.env.TUNNEL_TEST_POSTGRES_URL
test('PostgreSQL 独立表经基座完成事务，跨连接并发写同一修订时恰好一次命中', { skip: !databaseUrl }, async t => {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const name = 'dsh_plugin_storage_test_' + randomUUID().replaceAll('-', '')
  await admin.query('CREATE DATABASE ' + name)
  const url = new URL(databaseUrl)
  url.pathname = '/' + name
  const directory = await mkdtemp(join(tmpdir(), 'dsh-plugin-storage-pg-'))
  const storageConfigFile = join(directory, 'storage.json')
  await writeFile(storageConfigFile, settings(url.href))
  const storages = []
  t.after(async () => {
    await Promise.all(storages.map(storage => storage.close()))
    await rm(directory, { recursive: true, force: true })
    try { await admin.query('DROP DATABASE ' + name) } finally { await admin.end() }
  })
  const open = async () => {
    const storage = await connectPluginStorage({ storageConfigFile, stateFile: ':memory:' })
    storages.push(storage)
    return storage
  }
  const first = await open()
  assert.equal(first.remote, true)
  await first.transaction(q => q('CREATE SCHEMA IF NOT EXISTS tunnel_view'))
  const table = 'tunnel_view.image_adjustment_instances'
  await exercise(first, table)

  // 第二个宿主是另一组连接：读到同一份数据，只读事务里的写入被数据库拒绝。
  const second = await open()
  const names = await second.transaction(q => q(`SELECT name FROM ${table} ORDER BY id`), true)
  assert.deepEqual(names.map(({ name }) => name), ['高清画质', '夜间画质'])
  await assert.rejects(second.transaction(q => q(`INSERT INTO ${table} (id, name, enabled) VALUES ('blocked', '只读事务', TRUE)`), true),
    error => error.code === '25006')
  await race(first, table)
  // 两个宿主各写一次：跨连接同样恰好一次命中。
  const raced = await Promise.all([first, second].map(storage => storage.transaction(q =>
    q(`UPDATE ${table} SET name = '并发改名', revision = revision + 1 WHERE id = 'night' AND revision = 2 RETURNING revision`))))
  assert.equal(raced.filter(changed => changed.length === 1).length, 1)
  assert.equal(Number((await second.transaction(q => q(`SELECT revision FROM ${table} WHERE id = 'night'`), true))[0].revision), 3)
})
