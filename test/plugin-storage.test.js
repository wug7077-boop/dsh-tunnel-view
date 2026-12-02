import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import pg from 'pg'
import { HttpDomainError } from '../dist/domain-error.js'
import { connectPluginStorage, openPluginStorage, sharePluginTransaction, joinPluginTransaction } from '../dist/plugin-storage.js'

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
  let enter, release
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const pending = first.transaction(async q => {
    await q(`UPDATE ${table} SET name = '未提交' WHERE id = 'default'`)
    enter()
    // 直接打开文件的连接读到的仍是提交前的值。
    const outside = new DatabaseSync(stateFile)
    try { assert.equal(outside.prepare(`SELECT name FROM ${table} WHERE id = 'default'`).get().name, '高清画质') } finally { outside.close() }
    await gate
  })
  await entered
  // 从独立调用方排队；同一事务链内再取同一文件会被拒绝。
  let done = false
  const queued = name(second).then(value => { done = true; return value })
  await delay(20)
  assert.equal(done, false)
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
    const connection = Object.assign(new EventEmitter(), { released: 0, statements: [] })
    connection.release = () => { connection.released++ }
    connection.query = async (sql, params = []) => {
      connection.statements.push({ sql, params })
      // 用内存 SQLite 充当数据库，只换方言。
      const local = sql.replace('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'BEGIN')
        .replaceAll('tunnel_view.', '').replace(/\$\d+/g, '?')
      return { command: sql.split(' ')[0], rows: db.prepare(local).all(...params.map(value => typeof value === 'boolean' ? Number(value) : value)) }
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

  await t.test('捕获语句错误后，COMMIT 实际回滚时拒绝回调的成功值', async () => {
    await first.transaction(q => q('CREATE TABLE rollback_probe (id INTEGER PRIMARY KEY)'))
    await assert.rejects(first.transaction(async q => {
      await q('INSERT INTO rollback_probe VALUES (1)')
      await assert.rejects(q('INSERT INTO rollback_probe VALUES (1)'), { code: '23505' })
      return 'saved'
    }), /事务未提交：ROLLBACK/)
    assert.deepEqual(await first.transaction(q => q('SELECT id FROM rollback_probe')), [])
  })

  await t.test('嵌套 SQLite 共享事务内仍可加入外层 PostgreSQL 事务', () => checkNestedRollback(first))
  await t.test('回调结束后池内空闲和再次借出的连接都拒绝旧 query', async () => {
    let retained
    const pid = await first.transaction(async q => {
      retained = q
      return (await q('SELECT pg_backend_pid() AS pid'))[0].pid
    })
    const lateWrite = () => retained('INSERT INTO rollback_probe VALUES (9)')
    await assert.rejects(lateWrite(), /事务已结束/)
    await first.transaction(async q => {
      assert.equal((await q('SELECT pg_backend_pid() AS pid'))[0].pid, pid)
      await assert.rejects(lateWrite(), /事务已结束/)
      assert.deepEqual(await q('SELECT * FROM rollback_probe'), [])
    })
  })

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

test('SQLite 自动回滚后仍抛出原约束错误', async t => {
  await isolateHome(t)
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(() => storage.close())
  await storage.transaction(q => q('CREATE TABLE items (id INTEGER PRIMARY KEY)'))
  await assert.rejects(storage.transaction(async q => {
    await q('INSERT INTO items VALUES (1)')
    await q('INSERT OR ROLLBACK INTO items VALUES (1)')
  }), /UNIQUE constraint failed: items.id/)
  assert.deepEqual(await storage.transaction(q => q('SELECT * FROM items')), [])
})

test('SQLite 经文件符号链接打开的连接与原文件串行写入', async t => {
  const home = await isolateHome(t)
  const file = join(home, 'state.sqlite')
  const alias = join(home, 'alias.sqlite')
  const first = await connectPluginStorage({ stateFile: file })
  t.after(() => first.close())
  await symlink(file, alias)
  const second = await connectPluginStorage({ stateFile: alias })
  t.after(() => second.close())

  await first.transaction(q => q('CREATE TABLE items (id INTEGER PRIMARY KEY)'))
  const order = []
  await Promise.all([first, second].map((storage, id) => storage.transaction(async q => {
    order.push(`start ${id}`)
    await q('INSERT INTO items VALUES (?)', [id])
    await delay(10)
    order.push(`end ${id}`)
  })))
  assert.deepEqual(order, ['start 0', 'end 0', 'start 1', 'end 1'])
})

async function mockPostgresStorage(t, connection) {
  const home = await isolateHome(t)
  await writeFile(join(home, 'storage-config.json'), settings('postgresql://localhost/mock'))
  t.mock.method(pg.Pool.prototype, 'connect', async () => Object.assign(new EventEmitter(), connection))
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(() => storage.close())
  return storage
}

test('PostgreSQL 仅改写注释、字符串与标识符之外的占位符', async t => {
  const query = t.mock.fn(async sql => ({ command: sql.split(' ')[0], rows: [] }))
  const storage = await mockPostgresStorage(t, { query, release() {} })
  const expressions = String.raw`E'escaped\'?', 'literal?', 'a''?b', "ident?", "a""?b", $$?$$, $tag$'?'$$?$tag$, $场景🚇$?$场景🚇$`
  const comment = '/* optional? /* nested? */ still? */'
  const sql = `SELECT ?, ${expressions}, ${comment} ? -- ?\n, ? AS col$tag$`
  await storage.transaction(q => q(sql, [1, 2, 3]))
  assert.deepEqual(query.mock.calls[1].arguments, [
    `SELECT $1, ${expressions}, ${comment} $2 -- ?\n, $3 AS col$tag$`, [1, 2, 3],
  ])
})

test('PostgreSQL 回滚失败时丢弃连接并抛出最初的事务错误', async t => {
  const release = t.mock.fn()
  const storage = await mockPostgresStorage(t, {
    release,
    async query(sql) {
      if (sql === 'ROLLBACK') throw new Error('回滚失败')
      return { rows: [] }
    },
  })
  const original = new Error('事务失败')
  await assert.rejects(storage.transaction(async () => { throw original }), error => error === original)
  assert.equal(release.mock.callCount(), 1)
  assert.ok(release.mock.calls[0].arguments[0])
})

test('已借出的 PostgreSQL 客户端发生异步错误时吸收事件、丢弃连接并注销监听', async t => {
  const home = await isolateHome(t)
  await writeFile(join(home, 'storage-config.json'), settings('postgresql://localhost/mock'))
  const connection = Object.assign(new EventEmitter(), { query: async sql => ({ command: sql.split(' ')[0], rows: [] }), release: t.mock.fn() })
  t.mock.method(pg.Pool.prototype, 'connect', async () => connection)
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(storage.close)
  await storage.transaction(async () => { connection.emit('error', new Error('backend terminated')) })
  assert.deepEqual(connection.release.mock.calls[0].arguments, [true])
  assert.equal(connection.listenerCount('error'), 0)
})

test('SQLite 自动回滚或回调结束后的 query 均不能写入，包括下一事务期间', async t => {
  await isolateHome(t)
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(storage.close)
  let finishedQuery
  await storage.transaction(async q => {
    finishedQuery = q
    await q('CREATE TABLE items (id INTEGER PRIMARY KEY)')
  })
  await assert.rejects(storage.transaction(async q => {
    await assert.rejects(finishedQuery('INSERT INTO items VALUES (3)'), /事务已结束/)
    await q('INSERT INTO items VALUES (1)')
    await assert.rejects(q('INSERT OR ROLLBACK INTO items VALUES (1)'), /UNIQUE constraint/)
    await assert.rejects(q('INSERT INTO items VALUES (2)'), /事务已结束/)
    throw new Error('取消保存')
  }), /取消保存/)
  assert.deepEqual(await storage.transaction(q => q('SELECT * FROM items')), [])
})

test('SQLite 同一队列重入立即失败，外部调用仍可读取和关闭', { timeout: 2000 }, async t => {
  await isolateHome(t)
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  try {
    await assert.rejects(storage.transaction(() => storage.transaction(q => q('SELECT 1'))), /重复进入/)
    assert.equal((await storage.transaction(q => q('SELECT 1 AS n')))[0].n, 1)
  } finally {
    await storage.close()
  }
})

test('SQLite 只读事务拒绝写入，结束后恢复可写', async t => {
  await isolateHome(t)
  const storage = await connectPluginStorage({ stateFile: ':memory:' })
  t.after(storage.close)
  await storage.transaction(q => q('CREATE TABLE items (id INTEGER PRIMARY KEY)'))
  await assert.rejects(storage.transaction(q => q('INSERT INTO items VALUES (1)'), true), /readonly/i)
  await storage.transaction(q => q('INSERT INTO items VALUES (1)'))
  assert.equal((await storage.transaction(q => q('SELECT id FROM items'), true))[0].id, 1)
})

const openMemory = () => openPluginStorage({ stateFile: ':memory:' })

async function checkNestedRollback(outer) {
  const inner = await openMemory()
  try {
    await outer.transaction(q => q('CREATE TABLE nested_probe (id INTEGER)'))
    await assert.rejects(outer.transaction(q => sharePluginTransaction(outer, q, async () => {
      await inner.transaction(innerQuery => sharePluginTransaction(inner, innerQuery, () =>
        joinPluginTransaction(outer, joined => joined('INSERT INTO nested_probe VALUES (42)'))))
      throw new Error('取消外层事务')
    })), /取消外层事务/)
    assert.deepEqual(await outer.transaction(q => q('SELECT * FROM nested_probe')), [])
  } finally { await inner.close() }
}

test('嵌套不同 SQLite 共享事务内仍可加入外层事务', async t => {
  const outer = await openMemory()
  t.after(outer.close)
  await checkNestedRollback(outer)
})

test('相反顺序嵌套 SQLite 事务时拒绝死锁，随后两个队列均可读取和关闭', { timeout: 3000 }, async () => {
  const a = await openMemory()
  const b = await openMemory()
  const readyA = Promise.withResolvers()
  const readyB = Promise.withResolvers()
  const acquire = (outer, inner, ready, peer) => outer.transaction(q => sharePluginTransaction(outer, q, async () => {
    ready.resolve()
    await peer.promise
    return joinPluginTransaction(inner, query => query('SELECT 1 AS n'))
  }))
  try {
    const results = await Promise.allSettled([acquire(a, b, readyA, readyB), acquire(b, a, readyB, readyA)])
    assert.deepEqual(results.filter(r => r.status === 'fulfilled').map(r => r.value[0].n), [1])
    assert.match(results.find(r => r.status === 'rejected').reason.message, /死锁/)
    for (const db of [a, b]) assert.equal((await db.transaction(q => q('SELECT 1 AS n')))[0].n, 1)
  } finally { await Promise.all([a.close(), b.close()]) }
})
