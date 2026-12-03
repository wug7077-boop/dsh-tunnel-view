import { apiClient } from './client'
import { isBusinessCard } from '../../../../src/business-detail-contract'

export async function readBusinessCards(businessId: string, signal: AbortSignal) {
  const cards: unknown = (
    await apiClient.get<{ data: unknown }>('/business-detail-contributions', {
      params: { businessId },
      signal,
    })
  ).data
  return Array.isArray(cards) ? cards.filter(isBusinessCard) : []
}
