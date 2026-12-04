import PairingEditor from './PairingEditor'
import type { Pairing } from '../../../../../src/device-binding-rules'
import type { CatalogDevice } from '../../../../../src/data-sources-contract'
import { queryString, useRows } from '@shared/physical/workbench'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
import { businessTypeKey } from '../../../../../src/engineering-objects-contract'
import type { DeviceBinding, DeviceEndpoint, LogicalDevice } from '../../../../../src/device-runtime-contract'
import { base, errorText, get, profileNames, sourceNames, type Config, type Entry } from './data'

const json = (value: unknown) => JSON.stringify(value, null, 2)
const object = (value: string) => {
  const result = JSON.parse(value)
  if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error('映射须为 JSON 对象。')
  return result
}
export { json, object }
function write(table: string, row: object, revision: number) {
  return apiClient.put(base + table, { ...row, expectRevision: revision })
}
export function BindingEditor({
  entry,
  config,
  binding,
  refresh,
}: {
  entry: Entry
  config: Config
  binding?: DeviceBinding
  refresh: () => Promise<unknown>
}) {
  const [initial, setInitial] = useState(binding)
  const [device, setDevice] = useState(binding?.deviceId ?? '')
  const [endpoint, setEndpoint] = useState(binding?.activeEndpointId ?? '')
  const [edit, setEdit] = useState(''),
    [message, setMessage] = useState(''),
    [pending, setPending] = useState(false)
  const [server, setServer] = useState<DeviceBinding | null | undefined>()
  const devices = config.devices,
    endpoints = config.endpoints.filter((e) => e.deviceId === device)
  const [draft, setDraft] = useState<{ endpoint: string; pairs: Pairing }>()
  const selected = endpoints.find((e) => e.id === endpoint)
  async function save(remove = false) {
    if (pending) return
    if (remove) {
      const ok = window.confirm(
        `确认解除「${entry.instance.name}」与逻辑设备「${initial?.deviceId ?? device}」的实时联动绑定吗？解除后将停止该设备的实时遥测与 3D 联动驱动。`,
      )
      if (!ok) return
    }
    setPending(true)
    try {
      if (remove)
        await apiClient.delete(base + 'bindings', {
          data: { id: initial.id, expectRevision: initial.revision },
        })
      else {
        if (!entry.instance.businessType || !entry.placement || entry.instance.binding?.status !== 'bound')
          throw new Error('请先在装配管理中绑定有效摆放。')
        const { data } = await write(
          'bindings',
          {
            id: initial?.id ?? crypto.randomUUID(),
            businessId: entry.instance.id,
            expectedPlacementId: entry.placement.ref.id,
            expectedTypeKey: businessTypeKey(entry.instance.businessType),
            deviceId: device,
            activeEndpointId: endpoint,
            enabled: true,
            roleOverrides: initial?.roleOverrides ?? {},
            ...(draft?.endpoint === endpoint
              ? { pointBindings: draft.pairs.pointBindings, actionBindings: draft.pairs.actionBindings }
              : {}),
          },
          initial?.revision ?? 0,
        )
        setInitial(data)
        setDraft(undefined)
      }
      if (remove) {
        setInitial(undefined)
        setEndpoint('')
        setDevice('')
      }
      setMessage(remove ? '已解绑。' : '已保存绑定。端点变更后已清空旧热态，等待新采样。')
      setServer(undefined)
      await refresh()
    } catch (e) {
      setMessage(errorText(e))
    } finally {
      setPending(false)
    }
  }
  const reload = async () => {
    try {
      const rows = await get<DeviceBinding[]>(
        base + 'bindings?businessId=' + encodeURIComponent(entry.instance.id),
      )
      setServer(rows.find((b) => b.enabled) ?? rows[0] ?? null)
    } catch (e) {
      setMessage(errorText(e))
    }
  }
  return (
    <section className="panel pad" aria-label="物理设备与端点绑定">
      <div className="between block-title">
        <h2>物理设备与端点绑定</h2>
        <span className="chip dim">修订 r{initial?.revision ?? 0}</span>
      </div>
      <div className="fields">
        <label>
          逻辑设备
          <select
            value={device}
            onChange={(e) => {
              setDevice(e.target.value)
              setEndpoint('')
              setEdit('')
            }}
          >
            <option value="">选择设备</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} · {d.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          活动端点
          <select
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value)
              setEdit('')
            }}
          >
            <option value="">选择端点</option>
            {endpoints.map((e) => (
              <option key={e.id} value={e.id}>
                {sourceNames[e.driverKind]} · {e.id}
              </option>
            ))}
          </select>
        </label>
      </div>
      {selected && (
        <PairingEditor
          key={endpoint}
          endpoint={selected}
          profile={devices.find((d) => d.id === device)?.profileKey ?? ''}
          config={
            draft?.endpoint === endpoint
              ? draft.pairs
              : initial?.activeEndpointId === endpoint
                ? (initial.pairing ?? undefined)
                : undefined
          }
          change={(pairs) => setDraft({ endpoint, pairs })}
        />
      )}
      {initial && endpoint !== initial.activeEndpointId && (
        <p className="notice">切源有在途指令保护。保存后清空旧热态。</p>
      )}
      <div className="actions">
        <button className="primary" disabled={!device || !endpoint || pending} onClick={() => save()}>
          保存绑定
        </button>
        <button disabled={!initial || pending} onClick={() => save(true)}>
          解绑
        </button>
        <button onClick={reload}>重读核对</button>
      </div>
      {server !== undefined && (
        <div className="notice">
          服务器{' '}
          {server
            ? 'r' + server.revision + ' · ' + server.deviceId + ' / ' + server.activeEndpointId
            : '未绑定'}
          ；草稿 {device} / {endpoint}
          <button
            onClick={() => {
              setDraft(undefined)
              setInitial(server ?? undefined)
              setDevice(server?.deviceId ?? '')
              setEndpoint(server?.activeEndpointId ?? '')
              setServer(undefined)
              setMessage('已载入服务器版本。')
            }}
          >
            载入服务器版本
          </button>
        </div>
      )}
      <p role="status">{message}</p>
      <div className="actions">
        {['新建设备', '编辑设备', '新建端点', '编辑端点'].map((mode) => (
          <button
            key={mode}
            disabled={
              ((mode === '编辑设备' || mode === '新建端点') && !device) || (mode === '编辑端点' && !selected)
            }
            onClick={() => setEdit(mode)}
          >
            {mode}
          </button>
        ))}
      </div>
      {edit && (
        <ResourceForm
          key={edit + '-' + device + '-' + endpoint}
          mode={edit}
          deviceId={device}
          existing={
            edit === '编辑设备'
              ? devices.find((d) => d.id === device)
              : edit === '编辑端点'
                ? selected
                : undefined
          }
          done={async (id, isDevice) => {
            await refresh()
            if (isDevice) {
              setDevice(id)
              setEndpoint('')
            } else setEndpoint(id)
            setEdit('')
            setMessage('已保存配置。')
          }}
          close={() => setEdit('')}
        />
      )}
    </section>
  )
}
function ResourceForm({
  mode,
  existing,
  deviceId,
  done,
  close,
}: {
  mode: string
  existing?: LogicalDevice | DeviceEndpoint
  deviceId: string
  done: (id: string, isDevice: boolean) => Promise<void>
  close: () => void
}) {
  const isDevice = mode.endsWith('设备'),
    d = existing as LogicalDevice | undefined,
    e = existing as DeviceEndpoint | undefined
  const [rev, setRev] = useState(existing?.revision ?? 0),
    [id, setId] = useState(existing?.id ?? ''),
    [name, setName] = useState(d?.name ?? '')
  const [profile, setProfile] = useState(d?.profileKey ?? 'jet_fan'),
    [enabled, setEnabled] = useState(d?.enabled ?? true)
  const [kind, setKind] = useState(e?.driverKind ?? 'simulator'),
    [source, setSource] = useState(e?.sourceInstanceId ?? ''),
    [key, setKey] = useState(e?.externalDeviceKey ?? '')
  const [points, setPoints] = useState(json(e?.pointMap ?? {})),
    [actions, setActions] = useState(json(e?.commandMap ?? {}))
  const [msg, setMsg] = useState(''),
    [busy, setBusy] = useState(false),
    [comparison, compare] = useState<LogicalDevice | DeviceEndpoint | null>()
  const sources = useQuery({
    queryKey: ['linkage', 'sources', kind],
    enabled: !isDevice,
    retry: false,
    queryFn: ({ signal }) =>
      get<{ id: string; name: string; enabled: boolean }[]>(
        '/data-sources/sources?driverKind=' + encodeURIComponent(kind),
        signal,
      ),
  })
  const catalog = useRows<CatalogDevice>(
    '/data-sources/devices' + queryString({ driverKind: kind, sourceId: source }),
    !isDevice && !!source,
  )
  const table = isDevice ? 'devices' : 'endpoints'
  return (
    <form
      className="subsection"
      aria-label={mode}
      onSubmit={async (ev) => {
        ev.preventDefault()
        if (busy) return
        setBusy(true)
        try {
          await write(
            table,
            isDevice
              ? { id, name, profileKey: profile, enabled }
              : {
                  id,
                  deviceId,
                  driverKind: kind,
                  sourceInstanceId: source,
                  externalDeviceKey: key,
                  pointMap: object(points),
                  commandMap: object(actions),
                },
            rev,
          )
          await done(id, isDevice)
        } catch (e) {
          setMsg(errorText(e))
        } finally {
          setBusy(false)
        }
      }}
    >
      <h3>{mode}</h3>
      <div className="fields">
        <label>
          {isDevice ? '逻辑设备 ID' : '端点 ID'}
          <input required disabled={!!existing} value={id} onChange={(ev) => setId(ev.target.value)} />
        </label>
        {isDevice ? (
          <>
            <label>
              设备名称
              <input required value={name} onChange={(ev) => setName(ev.target.value)} />
            </label>
            <label>
              设备档案
              <select value={profile} onChange={(ev) => setProfile(ev.target.value)}>
                <option value="">空白自定义监测设备</option>
                {Object.entries(profileNames).map(([v, n]) => (
                  <option key={v} value={v}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={enabled} onChange={(ev) => setEnabled(ev.target.checked)} />
              启用设备
            </label>
          </>
        ) : (
          <>
            <label>
              驱动类型
              <select
                value={kind}
                onChange={(ev) => {
                  setKind(ev.target.value)
                  setSource('')
                }}
              >
                {Object.entries(sourceNames).map(([v, n]) => (
                  <option key={v} value={v}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              数据源实例
              <select required value={source} onChange={(ev) => setSource(ev.target.value)}>
                <option value="">选择已配置的数据源</option>
                {sources.data?.map((s) => (
                  <option value={s.id} key={s.id}>
                    {s.name} · {s.id}
                    {s.enabled ? '' : '（停用）'}
                  </option>
                ))}
              </select>
            </label>
            {sources.isError && <p role="alert">{errorText(sources.error)}</p>}
            <label>
              物理设备 ID
              <input
                list="physical-device-keys"
                required
                value={key}
                onChange={(ev) => setKey(ev.target.value)}
              />
            </label>
            <datalist id="physical-device-keys">
              {catalog.data
                ?.filter((d) => !d.retired)
                .map((d) => (
                  <option key={d.externalDeviceKey} value={d.externalDeviceKey}>
                    {d.name}
                  </option>
                ))}
            </datalist>
            <details>
              <summary>兼容端点别名</summary>
              <label>
                点位映射 JSON
                <textarea value={points} onChange={(ev) => setPoints(ev.target.value)} />
              </label>
              <label>
                动作映射 JSON
                <textarea value={actions} onChange={(ev) => setActions(ev.target.value)} />
              </label>
            </details>
          </>
        )}
      </div>
      <div className="actions">
        <button className="primary" disabled={busy}>
          保存{isDevice ? '设备' : '端点'}
        </button>
        <button type="button" onClick={close}>
          取消
        </button>
      </div>
      <p role="status">{msg}</p>
      {msg.includes('409') && (
        <button
          type="button"
          onClick={async () => {
            try {
              compare(
                (await get<(LogicalDevice | DeviceEndpoint)[]>(base + table)).find((r) => r.id === id) ??
                  null,
              )
            } catch (e) {
              setMsg(errorText(e))
            }
          }}
        >
          读取服务器配置
        </button>
      )}
      {comparison !== undefined && (
        <div>
          <pre>{json(comparison)}</pre>
          <button
            type="button"
            onClick={() => {
              setRev(comparison?.revision ?? 0)
              compare(undefined)
            }}
          >
            按此修订保留草稿
          </button>
        </div>
      )}
    </form>
  )
}
