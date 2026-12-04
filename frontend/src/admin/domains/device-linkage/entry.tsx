import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BindingEditor } from './BindingEditor'
import Roles from './Roles'
import { inventoryLookup } from './inventory'
import Telemetry from './Telemetry'
import {
  errorText,
  label,
  profileNames,
  sourceNames,
  useDirectory,
  useProjection,
  type Entry,
  type Live,
} from './data'
import './workbench.css'

const grouping = [
  ['已绑定', '未绑定', '绑定异常'],
  ['在线', '故障', '离线'],
  ['可解析', '待复核', '未验证'],
]
function categories(configured: boolean, live?: Live) {
  const bound = live?.diagnostic === 'bound'
  // 3D 可解析 / 待复核 / 未验证只统计已绑定设备，未绑定与绑定异常的不打标签。
  return [
    bound ? '已绑定' : configured ? '绑定异常' : '未绑定',
    !bound ? '' : live!.state === 'fault' ? '故障' : live!.quality === 'good' ? '在线' : '离线',
    !bound ? '' : !live!.plan.sha256 ? '未验证' : live!.plan.frozen ? '待复核' : '可解析',
  ]
}
function App() {
  const dir = useDirectory(),
    summary = useProjection('view=summary')
  const params = new URLSearchParams(location.search),
    initial = params.get('businessId') ?? params.get('instanceId') ?? ''
  const [chosen, choose] = useState(initial),
    [mode, setMode] = useState(initial ? 'detail' : 'list'),
    [expanded, expand] = useState(false)
  const [type, setType] = useState(''),
    [line, setLine] = useState(''),
    [source, setSource] = useState(''),
    [search, setSearch] = useState(''),
    [chip, setChip] = useState('')
  const settings = dir.settings.data
  const lookup = inventoryLookup(settings?.bindings ?? [], summary.rows)
  const inventory = new Map<string, Entry>(
    (dir.directory.data ?? []).map((entry) => [entry.instance.id, entry]),
  )
  for (const binding of settings?.bindings ?? []) {
    if (!inventory.has(binding.businessId))
      inventory.set(binding.businessId, {
        instance: { id: binding.businessId, name: binding.businessId, binding: null },
        line: '',
        path: '待核对装配 · 原摆放 ' + binding.expectedPlacementId,
      })
  }
  const rows = [...inventory.values()].map((entry: Entry) => {
    const { binding, live } = lookup(entry.instance.id),
      profile = live?.profileKey ?? settings?.devices.find((d) => d.id === binding?.deviceId)?.profileKey
    return { entry, live, binding, profile, tags: categories(!!binding, live) }
  })
  const visible = rows.filter(
    (r) =>
      (!type || r.profile === type) &&
      (!line || r.entry.line === line) &&
      (!source || r.live?.sourceMode === source) &&
      (!chip || r.tags.includes(chip)) &&
      [
        r.entry.instance.name,
        r.entry.instance.id,
        r.entry.path,
        r.live?.externalDeviceKey,
        r.binding?.deviceId,
      ]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  const selected =
    visible.find((r) => r.entry.instance.id === chosen) ??
    (initial && !rows.some((r) => r.entry.instance.id === initial) ? undefined : visible[0])
  const names = new Map(rows.map((r) => [r.entry.instance.id, r.entry.instance.name]))
  const detail = useProjection(
    selected?.binding ? 'view=detail&bindingId=' + encodeURIComponent(selected.binding.id) : '',
  )
  const live: Live | undefined = detail.rows.find((s: Live) => s.id === selected?.binding?.id)
  const count = (v: string) => rows.filter((r) => r.tags.includes(v)).length
  const pct = (n: number, d: number) => (d ? Math.round((n * 100) / d) + '%' : '—')
  const chips = (group: string[]) => (
    <div className="pills">
      {group.map((v) => (
        <button key={v} aria-pressed={chip === v} onClick={() => setChip(chip === v ? '' : v)}>
          {v} {count(v)}
        </button>
      ))}
    </div>
  )
  const refresh = () => dir.settings.refetch()
  return (
    <div className="content">
      <header className="pagehead">
        <div>
          <div className="crumb">场景运维　/　设备联动</div>
          <h1>设备联动</h1>
          <p>装配实例、物理端点与实时运行状态</p>
        </div>
        {selected && (
          <a
            href={
              '/twin/assembly-management#/assembly-management?business=' +
              encodeURIComponent(selected.entry.instance.id)
            }
          >
            装配管理 ↗
          </a>
        )}
      </header>
      <section id="overview" aria-label="联动统计">
        {['绑定覆盖率', '运行态', '3D 可解析率'].map((n, i) => (
          <div className="metric" key={n}>
            <div className="metrichead">
              <h2>{n}</h2>
              <span className="number">
                {
                  [
                    pct(count('已绑定'), rows.length),
                    String(count('在线')),
                    pct(count('可解析'), count('已绑定')),
                  ][i]
                }
              </span>
            </div>
            <div className="meter">
              <i style={{ width: pct(count(grouping[i][0]), i === 0 ? rows.length : count('已绑定')) }} />
            </div>
            {chips(grouping[i])}
          </div>
        ))}
      </section>
      <button className="mobileonly togglefilters" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        统计筛选与查询条件 ▾
      </button>
      <section id="filters" className={'filterarea ' + (expanded ? 'open' : '')}>
        <div className="mobileonly">
          {grouping.map((g, i) => (
            <div key={i}>{chips(g)}</div>
          ))}
        </div>
        <div className="filtergrid">
          <label className="search">
            搜索设备
            <input
              type="search"
              placeholder="名称、桩号或物理 ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label>
            设备类型
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">全部类型</option>
              {Object.entries(profileNames).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label>
            所属线路
            <select value={line} onChange={(e) => setLine(e.target.value)}>
              <option value="">全部线路</option>
              {[...new Set(rows.map((r) => r.entry.line).filter(Boolean))].map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </label>
          <label>
            端点来源
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">全部来源</option>
              {Object.entries(sourceNames).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            onClick={() => {
              setType('')
              setLine('')
              setSource('')
              setSearch('')
              setChip('')
            }}
          >
            重置筛选
          </button>
        </div>
      </section>
      {(dir.directory.isError || dir.settings.isError) && (
        <p className="notice" role="alert">
          {errorText(dir.directory.error ?? dir.settings.error)}{' '}
          <button
            onClick={() => {
              void dir.directory.refetch()
              void refresh()
            }}
          >
            重新读取
          </button>
        </p>
      )}
      {summary.error && (
        <p className="notice" role="status">
          {summary.error}
        </p>
      )}
      <div className="mobileonly">
        <div className="switcher">
          {[
            ['list', '联动台账'],
            ['detail', '单台详情'],
          ].map(([v, n]) => (
            <button aria-pressed={mode === v} key={v} onClick={() => setMode(v)}>
              {n}
            </button>
          ))}
        </div>
      </div>
      <div className="workgrid" data-mode={mode}>
        <section className="panel ledger" id="ledger">
          <div className="panelhead between">
            <h2>联动台账</h2>
            <small>{visible.length} 台</small>
          </div>
          {visible.map((r) => (
            <button
              className="row"
              key={r.entry.instance.id}
              aria-pressed={selected === r}
              onClick={() => {
                choose(r.entry.instance.id)
                setMode('detail')
                const u = new URL(location.href)
                u.searchParams.set('businessId', r.entry.instance.id)
                u.searchParams.delete('instanceId')
                history.replaceState(null, '', u)
              }}
            >
              <div className="between">
                <strong>{r.entry.instance.name}</strong>
                <span
                  className={
                    'chip ' +
                    (summary.error || !r.live
                      ? 'dim'
                      : r.live.state === 'fault'
                        ? 'bad'
                        : r.live.quality === 'good'
                          ? 'good'
                          : 'warn')
                  }
                >
                  {summary.error ? '待重连' : r.live ? label(r.live.state) : '未绑定'}
                </span>
              </div>
              <p>{r.entry.path}</p>
              <small>
                {r.live ? sourceNames[r.live.sourceMode] + ' · ' + r.live.externalDeviceKey : '尚无物理端点'}
              </small>
              <div className="tags">
                {[r.tags[0], r.tags[2]].filter(Boolean).map((t) => (
                  <span className={'chip ' + (t === '绑定异常' || t === '待复核' ? 'warn' : 'dim')} key={t}>
                    {t}
                  </span>
                ))}
              </div>
            </button>
          ))}
          {!visible.length && (
            <p className="pad">{dir.directory.isPending ? '正在读取业务实例…' : '没有匹配的业务实例。'}</p>
          )}
        </section>
        <section id="workspace" className="stack" aria-label="单台实例工作区">
          {selected ? (
            <>
              <Telemetry entry={selected.entry} live={live} error={detail.error} />
              {settings && (
                <BindingEditor
                  key={selected.entry.instance.id + '-' + (selected.binding?.id ?? '')}
                  entry={selected.entry}
                  binding={selected.binding}
                  config={settings}
                  names={names}
                  refresh={refresh}
                />
              )}
              {selected.binding && settings && (
                <Roles
                  key={selected.binding.id}
                  entry={selected.entry}
                  live={live}
                  error={detail.error}
                  binding={selected.binding}
                  maps={settings.roles}
                  refresh={refresh}
                />
              )}
            </>
          ) : (
            <p className="panel pad">请选择匹配的业务实例。</p>
          )}
        </section>
      </div>
    </div>
  )
}
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
createRoot(document.getElementById('device-linkage-root')!).render(
  <QueryClientProvider client={client}>
    <App />
  </QueryClientProvider>,
)
