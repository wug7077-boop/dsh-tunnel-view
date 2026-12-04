import {
  businessTypeKey, type BusinessBindingInput, type BusinessCatalogType, type BusinessCreateInput, type BusinessInstance,
  type BusinessInstanceSummary, type BusinessInstanceUpdate, type BusinessTypeRef, type BusinessWriteReceipt,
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
}

export function subscribeEngineeringAssembly(
  onChange: (change: EngineeringAssemblyChange) => void, onConnect: () => void,
) {
  const stream = new EventSource(resolveApiUrl('/api' + prefix + '/events'))
  stream.addEventListener('open', onConnect)
  stream.addEventListener('change', event => {
    const { data } = JSON.parse(event.data) as { data: EngineeringAssemblyChange }
    onChange(data)
  })
  return () => stream.close()
}
