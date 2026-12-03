import { connectPluginStorage, initializePluginTables, type PluginStorageConfig } from './plugin-storage.js'
import type { DeviceBinding, Vector } from './device-runtime-contract.js'
import { deviceProfiles } from './device-runtime-rules.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import { identifier, requireProfile } from './device-runtime-simulator.js'

function record(value: unknown) {
  if (value === undefined) return {}
  if (value !== asRecord(value)) throw new HttpDomainError(400, '绑定映射与规则须为对象。')
  return asRecord(value)
}
function vector(value: unknown, axis: boolean): Vector | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite) || axis && value.every(v => v === 0)) {
    throw new HttpDomainError(400, '旋转参数无效。')
  }
  return value as Vector
}
export function bindingInput(input: Record<string, unknown>) {
  const businessInstanceId = identifier(input.businessInstanceId), physicalDeviceId = identifier(input.physicalDeviceId)
  const profileKey = requireProfile(input.profileKey)
  const pointMappings = Object.fromEntries(Object.entries(record(input.pointMappings)).map(([logical, address]) => {
    if (!Object.hasOwn(deviceProfiles[profileKey].points, logical)) throw new HttpDomainError(400, '未知逻辑点位。')
    return [logical, identifier(address)]
  }))
  const rule = record(input.rule), meshPaths = rule.meshPaths ?? []
  if (!Array.isArray(meshPaths)) throw new HttpDomainError(400, 'meshPaths 须为数组。')
  return { businessInstanceId, physicalDeviceId, profileKey, pointMappings,
    rule: { meshPaths: meshPaths.map(identifier), pivot: vector(rule.pivot, false), axis: vector(rule.axis, true) } }
}
export async function openDeviceStore(config: PluginStorageConfig) {
  const db = await connectPluginStorage(config)
  const table = (db.remote ? 'tunnel_view.' : '') + 'device_bindings'
  try {
    const provisioned = db.remote && await db.transaction(async q =>
      Boolean((await q('SELECT to_regclass(?) AS existing', [table]))[0].existing), true)
    if (!provisioned) await initializePluginTables(db, 'device-runtime-schema', async q => {
      await q('CREATE TABLE IF NOT EXISTS ' + table + ' (id TEXT PRIMARY KEY, config TEXT NOT NULL, revision INTEGER NOT NULL)')
    })
  } catch (error) { await db.close(); throw error }
  function revision(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpDomainError(400, '须提供 expectRevision。')
    return value
  }
  function conflict(): never { throw new HttpDomainError(409, '绑定修订已变更，请重新读取。') }
  return {
    close: db.close,
    list: () => db.transaction(async q => (await q('SELECT config, revision FROM ' + table + ' ORDER BY id')).map(row =>
      ({ ...JSON.parse(String(row.config)), revision: Number(row.revision) }) as DeviceBinding), true),
    save(binding: Omit<DeviceBinding, 'revision'>, expected: unknown) {
      const rev = revision(expected), body = JSON.stringify(binding), id = binding.businessInstanceId
      return db.transaction(async q => {
        const rows = rev === 0
          ? await q('INSERT INTO ' + table + ' (id,config,revision) VALUES (?,?,1) ON CONFLICT (id) DO NOTHING RETURNING revision', [id, body])
          : await q('UPDATE ' + table + ' SET config=?, revision=revision+1 WHERE id=? AND revision=? RETURNING revision', [body, id, rev])
        if (!rows.length) conflict()
        return { ...binding, revision: Number(rows[0].revision) }
      })
    },
    remove(id: string, expected: unknown) {
      return db.transaction(async q => {
        if (!(await q('DELETE FROM ' + table + ' WHERE id=? AND revision=? RETURNING id', [id, revision(expected)])).length) conflict()
        return { businessInstanceId: id }
      })
    },
  }
}
