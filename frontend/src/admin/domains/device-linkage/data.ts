import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { apiClient, resolveApiUrl } from '@shared/api/client'
import { engineeringBusinessApi, subscribeEngineeringAssembly } from '@shared/api/engineeringBusiness'
import type {
  BusinessInstanceSummary,
  EngineeringObjectDetail,
  EngineeringPlacementObject,
} from '../../../../../src/engineering-objects-contract'
import type {
  DeviceBinding,
  DeviceEndpoint,
  LogicalDevice,
  DeviceRoleMap,
  Point,
  ProfileKey,
  DriverKind,
  VisualRule,
} from '../../../../../src/device-runtime-contract'
import { stateLabels } from '../../../../../src/device-state-rules'

export const base = '/device-runtime/'
export async function get<T>(url: string, signal?: AbortSignal) {
  return (await apiClient.get<{ data: T }>(url, { signal })).data
}
export const profileNames = { jet_fan: '射流风机', lane_indicator: '车道指示器' }
export const sourceNames = { simulator: '模拟端点', gateway: '平台网关端点' }
export const label = (state?: string) => (state ? (stateLabels[state] ?? state) : '等待采样')
export function errorText(e: unknown) {
  if (isAxiosError(e))
    return (e.response?.status === 409 ? '409 冲突 · ' : '') + (e.response?.data?.message ?? e.message)
  return e instanceof Error ? e.message : '读取失败'
}
export type Config = {
  devices: LogicalDevice[]
  endpoints: DeviceEndpoint[]
  bindings: DeviceBinding[]
  roles: DeviceRoleMap[]
}
export interface Live {
  id: string
  businessInstanceId: string
  state: string
  profileKey: ProfileKey
  diagnostic: string
  deviceId: string
  sourceMode: DriverKind
  externalDeviceKey: string
  activeEndpointId: string
  sourceInstanceId: string
  fingerprint: string
  quality: string
  sampleAt: number | null
  asOf: number
  placementId: number | null
  formalScene: string
  plan: {
    roles: Record<string, string[]>
    rule: VisualRule
    frozen: boolean
    sha256: string | null
    diagnostics: Record<string, string>
  }
  logicalPoints?: Record<string, Point | null>
  pointMap?: Record<string, string>
}
interface Frame {
  bootId: string
  seq: number
  states: Live[]
}
export function useProjection(scope: string) {
  const client = useQueryClient()
  const [view, setView] = useState({ scope: '', rows: [] as Live[], error: '' })
  useEffect(() => {
    if (!scope) return
    const abort = new AbortController(),
      stream = new EventSource(resolveApiUrl('/api' + base + 'stream?' + scope))
    let boot = '',
      seq = -1,
      receivedStream = false
    const rows = new Map<string, Live>()
    const commit = (error = '') => {
      if (!abort.signal.aborted) setView({ scope, rows: [...rows.values()], error })
    }
    const accept = (frame: Frame, type: string) => {
      if (type === 'snapshot') {
        if (boot === frame.bootId && frame.seq < seq) return
        rows.clear()
        boot = frame.bootId
      } else if (boot !== frame.bootId || frame.seq <= seq) return
      seq = frame.seq
      for (const row of frame.states) {
        if (type === 'removed') rows.delete(row.id)
        else rows.set(row.id, row)
      }
      commit()
    }
    for (const type of ['snapshot', 'patch', 'removed'])
      stream.addEventListener(type, (event) => {
        receivedStream = true
        accept(JSON.parse((event as MessageEvent).data), type)
      })
    stream.addEventListener('reset', () => {
      rows.clear()
      boot = ''
      seq = -1
      receivedStream = true
      commit('配置已变更，等待新快照')
      if (scope === 'view=summary') void client.invalidateQueries({ queryKey: ['linkage', 'config'] })
    })
    stream.addEventListener('disabled', () => {
      stream.close()
      rows.clear()
      receivedStream = true
      commit('设备联动已停用')
    })
    stream.onerror = () => commit('连接中断，正在重连')
    get<Frame>(base + 'snapshot?' + scope, abort.signal)
      .then((frame) => {
        if (!receivedStream) accept(frame, 'snapshot')
      })
      .catch((e) => {
        if (!receivedStream) commit(errorText(e))
      })
    return () => {
      abort.abort()
      stream.close()
    }
  }, [scope, client])
  return view.scope === scope ? view : { rows: [] as Live[], error: '' }
}
async function config(signal: AbortSignal): Promise<Config> {
  const [devices, endpoints, bindings, roles] = await Promise.all([
    get<LogicalDevice[]>(base + 'devices', signal),
    get<DeviceEndpoint[]>(base + 'endpoints', signal),
    get<DeviceBinding[]>(base + 'bindings', signal),
    get<DeviceRoleMap[]>(base + 'role-maps', signal),
  ])
  return { devices, endpoints, bindings, roles }
}
export interface Entry {
  instance: Pick<BusinessInstanceSummary, 'id' | 'name' | 'binding'> &
    Partial<Pick<BusinessInstanceSummary, 'businessType'>>
  path: string
  line: string
  placement?: EngineeringPlacementObject
}
async function list(signal: AbortSignal): Promise<Entry[]> {
  const records = (await engineeringBusinessApi.list()).filter((r) => r.businessType.kind !== 'space')
  const entries: Entry[] = new Array(records.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(8, records.length) }, async () => {
      while (next < records.length) {
        signal.throwIfAborted()
        const i = next++,
          instance = records[i],
          ref = instance.binding?.object
        let detail: EngineeringObjectDetail | undefined
        if (ref?.kind === 'placement')
          try {
            detail = await get('/engineering-objects/placement/' + ref.id, signal)
          } catch (e) {
            if (!isAxiosError(e) || e.response?.status !== 404) throw e
          }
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
export function useDirectory() {
  const client = useQueryClient()
  const directory = useQuery({ queryKey: ['linkage', 'directory'], queryFn: ({ signal }) => list(signal) })
  const settings = useQuery({ queryKey: ['linkage', 'config'], queryFn: ({ signal }) => config(signal) })
  useEffect(() => {
    const refresh = () => {
      void client.invalidateQueries({ queryKey: ['linkage'] })
    }
    return subscribeEngineeringAssembly(refresh, refresh)
  }, [client])
  return { directory, settings }
}
