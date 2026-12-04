import type { EngineeringObjectRef, PlacementOwnership } from '../../../../src/engineering-objects-contract'

export const engineeringObjectKey = (ref: EngineeringObjectRef) => ref.kind + ':' + ref.id

/** 只接受站内 `/twin/` 相对路径，拒绝协议、主机和反斜杠，防止开放重定向。 */
export function safeReturnTo(value: string | null | undefined) {
  if (!value || !value.startsWith('/twin/') || value.includes('\\')) return undefined
  return value
}

/** 当前页面的完整站内路径（含 HashRouter 的查询串），供跨页 returnTo 使用。 */
export function currentTwinPath() {
  if (typeof window === 'undefined') return undefined
  const path = window.location.pathname + window.location.search + window.location.hash
  return safeReturnTo(path)
}

function withReturnTo(href: string, returnTo?: string) {
  const safe = safeReturnTo(returnTo)
  if (!safe) return href
  return href + (href.includes('?') ? '&' : '?') + 'returnTo=' + encodeURIComponent(safe)
}

export function assemblyObjectHref(ref: EngineeringObjectRef, returnTo?: string) {
  return withReturnTo('/twin/assembly-management#/assembly-management?object=' + engineeringObjectKey(ref), returnTo)
}

export function spaceManagementHref(ref: EngineeringObjectRef, returnTo?: string) {
  const base = '/twin/tags#/tags?'
  const href = ref.kind === 'placement'
    ? base + 'placement=' + ref.id + '&edit=1'
    : base + 'space=' + ref.id + '&view=' + (ref.kind === 'segment' ? 'placements' : 'children')
  return withReturnTo(href, returnTo)
}

/** 待归属原因的中文说明；装配管理与空间管理共用同一口径。 */
const pendingReason = {
  unassigned: '尚未分配工程段',
  'missing-space': '原归属空间不存在',
  'not-segment': '原归属空间不是工程段',
  'invalid-hierarchy': '原归属缺少有效的单体和线路',
  'segment-outside-layout': '原归属段不在生效段序中',
}

export function ownershipProblem(ownership: PlacementOwnership) {
  if (ownership.status === 'assigned') return ''
  const source = ownership.storedSpaceId === null ? '' : '（原空间 #' + ownership.storedSpaceId + '）'
  return pendingReason[ownership.reason] + source
}
