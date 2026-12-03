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
