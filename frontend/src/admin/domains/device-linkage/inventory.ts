import type { BusinessInstanceSummary, EngineeringObjectDetail } from '../../../../../src/engineering-objects-contract'
import type { Config, Entry, Live } from './data'

export function inventoryLookup(bindings: Config['bindings'], states: Live[]) {
  const selected = new Map<string, Config['bindings'][number]>()
  for (const binding of bindings) {
    const current = selected.get(binding.businessId)
    if (!current || (!current.enabled && binding.enabled)) selected.set(binding.businessId, binding)
  }
  const projections = new Map(states.map(state => [state.id, state]))
  return (businessId: string) => {
    const binding = selected.get(businessId)
    return { binding, live: binding && projections.get(binding.id) }
  }
}

export async function listInventoryEntries(
  records: BusinessInstanceSummary[], signal: AbortSignal,
  readPlacement: (id: number) => Promise<EngineeringObjectDetail | undefined>,
): Promise<Entry[]> {
  const entries: Entry[] = new Array(records.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(8, records.length) }, async () => {
      while (next < records.length) {
        signal.throwIfAborted()
        const i = next++,
          instance = records[i],
          ref = instance.binding?.object
        const detail = instance.binding?.status === 'bound' && ref?.kind === 'placement'
          ? await readPlacement(ref.id)
          : undefined
        const placement = detail && 'modelId' in detail.object ? detail.object : undefined
        entries[i] = {
          instance,
          placement,
          line: detail?.ancestors.find((a) => a.ref.kind === 'line')?.name ?? '',
          path: detail
            ? [
                ...detail.ancestors.map((a) => a.name),
                detail.object.name,
                placement?.anchor?.kind === 'chainage'
                  ? 'K' +
                    Math.floor(placement.anchor.metres / 1000) +
                    '+' +
                    String(placement.anchor.metres % 1000).padStart(3, '0')
                  : '',
              ]
                .filter(Boolean)
                .join(' / ')
            : instance.binding?.objectName || '尚未装配',
        }
      }
    }),
  )
  return entries
}
