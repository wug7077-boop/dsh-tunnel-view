import type { ModuleSnapshot } from '../../scene-assets-contract.js'
import type { ProfileKey, VisualRule, DeviceRoleMap, DeviceBinding } from '../../device-runtime-contract.js'

export const lamps = ['Front_Arrow', 'Front_Cross', 'Back_Arrow', 'Back_Cross']
export interface Plan {
  rule: VisualRule
  roles: Record<string, string[]>
  frozen: boolean
  diagnostics: Record<string, string>
  sha256: string | null
}
export function resolvePlan(
  profile: ProfileKey,
  model: ModuleSnapshot | undefined,
  maps: DeviceRoleMap[],
  overrides: DeviceBinding['roleOverrides'],
  actionRoles?: string[],
): Plan {
  const published = model?.published,
    diagnostics: Record<string, string> = {},
    roles: Record<string, string[]> = {}
  const rule: VisualRule = { meshPaths: [] }
  if (!published)
    return { rule, roles, frozen: true, diagnostics: { model: '已发布模型或资产服务不可验证' }, sha256: null }
  const paths = [...new Set(published.primitives.map((p) => p.meshPath))]
  const roleNames = actionRoles ? [...new Set(actionRoles)] : profile === 'jet_fan' ? ['rotor'] : lamps
  const used = new Map<string, string>()
  for (const role of roleNames) {
    const mapping = maps.find((m) => m.roleKey === role),
      override = overrides?.[role]
    const moduleKey = override?.moduleKey ?? mapping?.moduleKey
    const module = model!.modules.find((m) => m.moduleKey === moduleKey)
    let selected: string[]
    if (moduleKey) {
      selected = module?.meshPaths ?? []
      const confirmation =
        override?.confirmation ??
        (mapping && {
          moduleKey: mapping.moduleKey,
          sha256: mapping.confirmedModelSha,
          moduleRevision: mapping.confirmedModuleRevision,
        })
      if (
        !module ||
        confirmation?.moduleKey !== moduleKey ||
        confirmation.sha256 !== published.sha256 ||
        confirmation.moduleRevision !== module.revision ||
        module.resourceVersionId !== published.versionId
      )
        diagnostics[role] = '请重新确认所选模块、模型摘要和模块修订'
      if (!selected.length || selected.some((path) => !paths.includes(path))) diagnostics[role] = '模块网格路径缺失'
    } else if (actionRoles) {
      selected = []
      diagnostics[role] = '动作角色尚未确认模型模块映射'
    } else
      selected = paths.filter((path) =>
        role === 'rotor'
          ? /rotor|impeller|blade|leaf|叶轮|叶片/i.test(path)
          : path.toLowerCase().includes(role.toLowerCase()),
      )
    if (actionRoles && !selected.length) diagnostics[role] ??= '动作模块缺失'
    if (role === 'rotor' && !selected.length && paths.length > 1) diagnostics[role] = '无法确定叶轮模块'
    roles[role] = selected
    for (const p of published.primitives.filter((p) => selected.includes(p.meshPath))) {
      const triple = [p.gltfNodeIndex, p.gltfMeshIndex, p.primitiveIndex]
      if (triple.some((index) => !Number.isSafeInteger(index) || index < 0)) diagnostics[role] = '原始图元不可验证'
      const key = triple.join('/')
      const other = used.get(key)
      if (other && other !== role) diagnostics[other] = diagnostics[role] = '动作角色重叠'
      used.set(key, role)
    }
    if (role === 'rotor')
      Object.assign(rule, {
        meshPaths: selected,
        pivot: override?.pivot ?? module?.pivot ?? undefined,
        axis: override?.axis ?? module?.axis ?? undefined,
      })
  }
  if (
    !actionRoles &&
    profile === 'lane_indicator' &&
    (maps.length || Object.keys(overrides ?? {}).length || Object.values(roles).some((p) => p.length))
  ) {
    for (const role of lamps) if (!roles[role].length) diagnostics[role] = '四灯面不完整'
  }
  return { rule, roles, frozen: Boolean(Object.keys(diagnostics).length), diagnostics, sha256: published.sha256 }
}
