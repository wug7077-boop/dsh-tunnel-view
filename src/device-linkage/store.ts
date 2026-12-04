import type { LogicalDevice, DeviceEndpoint, DeviceBinding, DeviceRoleMap } from '../device-runtime-contract.js'
import { deviceProfiles } from '../device-state-rules.js'
import {
  field,
  positive,
  integer,
  flag,
  json,
  identifier,
  invalid,
  record,
  strings,
  type TableSpec,
} from '../revision-table.js'
function choice(options: readonly string[]) {
  return (v: unknown) => (typeof v === 'string' && options.includes(v) ? v : invalid('枚举值无效。'))
}
function overrides(v: unknown) {
  const rows = Object.entries(record(v ?? {}))
  if (rows.length > 16) invalid('角色过多。')
  return Object.fromEntries(
    rows.map(([role, value]) => {
      const o = record(value)
      const vector = (x: unknown, axis: boolean) => {
        if (x === undefined) return
        if (!Array.isArray(x) || x.length !== 3 || !x.every(Number.isFinite) || (axis && !x.some(Number)))
          invalid('旋转参数无效。')
        return x
      }
      const confirmation = o.confirmation === undefined ? undefined : record(o.confirmation)
      return [
        identifier(role),
        {
          moduleKey: o.moduleKey === undefined ? undefined : identifier(o.moduleKey),
          confirmation: confirmation && {
            moduleKey: identifier(confirmation.moduleKey),
            sha256: identifier(confirmation.sha256),
            moduleRevision: positive(confirmation.moduleRevision),
          },
          pivot: vector(o.pivot, false),
          axis: vector(o.axis, true),
        },
      ]
    }),
  )
}
export interface LinkageRows {
  devices: LogicalDevice
  endpoints: DeviceEndpoint
  bindings: DeviceBinding
  'role-maps': DeviceRoleMap
}
export function isResource(key: string): key is keyof LinkageRows {
  return Object.hasOwn(linkageTables, key)
}
export const linkageTables: Record<keyof LinkageRows, TableSpec> = {
  devices: {
    table: 'dl_devices',
    fields: {
      name: field('name'),
      profileKey: field('profile_key', (v) => (v == null || v === '' ? '' : identifier(v))),
      enabled: flag,
    },
  },
  endpoints: {
    table: 'dl_endpoints',
    fields: {
      deviceId: field('device_id'),
      driverKind: field('driver_kind'),
      sourceInstanceId: field('source_instance_id'),
      externalDeviceKey: field('external_device_key'),
      pointMap: json('point_map_json', strings),
      commandMap: json('command_map_json', strings),
    },
    constraints: [
      'FOREIGN KEY(device_id) REFERENCES @dl_devices(id)',
      'UNIQUE(id,device_id)',
      'UNIQUE(driver_kind,source_instance_id,external_device_key)',
    ],
  },
  bindings: {
    table: 'dl_bindings',
    fields: {
      businessId: field('business_id'),
      expectedPlacementId: integer('expected_placement_id'),
      expectedTypeKey: field('expected_type_key'),
      deviceId: field('device_id'),
      activeEndpointId: field('active_endpoint_id'),
      pairing: json('pairing_json', (v) => v ?? null),
      roleOverrides: json('role_overrides_json', overrides),
      enabled: flag,
    },
    constraints: ['FOREIGN KEY(active_endpoint_id,device_id) REFERENCES @dl_endpoints(id,device_id)'],
    additions: { pairing_json: "TEXT NOT NULL DEFAULT 'null'" },
    indexes: [
      'CREATE UNIQUE INDEX IF NOT EXISTS dl_binding_business ON @dl_bindings(business_id) WHERE enabled=1',
      'CREATE UNIQUE INDEX IF NOT EXISTS dl_binding_device ON @dl_bindings(device_id) WHERE enabled=1',
    ],
  },
  'role-maps': {
    table: 'dl_role_maps',
    fields: {
      metaModelId: integer('meta_model_id'),
      actionPreset: field('action_preset', choice(Object.keys(deviceProfiles))),
      roleKey: field('role_key'),
      moduleKey: field('module_key'),
      confirmedModelSha: field('confirmed_model_sha'),
      confirmedModuleRevision: integer('confirmed_module_revision'),
    },
    constraints: ['UNIQUE(meta_model_id,action_preset,role_key)'],
  },
}
