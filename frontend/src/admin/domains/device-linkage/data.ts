import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { apiClient, resolveApiUrl } from '@shared/api/client'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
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
import { listInventoryEntries } from './inventory'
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
  fields?: Array<import('../../../../../src/device-binding-rules').BusinessPoint & {value: string|number|boolean|null;quality:string}>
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
      rows = new Map<string, Live>()
    let stream: EventSource | undefined,
      boot = '',
      seq = -1,
      receivedStream = false,
      timer: ReturnType<typeof setTimeout> | undefined,
      delay = 5000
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
    // 插件停用期间本页接口已移除；工作台菜单只在插件装配期间列出本页，探测它不会打出错误响应。
    const online = async () => {
      const menu = await get<string>(
        '/workspace-navigation?path=' + encodeURIComponent('/twin/device-linkage'),
        abort.signal,
      )
      return menu.includes('href="/twin/device-linkage"')
    }
    // 服务端结束订阅后按 5s → 15s 低频探测，插件恢复在线即重新订阅。
    function probe() {
      clearTimeout(timer)
      timer = setTimeout(async () => {
        delay = 15000
        const back = await online().catch(() => false)
        if (abort.signal.aborted) return
        if (back) connect()
        else probe()
      }, delay)
    }
    function offline(interrupted = false) {
      delay = 5000
      rows.clear()
      commit(interrupted ? '连接中断，正在重连' : '设备联动已停用')
      probe()
    }
    // 服务端结束订阅后先确认本页仍在线再重连：停用插件时驱动注销同样广播 reset，
    // 直接重连会打到已移除的接口。
    async function reconnect(refresh: boolean) {
      const back = await online().catch(() => undefined)
      if (abort.signal.aborted) return
      if (back) {
        if (refresh) void client.invalidateQueries({ queryKey: ['linkage'] })
        connect()
      } else offline(back === undefined)
    }
    function connect() {
      clearTimeout(timer)
      stream?.close()
      const opened = new EventSource(resolveApiUrl('/api' + base + 'stream?' + scope))
      stream = opened
      for (const type of ['snapshot', 'patch', 'removed'])
        opened.addEventListener(type, (event) => {
          receivedStream = true
          accept(JSON.parse((event as MessageEvent).data), type)
        })
      opened.addEventListener('reset', () => {
        // 配置变更是服务端主动断开：保留现有读数，确认在线后立即重连，不按网络中断提示。
        receivedStream = true
        boot = ''
        seq = -1
        stream = undefined
        opened.close()
        void reconnect(scope === 'view=summary')
      })
      opened.addEventListener('disabled', () => {
        receivedStream = true
        // 服务器已结束响应，主动关闭可避免浏览器按 3s 自动重连到已移除的接口。
        stream = undefined
        opened.close()
        offline()
      })
      opened.onerror = () => {
        if (stream !== opened) return
        commit('连接中断，正在重连')
        // 非 200 响应后浏览器不再自行重连，转入低频探测。
        if (opened.readyState === EventSource.CLOSED) {
          delay = 5000
          probe()
        }
      }
      get<Frame>(base + 'snapshot?' + scope, abort.signal)
        .then((frame) => {
          if (!receivedStream) accept(frame, 'snapshot')
        })
        .catch((e) => {
          if (!receivedStream) commit(errorText(e))
        })
    }
    connect()
    return () => {
      abort.abort()
      stream?.close()
      clearTimeout(timer)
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
  return listInventoryEntries(records, signal, async (id) => {
    try {
      return await get<EngineeringObjectDetail>('/engineering-objects/placement/' + id, signal)
    } catch (e) {
      if (!isAxiosError(e) || e.response?.status !== 404) throw e
    }
  })
}
export function useDirectory() {
  // Keep HTTP/1.1 connections available for the formal board and assembly detail
  // when operators open all three. Only hot summary/detail views need SSE.
  const directory = useQuery({
    queryKey: ['linkage', 'directory'],
    queryFn: ({ signal }) => list(signal),
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
  })
  const settings = useQuery({ queryKey: ['linkage', 'config'], queryFn: ({ signal }) => config(signal) })
  return { directory, settings }
}
