import type { EngineeringObjectRef } from '../../../../src/engineering-objects-contract'

export const engineeringObjectKey = (ref: EngineeringObjectRef) => ref.kind + ':' + ref.id

export function assemblyObjectHref(ref: EngineeringObjectRef) {
  return '/twin/assembly-management#/assembly-management?object=' + engineeringObjectKey(ref)
}

export function spaceManagementHref(ref: EngineeringObjectRef) {
  const base = '/twin/tags#/tags?'
  if (ref.kind === 'placement') return base + 'placement=' + ref.id + '&edit=1'
  return base + 'space=' + ref.id + '&view=' + (ref.kind === 'segment' ? 'placements' : 'children')
}
