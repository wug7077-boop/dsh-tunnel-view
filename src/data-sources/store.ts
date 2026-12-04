import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  connectPluginStorage,
  sharePluginTransaction,
  openPluginStorage,
  type PluginStorage,
  type PluginStorageConfig,
} from '../plugin-storage.js'
import { identifier, enabled, invalid, ensureDeviceTables } from '../revision-table.js'
import { HttpDomainError } from '../domain-error.js'
import type { PhysicalDevice, SourceAdapter, SourceRecord } from '../data-sources-contract.js'

export async function sourceStore(config: PluginStorageConfig) {
  const db = await connectPluginStorage(config)
  const table = (name: string) => (db.remote ? 'tunnel_view.' : '') + name
  const sources = table('src_instances'),
    devices = table('src_devices'),
    points = table('src_points')
  try {
    await ensureDeviceTables(db, ['src_instances', 'src_devices', 'src_points'])
    async function readLegacy(legacy: PluginStorage, kind: 'simulator' | 'gateway') {
      const name = kind === 'simulator' ? 'ds_sources' : 'dg_sources'
      return legacy.transaction(async (q) => {
        const exists = legacy.remote
          ? (await q('SELECT to_regclass(?) AS t', ['tunnel_view.' + name]))[0].t
          : (await q("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name])).length
        if (!exists) return []
        return q('SELECT * FROM ' + (legacy.remote ? 'tunnel_view.' : '') + name)
      }, true)
    }
    for (const kind of ['gateway', 'simulator'] as const) {
      const rows = await readLegacy(db, kind)
      if (db.localFile) {
        const file = join(dirname(db.localFile), 'device-' + kind + '.sqlite')
        if (file !== db.localFile && existsSync(file)) {
          const legacy = await openPluginStorage({ stateFile: file })
          try {
            rows.push(...(await readLegacy(legacy, kind)))
          } finally {
            await legacy.close()
          }
        }
      }
      if (rows.length)
        await db.transaction(async (q) => {
          const existing = new Set((await q('SELECT source_id FROM ' + sources + ' WHERE driver_kind=?', [kind]))
            .map(row => String(row.source_id)))
          for (const row of rows) {
            if (row.removed || existing.has(String(row.id))) continue
            const driverConfig =
              kind === 'gateway' ? { baseUrl: row.base_url } : { scenario: JSON.parse(String(row.scenario_json)) }
            await q(
              `INSERT INTO ${sources}(driver_kind,source_id,name,enabled,driver_config,secret_ref,revision,removed)
            VALUES(?,?,?,?,?,?,?,0) ON CONFLICT DO NOTHING`,
              [
                kind,
                String(row.id),
                String(row.name),
                Number(row.enabled),
                JSON.stringify(driverConfig),
                String(row.secret_ref ?? ''),
                Number(row.revision),
              ],
            )
            existing.add(String(row.id))
          }
        })
    }
  } catch (error) {
    await db.close()
    throw error
  }
  const where = 'driver_kind=? AND source_id=?'
  function decode(row: Record<string, unknown>): SourceRecord {
    const id = String(row.source_id)
    return {
      id,
      sourceId: id,
      driverKind: String(row.driver_kind),
      name: String(row.name),
      enabled: Boolean(row.enabled),
      driverConfig: JSON.parse(String(row.driver_config)),
      secretRef: String(row.secret_ref),
      revision: Number(row.revision),
    }
  }
  return {
    close: db.close,
    sourceIds: (kind: string) => db.transaction(async q =>
      (await q(`SELECT source_id FROM ${sources} WHERE driver_kind=? ORDER BY source_id`, [kind])).map(row => String(row.source_id)), true),
    get: (kind: string, id: string) => db.transaction(async q => {
      const [row] = await q(`SELECT * FROM ${sources} WHERE ${where}`, [kind, id])
      return row && { source: decode(row), removed: Boolean(row.removed) }
    }, true),
    list: (kind?: string) =>
      db.transaction(
        async (q) =>
          (
            await q(
              `SELECT s.*, (SELECT COUNT(*) FROM ${devices} d WHERE d.driver_kind=s.driver_kind AND d.source_id=s.source_id AND d.retired=0) AS device_count,
                 (SELECT COUNT(*) FROM ${points} p WHERE p.driver_kind=s.driver_kind AND p.source_id=s.source_id AND p.retired=0) AS point_count FROM ${sources} s` +
                ' WHERE removed=0' +
                (kind ? ' AND driver_kind=?' : '') +
                ' ORDER BY driver_kind,source_id',
              kind ? [kind] : [],
            )
          ).map(row => ({ ...decode(row), deviceCount: Number(row.device_count), pointCount: Number(row.point_count) })),
        true,
      ),
    async save(kind: string, input: Record<string, unknown>, adapter: SourceAdapter, remove = false, migrate = false) {
      const id = identifier(input.sourceId ?? input.id),
        rev = Number(migrate ? input.revision : input.expectRevision)
      if (!Number.isSafeInteger(rev) || rev < 0 || (!migrate && typeof input.expectRevision !== 'number'))
        invalid('需要有效修订。')
      let undo: (() => Promise<void>) | undefined
      return db.transaction(async (q) => {
        const args = [kind, id]
        const [row] = await q(`SELECT * FROM ${sources} WHERE ${where}${db.remote ? ' FOR UPDATE' : ''}`, args)
        if (migrate && row) return
        if (
          (row && !row.removed ? Number(row.revision) : 0) !== (migrate ? 0 : rev) ||
          (remove && (!row || row.removed))
        )
          throw new HttpDomainError(409, '源修订已变更。')
        const next = row && decode(row)
        if (remove && adapter.prepareRemoval)
          undo = await sharePluginTransaction(db, q, () => adapter.prepareRemoval!(next!))
        const data = remove
          ? next!
          : {
              name: identifier(input.name),
              enabled: Boolean(enabled(input.enabled)),
              ...adapter.normalize(input, row?.removed ? undefined : next),
            }
        const values = [
          data.name,
          Number(data.enabled),
          JSON.stringify(data.driverConfig),
          data.secretRef,
          migrate ? rev : Number(row?.revision ?? 0) + 1,
          Number(remove),
        ]
        const saved = row
          ? await q(
              `UPDATE ${sources} SET name=?,enabled=?,driver_config=?,secret_ref=?,revision=?,removed=? WHERE ${where} AND revision=? RETURNING *`,
              [...values, ...args, Number(row.revision)],
            )
          : await q(
              `INSERT INTO ${sources}(name,enabled,driver_config,secret_ref,revision,removed,driver_kind,source_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`,
              [...values, ...args],
            )
        if (!saved.length && !migrate) throw new HttpDomainError(409, '源修订已变更。')
        return saved.length ? decode(saved[0]) : undefined
      }).catch(async (error) => {
        if (undo) {
          const compensate = undo
          await db.transaction(async q => {
            const [current] = await q(`SELECT removed,revision FROM ${sources} WHERE ${where}${db.remote ? ' FOR UPDATE' : ''}`, [kind, id])
            if (current && !current.removed && Number(current.revision) === rev)
              await sharePluginTransaction(db, q, compensate)
          })
        }
        throw error
      })
    },
    project(kind: string, id: string, directory: PhysicalDevice[]) {
      return db.transaction(async (q) => {
        const [source] = await q(`SELECT removed FROM ${sources} WHERE ${where}` + (db.remote ? ' FOR UPDATE' : ''), [kind, id])
        if (!source || source.removed) directory = []
        const [watermark] = await q(
          `SELECT MAX(generation) AS current FROM (SELECT generation FROM ${devices} WHERE ${where} UNION ALL SELECT generation FROM ${points} WHERE ${where}) AS directory`,
          [kind, id, kind, id],
        )
        const generation = Number(watermark.current ?? 0) + 1
        for (const isPoint of [false, true]) {
          const target = isPoint ? points : devices
          const rows = await q(`SELECT * FROM ${target} WHERE ${where}`, [kind, id])
          const entries = new Map<string, string>()
          for (const { points: defs, ...device } of directory) {
            if (isPoint)
              for (const def of defs)
                entries.set(JSON.stringify([device.externalDeviceKey, def.pointKey]), JSON.stringify(def))
            else entries.set(JSON.stringify([device.externalDeviceKey]), JSON.stringify(device))
          }
          const keyCols = 'driver_kind,source_id,external_device_key' + (isPoint ? ',point_key' : '')
          const predicate = keyCols
            .split(',')
            .map((c) => c + '=?')
            .join(' AND ')
          for (const row of rows) {
            const parts = [String(row.external_device_key), ...(isPoint ? [String(row.point_key)] : [])]
            const key = JSON.stringify(parts),
              def = entries.get(key)
            entries.delete(key)
            if ((def ?? row.definition) === row.definition && Number(!def) === Number(row.retired)) continue
            await q(`UPDATE ${target} SET definition=?,retired=?,revision=revision+1,generation=? WHERE ${predicate}`, [
              def ?? String(row.definition),
              Number(!def),
              generation,
              kind,
              id,
              ...parts,
            ])
          }
          for (const [key, def] of entries) {
            const args = [kind, id, ...JSON.parse(key), def, generation, 0, 1]
            await q(
              `INSERT INTO ${target}(${keyCols},definition,generation,retired,revision) VALUES(${args.map(() => '?').join(',')})`,
              args,
            )
          }
        }
      })
    },
    catalog(kind: string, id: string, device?: string) {
      return db.transaction(
        async (q) =>
          (
            await q(
              `SELECT * FROM ${device === undefined ? devices : points} WHERE ${where}` +
                (device === undefined ? '' : ' AND external_device_key=?') +
                ' ORDER BY external_device_key' +
                (device === undefined ? '' : ',point_key'),
              [kind, id, ...(device === undefined ? [] : [device])],
            )
          ).map((row) => ({
            ...JSON.parse(String(row.definition)),
            driverKind: kind,
            sourceId: id,
            externalDeviceKey: String(row.external_device_key),
            retired: Boolean(row.retired),
            revision: Number(row.revision),
            generation: Number(row.generation),
          })),
        true,
      )
    },
  }
}
