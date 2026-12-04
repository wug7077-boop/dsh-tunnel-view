import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceStore } from '../dist/data-sources/store.js'
import { simulatorDefinitions } from '../dist/device-simulator-definitions.js'
import { pairing, reducePairing } from '../dist/device-binding-rules.js'
import { postgresFixture, databaseUrl } from './helpers/postgres-store.js'

for (const pg of [false, true])
  test(
    (pg ? 'PostgreSQL' : 'SQLite') + ' 旧源修订与同名双驱动迁入，退役目录及模拟设备重跑保持修订',
    { skip: pg && !databaseUrl },
    async (t) => {
      const remote = pg ? await postgresFixture(t) : null
      const config = remote?.config ?? { stateFile: ':memory:' }
      const store = await sourceStore(config),
        defs = await simulatorDefinitions(config)
      if (remote) remote.stores.push(store, defs)
      else
        t.after(async () => {
          await store.close()
          await defs.close()
        })
      const adapter = { normalize: (i) => ({ driverConfig: {}, secretRef: i.secretRef ?? '' }) }
      for (let run = 0; run < 2; run++) {
        for (const kind of ['gateway', 'simulator'])
          await store.save(kind, { id: 'S', revision: 9, name: '数据源', enabled: true }, adapter, false, true)
        await defs.seed('S', [{ id: 'PLC', profileKey: 'co_sensor' }])
        await store.project('simulator', 'S', await defs.directory('S'))
      }
      assert.deepEqual(
        (await store.list()).map((s) => [s.driverKind, s.revision]),
        [
          ['gateway', 9],
          ['simulator', 9],
        ],
      )
      assert.equal((await store.catalog('simulator', 'S', 'PLC'))[0].revision, 1)
      await defs.saveDevice('S', { id: 'blank', name: '空白设备', expectRevision: 0 })
      const saved = await defs.savePoint('S', 'blank', {
        pointKey: 'RPM',
        type: 'number',
        access: 'rw',
        initialValue: 0,
        expectRevision: 0,
      })
      assert.equal(saved.revision, 1)
      await store.project('simulator', 'S', await defs.directory('S'))
      await defs.savePoint('S', 'blank', { pointKey: 'RPM', expectRevision: 1 }, true)
      await store.project('simulator', 'S', await defs.directory('S'))
      const [retired] = await store.catalog('simulator', 'S', 'blank')
      assert.equal(retired.retired, true)
      assert.equal(retired.revision, 2)
    },
  )

test('四种自由点位、枚举与缩放和独立动作槽按单调接收时间归约', () => {
  const fields = [
    { key: 'speed', type: 'number', physicalKey: 'rpm', map: { kind: 'scale', factor: 0.1, offset: 2 } },
    { key: 'visible', type: 'boolean', physicalKey: 'mode', map: { kind: 'enum', values: { on: true, off: false } } },
    { key: 'alarm', type: 'boolean', physicalKey: 'fault' },
    { key: 'label', type: 'string', physicalKey: 'name' },
    { key: 'mode', type: 'enum', physicalKey: 'mode' },
  ]
  const actions = [
    { action: 'rotate', role: 'rotor', inputs: { radPerSec: 'speed' } },
    { action: 'visibility', role: 'light', inputs: { visible: 'visible' } },
    { action: 'fault_highlight', role: 'housing', inputs: { active: 'alarm' } },
  ]
  const config = pairing(fields, actions)
  const sample = {
    online: true,
    points: Object.fromEntries(
      Object.entries({ rpm: 60, mode: 'on', fault: false, name: 'PLC' }).map(([k, value]) => [
        k,
        { value, quality: 'good', receivedAt: k === 'rpm' ? 0 : 1000, ts: 200000 },
      ]),
    ),
  }
  const result = (now) => reducePairing(config, sample, now, 15000, '', false)
  assert.deepEqual(
    result(1000).actions.map((a) => a.value),
    [8, true, false],
  )
  assert.deepEqual(
    result(15000).actions.map((a) => a.frozen),
    [true, false, false],
  )
  assert.equal(result(15000).state, 'online')
  assert.throws(() => pairing(fields.slice(1), actions), { status: 400 })
  assert.throws(() => pairing(fields, [{ action: 'script', role: 'x', inputs: {} }]), { status: 400 })
})

for (const pg of [false, true])
  test(
    (pg ? 'PG' : 'SQLite') + ' 单独启动源插件，从旧 dg_sources/ds_sources 同名行幂等导入及遮罩',
    { skip: pg && !databaseUrl },
    async (t) => {
      const { mkdtemp, rm } = await import('node:fs/promises')
      const { join } = await import('node:path')
      const { tmpdir } = await import('node:os')
      const { connectPluginStorage } = await import('../dist/plugin-storage.js')
      const remote = pg ? await postgresFixture(t) : null
      const dir = await mkdtemp(join(tmpdir(), 'source-upgrade-'))
      t.after(() => rm(dir, { force: true, recursive: true }))
      const config = remote?.config ?? { stateFile: join(dir, 'data-sources.sqlite') }
      for (const kind of ['gateway', 'simulator']) {
        const legacy = await connectPluginStorage(
          remote ? config : { stateFile: join(dir, 'device-' + kind + '.sqlite') },
        )
        try {
          await legacy.transaction(async (q) => {
            const ns = pg ? 'tunnel_view.' : ''
            if (pg) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
            const gw = kind === 'gateway',
              table = ns + (gw ? 'dg_sources' : 'ds_sources')
            await q(
              'CREATE TABLE ' +
                table +
                ' (id TEXT PRIMARY KEY,name TEXT,enabled INTEGER,revision INTEGER,' +
                (gw ? 'base_url TEXT,secret_ref TEXT' : 'scenario_json TEXT') +
                ')',
            )
            await q('INSERT INTO ' + table + ' VALUES(' + (gw ? '?,?,?,?,?,?' : '?,?,?,?,?') + ')', [
              'duplicate',
              kind,
              1,
              7,
              ...(gw ? ['https://test.invalid', 'secret-name'] : [JSON.stringify({ devices: [] })]),
            ])
          })
        } finally {
          await legacy.close()
        }
      }
      for (let pass = 0; pass < 2; pass++) {
        const store = await sourceStore(pass && pg ? await remote.runtimeConfig() : config)
        try {
          const rows = await store.list()
          assert.deepEqual(
            rows.map((r) => [r.id, r.driverKind, r.revision]),
            [
              ['duplicate', 'gateway', 7],
              ['duplicate', 'simulator', 7],
            ],
          )
          assert.equal(rows[0].secretRef, 'secret-name')
          if (!pass) await store.project('gateway', 'duplicate', [])
        } finally {
          await store.close()
        }
      }
    },
  )
