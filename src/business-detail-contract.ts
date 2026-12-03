export const businessDetailService = 'tunnelBusinessDetailContributions'
export interface BusinessStatusCard {
  title: string
  badge: string
  badgeLabel?: string
  tone?: 'neutral' | 'success' | 'warning' | 'danger'
  linkLabel?: string
  asOf: number
  fields: { label: string; value: string }[]
  href: string
}
export function isBusinessCard(value: unknown): value is BusinessStatusCard {
  if (!value || typeof value !== 'object') return false
  const card = value as Partial<BusinessStatusCard>
  return typeof card.title === 'string' && typeof card.badge === 'string' && typeof card.href === 'string' &&
    [card.badgeLabel, card.linkLabel].every(text => text === undefined || typeof text === 'string') &&
    (card.tone === undefined || ['neutral', 'success', 'warning', 'danger'].includes(card.tone)) &&
    typeof card.asOf === 'number' && Number.isFinite(new Date(card.asOf).getTime()) &&
    Array.isArray(card.fields) && card.fields.every(field =>
      field && typeof field.label === 'string' && typeof field.value === 'string')
}

export interface BusinessDetailProvider {
  key: string
  title: string
  snapshot(businessId: string): Promise<BusinessStatusCard | null> | BusinessStatusCard | null
}
export interface BusinessDetailRegistry {
  register(provider: BusinessDetailProvider): () => void
  discover(): { key: string; title: string }[]
  snapshot(id: string): Promise<BusinessStatusCard[]>
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelBusinessDetailContributions: BusinessDetailRegistry
  }
}
