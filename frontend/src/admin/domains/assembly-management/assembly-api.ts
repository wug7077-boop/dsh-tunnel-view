import { isAxiosError } from 'axios'
import { queryOptions, skipToken } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
import { spaceApi } from '@shared/api/spaceApi'
import type {
  BusinessTypeRef, BusinessTypeSummary, EngineeringObject, EngineeringObjectDetail, EngineeringObjectRef,
  EngineeringPlacementObject, EngineeringSpaceKind, EngineeringSpaceObject, PlacementOwnership,
} from '../../../../../src/engineering-objects-contract'

const prefix = '/engineering-objects'
export const assemblyKey = ['engineering-assembly'] as const
export const businessKey = ['engineering-business'] as const

export const objectId = (ref: EngineeringObjectRef) => ref.kind + ':' + ref.id
const address = (ref: EngineeringObjectRef) => prefix + '/' + ref.kind + '/' + ref.id
const read = async <T>(url: string) => (await apiClient.get<{ data: T }>(url)).data

export const assemblyQueries = {
  roots: queryOptions({ queryKey: [...assemblyKey, 'roots'], queryFn: () => read<EngineeringSpaceObject[]>(prefix) }),
  pending: queryOptions({
    queryKey: [...assemblyKey, 'pending'],
    queryFn: () => read<EngineeringPlacementObject[]>(prefix + '/pending'),
  }),
  detail: (ref: EngineeringObjectRef | undefined) => queryOptions({
    queryKey: [...assemblyKey, 'detail', ref],
    queryFn: ref ? () => read<EngineeringObjectDetail>(address(ref)) : skipToken,
  }),
  members: (ref: EngineeringObjectRef | undefined) => queryOptions({
    queryKey: [...assemblyKey, 'members', ref],
    queryFn: ref ? () => read<EngineeringObject[]>(address(ref) + '/members') : skipToken,
  }),
  expanded: (ref: EngineeringObjectRef | undefined) => queryOptions({
    queryKey: [...assemblyKey, 'expanded', ref],
    queryFn: ref ? () => read<EngineeringPlacementObject[]>(address(ref) + '/placements') : skipToken,
  }),
  positioning: (row: EngineeringPlacementObject) => queryOptions({
    queryKey: ['assembly-positioning', row.ref.id, row.revision],
    queryFn: async () => (await spaceApi.placement(row.ref.id)).data.positioning,
    enabled: row.ownership.status === 'assigned',
  }),
}

export const businessQueries = {
  summaries: (refs: EngineeringObjectRef[]) => queryOptions({
    queryKey: [...businessKey, 'summaries', refs],
    queryFn: refs.length ? () => engineeringBusinessApi.summaries(refs) : skipToken,
  }),
  summary: (ref: EngineeringObjectRef) => queryOptions({
    queryKey: [...businessKey, 'summary', ref],
    queryFn: async () => (await engineeringBusinessApi.summaries([ref]))[0] ?? null,
  }),
  types: queryOptions({ queryKey: [...businessKey, 'types'], queryFn: engineeringBusinessApi.types }),
  list: (filter?: BusinessTypeRef | EngineeringSpaceKind) => queryOptions({
    queryKey: [...businessKey, 'list', filter],
    queryFn: () => engineeringBusinessApi.list(filter),
  }),
  detail: (id: string | undefined) => queryOptions({
    queryKey: [...businessKey, 'detail', id],
    queryFn: id ? () => engineeringBusinessApi.get(id) : skipToken,
  }),
}

export const assemblyTypeName = { tunnel: '单体', line: '线路', segment: '段', placement: '摆放实例' }

export function businessTypeName(type: BusinessTypeSummary | null) {
  return type ? type.name ?? '名称缺失' : '待定型'
}

export function requestMessage(error: unknown) {
  if (isAxiosError(error)) return error.response?.data?.message || '无法访问装配接口，请检查连接后重试。'
  return error instanceof Error ? error.message : '无法完成装配操作，请重试。'
}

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

export function placementType(row: EngineeringPlacementObject) {
  const type = row.businessType
  if (type.kind === 'ordinary-model') return '普通模型'
  return '元模型 · ' + (type.name ?? '名称缺失') + '（#' + type.metaModelId + '）'
}
