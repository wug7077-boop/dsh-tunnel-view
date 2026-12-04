import type { LogicalDevice, DeviceEndpoint, DeviceBinding, DeviceRoleMap } from '../device-runtime-contract.js'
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
  },
  'role-maps': {
    table: 'dl_role_maps',
    fields: {
      metaModelId: integer('meta_model_id'),
      actionPreset: field('action_preset', (v) => (v == null || v === '' ? '' : identifier(v))),
      roleKey: field('role_key'),
      moduleKey: field('module_key'),
      confirmedModelSha: field('confirmed_model_sha'),
      confirmedModuleRevision: integer('confirmed_module_revision'),
    },
  },
}
