import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import pg from 'pg'
import { openMileageConfigStore } from '../dist/mileage-config-store.js'

const calibration = {
  axis: 'x', originAxisValue: 0, originChainage: 8000, increasesToward: 'positive', source: 'surveyed', revision: 'survey-1',
}
const input = { calibration, thresholds: { mismatchMeters: 0.5 }, expectRevision: 0 }
const conflictAt = currentRevision => error => error.status === 409 && error.currentRevision === currentRevision

async function isolatedHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-mileage-'))
  const previousHome = process.env.DSH_HOME
  const previousConfig = process.env.DSH_TUNNEL_STORAGE_CONFIG
  process.env.DSH_HOME = home
  delete process.env.DSH_TUNNEL_STORAGE_CONFIG
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousConfig !== undefined) process.env.DSH_TUNNEL_STORAGE_CONFIG = previousConfig
    await rm(home, { recursive: true, force: true })
  })
  return home
}

async function exerciseCas(store) {
  assert.equal(await store.get(9), null)
  await assert.rejects(store.put(9, { ...input, expectRevision: 1 }), conflictAt(0))
  await assert.rejects(store.delete(9, 0), conflictAt(0))
  const saved = await store.put(9, input)
  assert.deepEqual(saved, {
    lineTagId: 9, revision: 1, calibration, mismatchMeters: 0.5, updatedAt: saved.updatedAt,
  })
  assert.ok(Number.isFinite(Date.parse(saved.updatedAt)))
  await assert.rejects(store.put(9, input), conflictAt(1))
  await assert.rejects(store.put(9, { ...input, expectRevision: '1' }), /expectRevision/)
  await assert.rejects(store.delete(9, false), /expectRevision/)
  assert.deepEqual(await store.get(9), saved)
  const other = await store.put(10, input)
  const cleared = await store.put(9, { ...input, calibration: null, expectRevision: 1 })
  assert.equal(cleared.calibration, null)
  assert.equal(cleared.revision, 2)
  assert.deepEqual(await store.get(9), cleared)
  await assert.rejects(store.delete(9, 1), conflictAt(2))
  await store.delete(9, 2)
  assert.equal(await store.get(9), null)
  assert.deepEqual(await store.get(10), other)
}

test('内存 SQLite 按线路隔离标定并原子校验修订号', async t => {
  await isolatedHome(t)
  const store = await openMileageConfigStore({ stateFile: ':memory:' })
  t.after(() => store.close())
  await exerciseCas(store)
})

test('文件 SQLite 的并发首次覆写和更新各成功一次，重开仍可读', async t => {
  const home = await isolatedHome(t)
  const config = { stateFile: join(home, 'data', 'mileage.sqlite') }
  const stores = await Promise.all([openMileageConfigStore(config), openMileageConfigStore(config)])
  try {
    for (const expectRevision of [0, 1]) {
      const attempts = await Promise.allSettled(stores.map(store => store.put(9, { ...input, expectRevision })))
      const successes = attempts.filter(({ status }) => status === 'fulfilled')
      const conflicts = attempts.filter(({ status }) => status === 'rejected')
      assert.equal(successes.length, 1)
      assert.equal(successes[0].value.revision, expectRevision + 1)
      assert.equal(conflicts.length, 1)
      assert.ok(conflictAt(expectRevision + 1)(conflicts[0].reason))
    }
  } finally {
    await Promise.all(stores.map(store => store.close()))
  }
  const reopened = await openMileageConfigStore(config)
  t.after(() => reopened.close())
  assert.deepEqual((await reopened.get(9)).calibration, calibration)
  assert.equal((await reopened.get(9)).revision, 2)
})

test('模拟 PostgreSQL 连接执行独立 schema、JSONB 行、CAS 与回滚', async t => {
  const home = await isolatedHome(t)
  const storageConfigFile = join(home, 'settings.json')
  await writeFile(storageConfigFile, JSON.stringify({
    databaseUrl: 'postgresql://localhost/test_mileage',
    objectStore: { endPoint: 'localhost', port: 9000, useSSL: false, accessKey: '', secretKey: '', bucket: 'test' },
  }))
  // 仅替换 pg 的传输层。用独立内存库执行行级 DML，保留基座真实的占位符与事务边界。
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const commands = []
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({
    on() {},
    off() {},
    release() {},
    async query(sql, params = []) {
      commands.push(sql)
      const command = sql.trim().split(/\s+/, 1)[0]
      if (sql.startsWith('SELECT to_regnamespace')) return { command, rows: [{ existing_schema: false, ready: false }] }
      if (sql === 'CREATE SCHEMA IF NOT EXISTS tunnel_view') {
        db.exec("ATTACH DATABASE ':memory:' AS tunnel_view")
        return { command, rows: [] }
      }
      const sqliteSql = sql.startsWith('BEGIN ISOLATION') ? 'BEGIN' : sql.replace(/\$\d+/g, '?')
      const rows = db.prepare(sqliteSql).all(...params)
      for (const row of rows) if (typeof row.calibration === 'string') row.calibration = JSON.parse(row.calibration)
      return { command, rows }
    },
  }))
  const store = await openMileageConfigStore({ storageConfigFile, stateFile: ':memory:' })
  t.after(() => store.close())
  await exerciseCas(store)
  assert.ok(commands.some(sql => /CREATE TABLE IF NOT EXISTS tunnel_view\.mileage_calibrations.*calibration JSONB/s.test(sql)))
  assert.ok(commands.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'))
  assert.ok(commands.includes('ROLLBACK'))
  assert.ok(commands.some(sql => /WHERE line_tag_id = \$4 AND revision = \$5 RETURNING/.test(sql)))
})
