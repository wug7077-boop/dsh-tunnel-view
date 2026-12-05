import { createHash } from 'node:crypto'
import { ensureDeviceTables, openRevisionTables, field, flag, identifier, json, record, invalid } from './revision-table.js'
import { connectPluginStorage, type PluginStorage, type PluginStorageConfig } from './plugin-storage.js'
import { pointDefinition } from './physical-points.js'
import type { PointDefinition, PhysicalDevice } from './data-sources-contract.js'
import { deviceTemplate, deviceProfiles, type ProfileKey } from './device-state-rules.js'

interface Device {
  id: string
  revision: number
  sourceId: string
  externalDeviceKey: string
  name: string
  template: string
  enabled: boolean
}
interface Definition {
  id: string
  revision: number
  deviceId: string
  pointKey: string
  definition: PointDefinition
}
interface LocalSource {
  name: string
  enabled: boolean
  revision: number
  scenario: Record<string, unknown>
}
interface Seed {
  source:
    | LocalSource
    | {
        removed: true
        prepared?: {
          ledgerRevision: number
          original: Seed | null
          devices: Device[]
          points: Definition[]
        }
      }
    | null
  id: string
  revision: number
  sourceId: string
}
const stable = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const pointNames: Record<string, string> = {
  running: '运行状态',
  direction: '运转方向',
  rpm: '风机转速',
  fault: '故障报警',
  mode: '指示模式',
  coPpm: 'CO 浓度',
}
export function templatePoints(template: string, initial: Record<string, unknown> = {}) {
  const schema = Object.hasOwn(deviceProfiles, template) ? deviceTemplate(template)!.points : {}
  const defaults: Record<string, unknown> =
    template === 'jet_fan'
      ? { running: false, direction: 'forward', rpm: 0, fault: false }
      : template === 'lane_indicator'
        ? { mode: 'off', fault: false }
        : template === 'co_sensor'
          ? { coPpm: 0 }
          : {}
  return Object.entries({ ...defaults, ...initial }).map(([pointKey, raw]) => {
    const value = typeof raw === 'object' ? record(raw).value : raw
    const values =
      template === 'lane_indicator' && pointKey === 'mode' && value !== 'green_arrow' && value !== 'red_cross'
        ? ['forward', 'prohibited', 'reverse', 'off']
        : (schema as Record<string, unknown>)[pointKey]
    return pointDefinition({
      pointKey,
      name: Object.hasOwn(defaults, pointKey) ? pointNames[pointKey] : pointKey,
      type: Array.isArray(values) ? 'enum' : typeof value,
      access: 'ro',
      initialValue: value,
      quality: typeof raw === 'object' ? record(raw).quality : undefined,
      enumValues: values,
      unit: pointKey === 'coPpm' ? 'ppm' : pointKey === 'rpm' ? 'rpm' : '',
    })
  })
}
// Inspect only the simulator’s resolved database. A separate ledger supplies configuration through its service.
async function simulatorLedger(db: PluginStorage) {
  return db.transaction(async (q) => {
    const exists = db.remote
      ? (await q("SELECT to_regclass('tunnel_view.src_instances') AS t"))[0].t
      : (await q("SELECT 1 FROM sqlite_master WHERE type='table' AND name='src_instances'")).length
    if (!exists) return
    return q(
      'SELECT source_id,name,enabled,removed,revision,driver_config FROM ' +
        (db.remote ? 'tunnel_view.' : '') +
        "src_instances WHERE driver_kind='simulator'",
    )
  }, true)
}

