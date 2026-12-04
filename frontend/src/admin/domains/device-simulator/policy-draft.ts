export type Scenario = { receipt: string; acceptanceDelayMs: number; delayMs: number }
export type PolicyDraft = { revision: number; base: Scenario; draft: Scenario; paused?: boolean }

export function samePolicy(a: Scenario, b: Scenario) {
  return a.receipt === b.receipt && a.acceptanceDelayMs === b.acceptanceDelayMs && a.delayMs === b.delayMs
}

export function reconcilePolicy(
  edit: PolicyDraft | null,
  source: { enabled: boolean; revision: number; scenario: Scenario },
) {
  if (!edit) return null
  if (!source.enabled) return edit.paused ? edit : { ...edit, paused: true }
  if (!edit.paused) return edit
  // A pause/resume advances the source revision. Rebase only when the editable policy still matches.
  return samePolicy(edit.base, source.scenario)
    ? { ...edit, revision: source.revision, base: source.scenario, paused: false }
    : { ...edit, paused: false }
}
