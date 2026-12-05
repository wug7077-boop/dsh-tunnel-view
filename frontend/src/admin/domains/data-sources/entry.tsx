import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type {
  CatalogDevice,
  CatalogPoint,
  DirectoryEntry,
  RawState,
} from '../../../../../src/data-sources-contract'
import {
  Badge,
  Field,
  Modal,
  PhysicalName,
  QualityBadge,
  Section,
  kinds,
  message,
  mount,
  mutate,
  queryString,
  useRaw,
  useRows,
  type Source,
} from '@shared/physical/workbench'
import { usePhysicalDictionaries } from '@shared/physical/dictionaries'
const base = '/data-sources/'
const identity = (s: Source) => JSON.stringify([s.driverKind, s.id])
function References({ row }: { row: DirectoryEntry }) {
  if (!row.referencesAvailable) return <>引用信息不可用</>
  return row.references.length ? (
    <span className="references">
      {row.references.map((r) => (
        <a key={r.bindingId} href={'/twin/device-linkage?businessId=' + encodeURIComponent(r.businessId)}>
          {r.businessName ? `${r.businessName} (#${r.businessId})` : `#${r.businessId}`}
        </a>
      ))}
    </span>
  ) : (
    <>无绑定引用</>
  )
}
function Device({ row, raw }: { row: CatalogDevice; raw?: RawState }) {
  const [open, setOpen] = useState(false)
  const { accessLabel, formatPointValue, pointName, pointTypeLabel } = usePhysicalDictionaries()
  const points = useRows<CatalogPoint>(
    base +
      'points' +
      queryString({
        driverKind: row.driverKind,
        sourceId: row.sourceId,
        externalDeviceKey: row.externalDeviceKey,
      }),
    open,
    5000,
  )
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <PhysicalName name={row.name} identifier={row.externalDeviceKey} /> <Badge online={raw?.online ?? row.online} />{' '}
        {row.retired ? '已退役' : ''}{' '}
        <small>
          <References row={row} />
        </small>
      </summary>
      {open && (
        <>
          <p role="alert">{points.error && message(points.error)}</p>
          <table className="table">
            <thead>
              <tr>
                {['原始点位', '类型 / 单位', '访问', '实时值', '质量', '绑定引用'].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {points.data?.map((p) => (
                <tr key={p.pointKey}>
                  <td data-label="原始点位">
                    <div>
                      <PhysicalName name={pointName(p.name, p.pointKey)} identifier={p.pointKey} />
                      {p.retired && <small>已退役</small>}
                    </div>
                  </td>
                  <td data-label="类型 / 单位">{pointTypeLabel(p)}</td>
                  <td data-label="访问">
                    <span title={accessLabel(p.access).full}>{accessLabel(p.access).label}</span>
                  </td>
                  <td data-label="实时值">{formatPointValue(p, raw?.points[p.pointKey]?.value)}</td>
                  <td data-label="质量">
                    <QualityBadge quality={raw?.points[p.pointKey]?.quality} />
                  </td>
                  <td data-label="绑定引用">
                    <References row={p} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {points.data?.length === 0 && <p className="empty">暂无点位</p>}
        </>
      )}
    </details>
  )
}
function Editor({
  source,
  drivers,
  close,
  saved,
}: {
  source?: Source
  drivers: string[]
  close: () => void
  saved: (key: string) => Promise<void>
}) {
  const [kind, setKind] = useState(source?.driverKind ?? drivers[0] ?? '')
  const [baseline, setBaseline] = useState(source)
  const [checked, compare] = useState<Source | null>()
  const review = useRows<Source>(base + 'sources?driverKind=' + encodeURIComponent(kind), false)
  return (
    <Modal
      title={source ? '编辑连接配置' : '新增数据源'}
      close={close}
      submit={async (f) => {
        const id = String(f.get('id')),
          secretRef = String(f.get('secretRef') ?? ''),
          baseUrl = String(f.get('baseUrl') ?? '')
        await mutate(base + 'sources', 'put', {
          id,
          driverKind: kind,
          name: f.get('name'),
          enabled: f.has('enabled'),
          expectRevision: baseline?.revision ?? 0,
          secretRef,
          driverConfig: { ...baseline?.driverConfig, ...(kind === 'gateway' ? { baseUrl } : {}) },
        })
        await saved(JSON.stringify([kind, id]))
      }}
    >
      <Field label="驱动种类">
        <select value={kind} disabled={!!source} onChange={(e) => setKind(e.target.value)}>
          {drivers.map((k) => (
            <option value={k} key={k}>
              {kinds[k] ?? k}
            </option>
          ))}
        </select>
      </Field>
      <Field label="源 ID">
        <input name="id" defaultValue={source?.id} readOnly={!!source} required />
      </Field>
      <Field label="源名称">
        <input name="name" defaultValue={source?.name} required />
      </Field>
      {kind === 'gateway' && (
        <>
          <Field label="网关 baseUrl">
            <input
              name="baseUrl"
              type="url"
              required
              defaultValue={String(source?.driverConfig.baseUrl ?? '')}
            />
          </Field>
          <Field label="凭据引用 secretRef">
            <input name="secretRef" required autoComplete="off" defaultValue={source?.secretRef} />
          </Field>
          <small>更换网关 origin 后请重新填写凭据引用。</small>
        </>
      )}
      <label className="check">
        <input type="checkbox" name="enabled" defaultChecked={source?.enabled ?? true} />
        <span>启用数据源</span>
      </label>
      {source && (
        <div>
          <small>草稿修订 r{baseline?.revision}</small>{' '}
          <button
            type="button"
            onClick={async () => {
              const result = await review.refetch()
              if (result.isSuccess) compare(result.data.find((s) => s.id === source.id) ?? null)
            }}
          >
            重读核对
          </button>
          {review.error && <p role="alert">{message(review.error)}</p>}
          {checked === null && <p>源实例已删除。</p>}
          {checked && (
            <div className="entry">
              <strong>服务器修订 r{checked.revision}</strong>
              <p>
                {checked.name} · {checked.enabled ? '已启用' : '已停用'}{' '}
                {String(checked.driverConfig.baseUrl ?? '')}
              </p>
              <button
                type="button"
                onClick={() => {
                  setBaseline(checked)
                  compare(undefined)
                }}
              >
                以此修订继续编辑
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
function Details({
  s,
  edit,
  change,
  reload,
}: {
  s: Source
  edit: () => void
  change: (remove: boolean) => void
  reload: () => void
}) {
  const address = { driverKind: s.driverKind, sourceId: s.id }
  const devices = useRows<CatalogDevice>(base + 'devices' + queryString(address), true, 5000)
  const raw = useRaw(address, reload)
  return (
    <div className="stack">
      <Section
        title={s.name}
        aside={
          <Badge
            online={
              Object.keys(raw.states).length ? Object.values(raw.states).some((d) => d.online) : s.online
            }
          />
        }
      >
        <div className="pad stack">
          <div>
            <small>连接配置与健康 · {kinds[s.driverKind] ?? s.driverKind}</small>
            <p>
              <code>{s.id}</code> · r{s.revision} · {s.enabled ? '已启用' : '已停用'} ·{' '}
              {s.driverAvailable ? '驱动在线' : '驱动离线'}
            </p>
          </div>
          {s.driverKind === 'gateway' && (
            <div className="fields">
              <Field label="网关 baseUrl">
                <input readOnly value={String(s.driverConfig.baseUrl ?? '')} />
              </Field>
              <Field label="凭据引用 secretRef">
                <input readOnly value={s.secretRef} />
              </Field>
            </div>
          )}
          <div className="row">
            <button disabled={!s.driverAvailable} onClick={edit}>
              编辑连接配置
            </button>
            <button disabled={!s.driverAvailable} onClick={() => change(false)}>
              {s.enabled ? '停用' : '启用'}
            </button>
            <button className="danger" disabled={!s.driverAvailable} onClick={() => change(true)}>
              删除源实例
            </button>
            <button onClick={reload}>重读核对</button>
            {s.driverKind === 'simulator' && s.driverAvailable && (
              <a href={'/twin/device-simulator?sourceId=' + encodeURIComponent(s.id)}>前往设备模拟台 ↗</a>
            )}
          </div>
        </div>
      </Section>
      <Section
        title="物理设备与原始点位目录"
        aside={<span className="pill">只读 · {devices.data?.length ?? 0} 台</span>}
      >
        <div className="pad">
          {(devices.error || raw.error) && <p role="alert">{raw.error || message(devices.error)}</p>}
          {devices.data?.map((d) => (
            <Device key={d.externalDeviceKey} row={d} raw={raw.states[d.externalDeviceKey]} />
          ))}
          {devices.data?.length === 0 && <p className="empty">暂无物理设备</p>}
        </div>
      </Section>
    </div>
  )
}
function Page() {
  const client = useQueryClient(),
    sources = useRows<Source>(base + 'sources', true, 5000),
    drivers = useRows<{ kind: string }>(base + 'drivers')
  const [filter, setFilter] = useState('全部'),
    [selection, select] = useState(''),
    [editor, edit] = useState<Source | null | undefined>(),
    [status, setStatus] = useState('')
  const rows = sources.data ?? [],
    visible = rows.filter(
      (s) =>
        filter === '全部' ||
        (filter === '在线' ? s.online : filter === '离线' ? !s.online : kinds[s.driverKind] === filter),
    )
  const selected = visible.find((s) => identity(s) === selection) ?? visible[0]
  async function reload() {
    await client.invalidateQueries({ queryKey: ['physical'] })
  }
  async function change(remove: boolean) {
    if (!selected || (remove && !window.confirm('删除数据源「' + selected.name + '」？'))) return
    try {
      await mutate(base + 'sources', remove ? 'delete' : 'put', {
        ...selected,
        enabled: !selected.enabled,
        expectRevision: selected.revision,
      })
      await reload()
      setStatus(remove ? '已删除源实例' : '已更新启用状态')
    } catch (e) {
      setStatus(message(e))
    }
  }
  return (
    <div className="physical">
      <small>管理工作台　/　资源管理</small>
      <div className="heading">
        <h1>数据源管理</h1>
        <button className="primary" disabled={!drivers.data?.length} onClick={() => edit(null)}>
          ＋ 新增数据源
        </button>
      </div>
      <div className="panel stats">
        {[
          ['源实例', rows.length],
          ['在线采集', rows.filter((s) => s.online).length],
          ['物理设备', rows.reduce((n, s) => n + s.deviceCount, 0)],
          ['原始点位', rows.reduce((n, s) => n + s.pointCount, 0)],
        ].map(([k, v]) => (
          <div className="stat" key={k}>
            <small>{k}</small>
            <strong>{v}</strong>
          </div>
        ))}
      </div>
      <div className="chips toolbar">
        {['全部', '在线', '离线', '模拟源', '平台网关源'].map((k) => (
          <button
            className={'chip ' + (filter === k ? 'active' : '')}
            aria-pressed={filter === k}
            key={k}
            onClick={() => setFilter(k)}
          >
            {k}
          </button>
        ))}
      </div>
      <p role="status" className="feedback">
        {status || ((sources.error || drivers.error) && message(sources.error ?? drivers.error))}
      </p>
      <div className="cols">
        <Section title="源实例台账" aside={<span className="pill">{visible.length} 个</span>}>
          <div className="list">
            {visible.map((s) => (
              <button
                className={'item ' + (s === selected ? 'selected' : '')}
                key={identity(s)}
                onClick={() => select(identity(s))}
              >
                <strong>{s.name}</strong>
                <code>{s.id}</code>
                <Badge online={s.online} /> {kinds[s.driverKind]}
                <small>
                  {s.deviceCount} 台设备 · {s.pointCount} 个点位 · r{s.revision}
                </small>
              </button>
            ))}
          </div>
        </Section>
        {selected ? (
          <Details
            key={identity(selected)}
            s={selected}
            edit={() => edit(selected)}
            change={change}
            reload={reload}
          />
        ) : (
          <p className="panel empty">当前筛选下暂无数据源</p>
        )}
      </div>
      {editor !== undefined && (
        <Editor
          source={editor ?? undefined}
          drivers={(drivers.data ?? []).map((d) => d.kind)}
          close={() => edit(undefined)}
          saved={async (key) => {
            await reload()
            select(key)
            setFilter('全部')
            setStatus('已保存源实例')
          }}
        />
      )}
    </div>
  )
}
mount('data-sources-root', <Page />)
