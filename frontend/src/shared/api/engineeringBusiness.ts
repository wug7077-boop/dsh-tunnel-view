import {
  businessTypeKey, type BusinessBindingInput, type BusinessCatalogType, type BusinessCreateInput, type BusinessDeleteReceipt,
  type BusinessInstance, type BusinessInstanceSummary, type BusinessInstanceUpdate, type BusinessTypeRef, type BusinessWriteReceipt,
  type EngineeringAssemblyChange, type EngineeringBusinessSummary, type EngineeringObjectRef, type EngineeringSpaceKind,
  type PlacementBusinessTypeInput,
} from '../../../../src/engineering-objects-contract'
import { apiClient, resolveApiUrl } from './client'

const prefix = '/business-objects'
const instance = (id: string) => prefix + '/' + encodeURIComponent(id)
const objectId = (object: EngineeringObjectRef) => object.kind + ':' + object.id

export const engineeringBusinessApi = {
  async summaries(refs: EngineeringObjectRef[]) {
    const batches: Array<Promise<{ data: EngineeringBusinessSummary[] }>> = []
    for (let start = 0; start < refs.length; start += 200) {
      const query = new URLSearchParams(refs.slice(start, start + 200).map(ref => ['ref', objectId(ref)]))
      batches.push(apiClient.get<{ data: EngineeringBusinessSummary[] }>(prefix + '/bindings?' + query))
    }
    return (await Promise.all(batches)).flatMap(response => response.data)
  },
  async list(filter?: BusinessTypeRef | EngineeringSpaceKind) {
    const params = typeof filter === 'string' ? { spaceKind: filter } : filter ? { type: businessTypeKey(filter) } : undefined
    return (await apiClient.get<{ data: BusinessInstanceSummary[] }>(prefix, { params })).data
  },
  async types(signal?: AbortSignal) {
    return (await apiClient.get<{ data: BusinessCatalogType[] }>(prefix + '/types', { signal })).data
  },
  async addType(name: string) {
    return (await apiClient.post<{ data: BusinessCatalogType }>(prefix + '/types', { name })).data
  },
  async setPlacementType(id: number, input: PlacementBusinessTypeInput) {
    return (await apiClient.put<{ data: { id: number; revision: number } }>(prefix + '/placements/' + id + '/type', input)).data
  },
  async get(id: string) {
    return (await apiClient.get<{ data: BusinessInstance }>(instance(id))).data
  },
  async create(input: BusinessCreateInput) {
    return (await apiClient.post<{ data: BusinessWriteReceipt }>(prefix, input)).data
  },
  async bind(id: string, input: BusinessBindingInput) {
    return (await apiClient.put<{ data: BusinessWriteReceipt }>(instance(id) + '/binding', input)).data
  },
  async update(id: string, input: BusinessInstanceUpdate) {
    return (await apiClient.patch<{ data: BusinessWriteReceipt }>(instance(id), input)).data
  },
  async remove(id: string, expectRevision: number) {
    return (await apiClient.delete<{ data: BusinessDeleteReceipt }>(instance(id), { data: { expectRevision } })).data
  },
}

export interface EngineeringAssemblySubscription {
  onChange: (change: EngineeringAssemblyChange) => void
  /** 断线重连成功：需要全量补读；首次连接不触发，避免重复全量刷新。 */
  onReconnect?: () => void
  /** 实时连接状态；error 时给出连接中断弱提示，重连成功后恢复。 */
  onStatus?: (status: 'connected' | 'disconnected') => void
}

export function subscribeEngineeringAssembly(handlers: EngineeringAssemblySubscription) {
  const stream = new EventSource(resolveApiUrl('/api' + prefix + '/events'))
  let seen = false
  stream.addEventListener('open', () => {
    if (seen) handlers.onReconnect?.()
    seen = true
    handlers.onStatus?.('connected')
  })
  stream.addEventListener('error', () => {
    seen = true
    handlers.onStatus?.('disconnected')
  })
  stream.addEventListener('change', event => {
    const { data } = JSON.parse(event.data) as { data: EngineeringAssemblyChange }
    handlers.onChange(data)
  })
  return () => stream.close()
}
