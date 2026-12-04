export type Scenario = {
  receipt: string
  acceptanceDelayMs: number
  delayMs: number
  gatewayAcceptance?: boolean
}
export type PolicyDraft = { revision: number; base: Scenario; draft: Scenario }
type PolicySource = { enabled: boolean; revision: number; scenario: Scenario }

export function samePolicy(a: Scenario, b: Scenario) {
  return (
    a.receipt === b.receipt &&
    a.acceptanceDelayMs === b.acceptanceDelayMs &&
    a.delayMs === b.delayMs &&
    (a.gatewayAcceptance ?? true) === (b.gatewayAcceptance ?? true)
  )
}

export function reconcilePolicy(edit: PolicyDraft | null, source: PolicySource) {
  if (!edit || !source.enabled || source.revision <= edit.revision || !samePolicy(edit.base, source.scenario))
    return edit
  return { ...edit, revision: source.revision, base: source.scenario }
}

export function policySaveRevision(edit: PolicyDraft | null, source: PolicySource, overwrite = false) {
  if (!source.enabled || (!overwrite && edit && edit.revision !== source.revision)) return null
  return source.revision
}