export async function readSimulatorSources(config: PluginStorageConfig) {
  const db = await connectPluginStorage(config)
  try {
    await ensureDeviceTables(db, ['ds_sources'])
    const legacy = await db.transaction(
      (q) => q('SELECT * FROM ' + (db.remote ? 'tunnel_view.' : '') + 'ds_sources'),
      true,
    )
    const ledger = await simulatorLedger(db)
    return { legacy, ledger: ledger ?? [] }
  } finally {
    await db.close()
  }
}
export async function simulatorDefinitions(config: PluginStorageConfig) {
  const db = await openRevisionTables<{ devices: Device; points: Definition; seeds: Seed }>(config, {
    devices: {
      table: 'sim_devices',
      fields: {
        sourceId: field('source_id'),
        externalDeviceKey: field('external_device_key'),
        name: field('name'),
        template: field('template', (v) => (v === '' ? '' : identifier(v))),
        enabled: flag,
      },
    },
    points: {
      table: 'sim_points',
      fields: {
        deviceId: field('device_id'),
        pointKey: field('point_key'),
        definition: json('definition', (v) => pointDefinition(record(v))),
      },
    },
    seeds: {
      table: 'sim_seed_imports',
      fields: { sourceId: field('source_id'), source: json('source_json', (v) => v ?? null) },
    },
  })
  async function savePoint(
    sourceId: string,
    externalDeviceKey: string,
    input: Record<string, unknown>,
    remove = false,
    validateEdit?: (definition: PointDefinition) => void,
  ) {
    const pointKey = identifier(input.pointKey),
      deviceId = stable(sourceId, externalDeviceKey)
    const definition = remove ? undefined : pointDefinition(input)
    if (definition && definition.initialValue === undefined) invalid('缺少初始点值。')
    const row = {
      deviceId,
      id: stable(sourceId, externalDeviceKey, pointKey),
      pointKey,
      definition,
      expectRevision: input.expectRevision,
    }
    return db.mutate('points', row, remove, definition && validateEdit ? (current) => {
      if (current) validateEdit(definition)
      return row
    } : undefined)
  }
  async function saveDevice(sourceId: string, input: Record<string, unknown>, remove = false) {
    const externalDeviceKey = identifier(input.externalDeviceKey ?? input.deviceId ?? input.id)
    const values = (current?: Device) => ({
      id: stable(sourceId, externalDeviceKey),
      sourceId,
      externalDeviceKey,
      name: input.name ?? current?.name ?? externalDeviceKey,
      enabled: input.initialOnline ?? current?.enabled ?? true,
      template: String(input.template ?? input.profileKey ?? current?.template ?? ''),
    })
    return db.atomic(async () => {
      const row = await db.mutate(
        'devices',
        { ...values(), expectRevision: input.expectRevision },
        remove,
        !remove && input.expectRevision !== 0 ? values : undefined,
      )
      if (row && !remove && input.expectRevision === 0)
        for (const def of templatePoints(row.template, record(input.points ?? {})))
          await savePoint(sourceId, externalDeviceKey, { ...def, expectRevision: 0 })
      return row
    })
  }
  async function directory(id: string) {
    const data = await db.snapshot()
    return data.devices
      .filter((d) => d.sourceId === id)
      .map((d) => ({
        ...d,
        profileKey: d.template as ProfileKey,
        points: data.points.filter((p) => p.deviceId === d.id).map((p) => ({ ...p.definition, revision: p.revision })),
      })) satisfies PhysicalDevice[]
  }
  const journalKey = (id: string) => stable('pending-removal', id)
  const readSeed = (key: string) => db.get('seeds', key)
  const eraseSeed = (row: Seed) => db.mutate('seeds', { id: row.id, expectRevision: row.revision }, true)
  async function restorePrepared(id: string, ledgerRevision: number) {
    await db.atomic(async () => {
      const journal = await readSeed(journalKey(id))
      const backup = journal?.source && 'removed' in journal.source && journal.source.prepared
      if (!journal || !backup) return
      if (backup.ledgerRevision === ledgerRevision) {
        for (const device of backup.devices) await db.restore('devices', device)
        for (const point of backup.points) await db.restore('points', point)
        const marker = await readSeed(stable(id))
        if (marker) await eraseSeed(marker)
        if (backup.original) await db.restore('seeds', backup.original)
      }
      // A recreated source has a later ledger revision and starts with its own definitions.
      await eraseSeed(journal)
    })
  }
  function markRemoved(id: string, marker: Seed | undefined) {
    if (marker?.source && 'removed' in marker.source) return marker
    return db.mutate('seeds', {
      id: stable(id),
      sourceId: id,
      source: { removed: true },
      expectRevision: marker?.revision ?? 0,
    })
  }
  return {
    close: db.close,
    savePoint,
    saveDevice,
    directory,
    async localSources() {
      const data = await db.snapshot()
      const persisted = new Map(data.seeds.map(row => [row.sourceId, row.source]))
      // Keep an unconfirmed journal even when the old legacy row also needs a permanent tombstone.
      for (const row of data.seeds)
        if (row.source && 'removed' in row.source && row.source.prepared) persisted.set(row.sourceId, row.source)
      for (const device of data.devices)
        if (!persisted.has(device.sourceId)) persisted.set(device.sourceId, null)
      return persisted
    },
    async prepareRemoval(id: string, ledgerRevision: number, keepMarker: boolean) {
      // Commit removal of every local row before a separate ledger can commit. The journal
      // survives a crash in between and can restore manual definitions with their exact revisions.
      await db.atomic(async () => {
        const key = journalKey(id)
        const journal = await readSeed(key)
        if (journal) {
          if (
            !journal.source ||
            !('removed' in journal.source) ||
            journal.source.prepared?.ledgerRevision !== ledgerRevision
          )
            invalid('模拟源删除修订不匹配。')
          return
        }
        const original = await readSeed(stable(id))
        const devices = (await db.list('devices')).filter(d => d.sourceId === id)
        const ids = new Set(devices.map(d => d.id))
        const points = (await db.list('points')).filter(p => ids.has(p.deviceId))
        await db.mutate('seeds', {
          id: key,
          sourceId: id,
          expectRevision: 0,
          source: { removed: true, prepared: { ledgerRevision, original: original ?? null, devices, points } },
        })
        const tombstone = await markRemoved(id, original)
        for (const device of devices)
          await db.mutate('devices', { id: device.id, expectRevision: device.revision }, true)
        if (!keepMarker) await eraseSeed(tombstone)
      })
      return () => restorePrepared(id, ledgerRevision)
    },
    async removeSource(id: string, keepMarker: boolean) {
      const complete = await db.atomic(async () => {
        const journal = await readSeed(journalKey(id))
        if (journal) {
          // Coordinated deletion already purged the physical rows. Only the undo journal remains.
          await eraseSeed(journal)
          return true
        }
        // A previous release could commit the ledger tombstone before notifying this driver.
        // Keep that decision locally even if cleanup of the old physical rows needs a retry.
        const marker = await readSeed(stable(id))
        if (!marker && !keepMarker && !(await db.list('devices')).some(row => row.sourceId === id)) return true
        await markRemoved(id, marker)
        return false
      })
      if (complete) return
      await db.atomic(async () => {
        for (const device of await db.list('devices'))
          if (device.sourceId === id)
            await db.mutate('devices', { id: device.id, expectRevision: device.revision }, true)
        const marker = await readSeed(stable(id))
        if (!keepMarker && marker) await eraseSeed(marker)
      })
    },
    async seed(id: string, seeds: Record<string, unknown>[], source?: LocalSource) {
      await db.atomic(async () => {
        if (source) await restorePrepared(id, source.revision)
        const marker = await readSeed(stable(id))
        if (marker && (!source || JSON.stringify(marker.source) === JSON.stringify(source))) return
        const replacing = marker?.source && 'removed' in marker.source
        if (!marker || replacing) {
          const existing = new Set<string>()
          for (const device of await db.list('devices')) {
            if (device.sourceId !== id) continue
            if (replacing) await db.mutate('devices', { id: device.id, expectRevision: device.revision }, true)
            else existing.add(device.externalDeviceKey)
          }
          for (const d of seeds)
            if (!existing.has(identifier(d.id))) await saveDevice(id, { ...d, expectRevision: 0 })
        }
        await db.mutate('seeds', {
          id: stable(id),
          sourceId: id,
          source,
          expectRevision: marker?.revision ?? 0,
        })
      })
    },
  }
}
