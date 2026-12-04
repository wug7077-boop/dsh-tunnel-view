import { createHash } from 'node:crypto'
import { openRevisionTables, field, flag, identifier, json, record, invalid } from './revision-table.js'
import type { PluginStorageConfig } from './plugin-storage.js'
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
  source: LocalSource | null
  id: string
  revision: number
  sourceId: string
}
const stable = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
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
    const values = (schema as Record<string, unknown>)[pointKey]
    return pointDefinition({
      pointKey,
      name: pointKey,
      type: Array.isArray(values) ? 'enum' : typeof value,
      access: 'ro',
      initialValue: value,
      quality: typeof raw === 'object' ? record(raw).quality : undefined,
      enumValues: values,
      unit: pointKey === 'coPpm' ? 'ppm' : pointKey === 'rpm' ? 'rpm' : '',
    })
  })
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
  ) {
    const pointKey = identifier(input.pointKey),
      deviceId = stable(sourceId, externalDeviceKey)
    const definition = remove ? undefined : pointDefinition(input)
    if (definition && definition.initialValue === undefined) invalid('缺少初始点值。')
    return db.mutate(
      'points',
      {
        deviceId,
        id: stable(sourceId, externalDeviceKey, pointKey),
        pointKey,
        definition,
        expectRevision: input.expectRevision,
      },
      remove,
    )
  }
  async function saveDevice(sourceId: string, input: Record<string, unknown>, remove = false) {
    const externalDeviceKey = identifier(input.externalDeviceKey ?? input.deviceId ?? input.id)
    const template = String(input.template ?? input.profileKey ?? '')
    return db.atomic(async () => {
      const row = await db.mutate(
        'devices',
        {
          id: stable(sourceId, externalDeviceKey),
          sourceId,
          externalDeviceKey,
          name: input.name ?? externalDeviceKey,
          enabled: input.initialOnline ?? true,
          template,
          expectRevision: input.expectRevision,
        },
        remove,
      )
      if (!remove && input.expectRevision === 0)
        for (const def of templatePoints(template, record(input.points ?? {})))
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
  return {
    close: db.close,
    savePoint,
    saveDevice,
    directory,
    async localSources() {
      const data = await db.snapshot()
      const persisted = new Map(data.seeds.map((row) => [row.sourceId, row.source]))
      // Earlier simulator stores can contain physical definitions without a seed import.
      for (const device of data.devices)
        if (!persisted.has(device.sourceId)) persisted.set(device.sourceId, null)
      return persisted
    },
    async removeSource(id: string) {
      await db.atomic(async () => {
        for (const device of await db.list('devices'))
          if (device.sourceId === id)
            await db.mutate('devices', { id: device.id, expectRevision: device.revision }, true)
        for (const seed of await db.list('seeds'))
          if (seed.sourceId === id)
            await db.mutate('seeds', { id: seed.id, expectRevision: seed.revision }, true)
      })
    },
    async seed(id: string, seeds: Record<string, unknown>[], source?: LocalSource) {
      await db.atomic(async () => {
        const marker = (await db.list('seeds')).find((s) => s.id === stable(id))
        if (marker && (!source || JSON.stringify(marker.source) === JSON.stringify(source))) return
        if (!marker) for (const d of seeds) await saveDevice(id, { ...d, expectRevision: 0 })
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
