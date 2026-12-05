import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { apiClient, resolveApiUrl } from '../api/client'
import { PhysicalDictionariesProvider, usePhysicalDictionaries } from './dictionaries'
import type {
  CatalogDevice,
  CatalogPoint,
  DriverMessage,
  PhysicalAddress,
  PointDefinition,
  RawState,
  SourceRecord,
} from '../../../../src/data-sources-contract'
import { mergeRaw, rawSnapshot } from './raw-state'
import './workbench.css'

export type Source = SourceRecord & {
  online: boolean
  driverAvailable: boolean
  deviceCount: number
  pointCount: number
}
export const kinds = { simulator: '模拟源', gateway: '平台网关源' }
export function nameWithKey(name: string | undefined, key: string) {
  return name && name !== key ? `${name} (${key})` : key
}
export function message(e: unknown) {
  return isAxiosError(e)
    ? [e.response?.status, e.response?.data?.message ?? e.message].join(' · ')
    : String(e instanceof Error ? e.message : e)
}
export function mount(id: string, page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  createRoot(document.getElementById(id)!).render(
    <QueryClientProvider client={client}>
      <PhysicalDictionariesProvider>{page}</PhysicalDictionariesProvider>
    </QueryClientProvider>,
  )
}
export const queryString = (values: Record<string, string>) => '?' + new URLSearchParams(values)
export function useRows<T>(path: string, enabled = true, refreshMs: number | false = false) {
  return useQuery({
    queryKey: ['physical', path],
    enabled,
    refetchInterval: refreshMs,
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }) => (await apiClient.get<{ data: T[] }>(path, { signal })).data,
  })
}
export function usePhysicalCatalog(address?: PhysicalAddress) {
  const source = { driverKind: address?.driverKind ?? '', sourceId: address?.sourceId ?? '' }
  const devices = useRows<CatalogDevice>('/data-sources/devices' + queryString(source), !!address)
  const points = useRows<CatalogPoint>(
    '/data-sources/points' + queryString({ ...source, externalDeviceKey: address?.externalDeviceKey ?? '' }),
    !!address,
  )
  const device = devices.data?.find((d) => d.externalDeviceKey === address?.externalDeviceKey)
  return { devices, device, points }
}
export async function mutate(path: string, method: 'put' | 'post' | 'delete', data: object) {
  return (await (method === 'delete' ? apiClient.delete(path, { data }) : apiClient[method](path, data))).data
}
export function useEvents(path: string, handlers: Record<string, (data: any) => void>) {
  const current = useRef(handlers)
  current.current = handlers
  const [error, setError] = useState('')
  useEffect(() => {
    setError('')
    if (!path) return
    const stream = new EventSource(resolveApiUrl('/api' + path))
    for (const key of Object.keys(current.current))
      stream.addEventListener(key, (event) =>
        current.current[key]?.(JSON.parse((event as MessageEvent).data)),
      )
    stream.onopen = () => setError('')
    stream.onerror = () => setError('实时连接中断，正在重连')
    return () => stream.close()
  }, [path])
  return error
}
export function useRaw(source?: { driverKind: string; sourceId: string }, reload?: () => void) {
  const [states, set] = useState<Record<string, RawState>>({})
  const path = source
    ? '/data-sources/stream' + queryString({ driverKind: source.driverKind, sourceId: source.sourceId })
    : ''
  useEffect(() => set({}), [path])
  const error = useEvents(path, {
    snapshot: (rows: RawState[]) => set(rawSnapshot(rows)),
    reset: () => {
      set({})
      reload?.()
    },
    directory: () => reload?.(),
    sample: ({ message: m }: { message: DriverMessage }) => {
      if (source) set(prev => mergeRaw(prev, source, m))
    },
  })
  return { states: states as Record<string, RawState>, error }
}
export function Badge({ online }: { online: boolean }) {
  return <span className={'badge ' + (online ? 'online' : 'offline')}>{online ? '在线' : '离线'}</span>
}
export function QualityBadge({ quality }: { quality?: PointDefinition['quality'] }) {
  const { qualityLabel } = usePhysicalDictionaries()
  return quality ? <span className={'badge quality-' + quality}>{qualityLabel(quality)}</span> : <>—</>
}
export function PhysicalName({ name, identifier }: { name: string; identifier: string }) {
  return (
    <>
      <strong>{name}</strong>
      {name !== identifier && <> <code className="identifier">{identifier}</code></>}
    </>
  )
}
export function Section({
  title,
  aside,
  children,
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="panel">
      <div className="section">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  )
}
export function Modal({
  title,
  close,
  submit,
  children,
}: {
  title: string
  close: () => void
  submit: (data: FormData) => Promise<void>
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
    >
      <h2>{title}</h2>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (busy) return
          setBusy(true)
          setError('')
          try {
            await submit(new FormData(e.currentTarget))
            close()
          } catch (err) {
            setError(message(err))
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="fields">{children}</div>
        <p role="alert">{error}</p>
        <div className="row">
          <button type="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="primary" disabled={busy}>
            保存
          </button>
        </div>
      </form>
    </dialog>
  )
}
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
    </label>
  )
}
