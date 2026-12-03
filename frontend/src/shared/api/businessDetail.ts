import { apiClient } from './client'
import type { BusinessStatusCard } from '../../../../src/business-detail-contract'

export async function readBusinessCards(businessId: string, signal: AbortSignal) {
  return (
    await apiClient.get<{ data: BusinessStatusCard[] }>('/business-detail-contributions', {
      params: { businessId },
      signal,
    })
  ).data
}
