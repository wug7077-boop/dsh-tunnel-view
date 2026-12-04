import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { subscribeEngineeringAssembly } from '@shared/api/engineeringBusiness'
import { currentTwinPath, spaceManagementHref } from '@shared/navigation/engineeringObjects'
import type {
  AssemblyGroupingDetail, EngineeringAssemblyChange, EngineeringBusinessSummary, EngineeringObject, EngineeringObjectRef,
  EngineeringSpaceObject,
} from '../../../../../src/engineering-objects-contract'
import {
  assemblyKey, assemblyQueries, assemblyTypeName, businessKey, businessQueries, businessTypeName,
  groupingQueries, objectId, ownershipProblem, placementType, refreshGroupings, requestMessage,
} from './assembly-api'
import { refreshQueries } from './refresh-queries'
import GroupingDialog from './GroupingDialog'
import BusinessDetails from './BusinessDetails'
import { BusinessDirectory, ObjectBusiness } from './ObjectBusiness'
import PlacementBusiness from './PlacementBusiness'
import PlacementDetails from './PlacementDetails'
import { TablePager, TableSearch, denseRows, pageSize } from './TableTools'
import './assembly-management.css'

type SelectObject = (ref: EngineeringObjectRef, focusDetails?: boolean) => void
const isSegment = (row: EngineeringObject): row is EngineeringSpaceObject => row.ref.kind === 'segment'

function parseObject(value: string | null): EngineeringObjectRef | undefined {
  const [kind, rawId, extra] = value?.split(':') ?? []
  if (extra !== undefined || !/^[1-9]\d*$/.test(rawId ?? '')) return
  const id = Number(rawId)
  if (!Number.isSafeInteger(id)) return
  if (kind === 'tunnel' || kind === 'line' || kind === 'segment' || kind === 'placement') return { kind, id }
}

function Failure({ error, retry }: { error: unknown; retry: () => unknown }) {
  return <div>
    <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(error)}</p>
    <button className="assembly-link" type="button" onClick={retry}>重试读取</button>
  </div>
}

function GroupingBranch({ node, depth, detail, select, isOpen, toggle }: {
  node: AssemblyGroupingDetail['nodes'][number]
  depth: number
  detail: AssemblyGroupingDetail
  select: SelectObject
  isOpen: (key: string) => boolean
  toggle: (key: string) => void
}) {
  const key = 'group-node:' + node.id
  const open = isOpen(key)
  const children = node.children ?? []
  const deviceRows = node.devices.map(id => detail.devices.find(item => item.id === id) ?? { id, name: '#' + id, missing: true })
  const nested = children.length > 0 || deviceRows.length > 0
  return <li>
    <div className="assembly-tree-row">
      {nested ? <button type="button" className="assembly-disclosure" aria-expanded={open}
        aria-label={(open ? '收起 ' : '展开 ') + node.name} onClick={() => toggle(key)} /> : <span />}
      <button type="button" className="assembly-node" onClick={() => toggle(key)}>
        <span>{node.name}</span><small>{detail.levels[depth - 1]}</small>
      </button>
    </div>
    {open && nested && <ul className="assembly-list">
      {children.map(child => <GroupingBranch key={child.id} node={child} depth={depth + 1}
        detail={detail} select={select} isOpen={isOpen} toggle={toggle} />)}
      {deviceRows.map(device => <li key={device.id}><div className="assembly-tree-row"><span />
        <button type="button" className="assembly-node" aria-pressed={false}
          onClick={() => select({ kind: 'placement', id: device.id }, false)}>
          <span>{device.name}{device.missing ? '（已失效）' : ''}</span><small>{detail.levels.at(-1)}</small>
        </button></div></li>)}
    </ul>}
  </li>
}

function AssemblyTree({ roots, selected, reveal, select, grouping, groupingOptions, groupingCurrent, switchGrouping, openManager }: {
  roots: UseQueryResult<EngineeringSpaceObject[]>
  selected: string | undefined
  reveal: string
  select: SelectObject
  grouping: UseQueryResult<AssemblyGroupingDetail | undefined>
  groupingOptions: Array<{ id: number; name: string }>
  groupingCurrent: number | undefined
  switchGrouping: (id: string) => void
  openManager: () => void
}) {
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const rootKey = roots.data?.[0] ? objectId(roots.data[0].ref) : undefined
  const current = grouping.data
  const revealKeys = reveal ? reveal.split('/') : []
  useEffect(() => {
    if (!revealKeys.length || current) return
    setOverrides(previous => ({ ...previous, ...Object.fromEntries(revealKeys.map(key => [key, true])) }))
  }, [reveal, current])
  const toggleNode = (key: string) => setOverrides(previous => ({
    ...previous, [key]: !(previous[key] ?? (key.startsWith('group-node:') || key === rootKey)),
  }))
  return <section className="panel assembly-tree" aria-labelledby="assembly-tree-title">
    <h2 id="assembly-tree-title">{current?.name ?? groupingOptions.find(row => row.id === groupingCurrent)?.name ?? '空间对象'}</h2>
    <div className="assembly-group-tools" role="group" aria-label="装配分组">
      <select data-control-kind="input" aria-label="装配分组" value={String(groupingCurrent ?? '')}
        onChange={event => switchGrouping(event.target.value)}>
        <option value="">空间对象</option>
        {groupingOptions.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
      <button className="btn assembly-mode" type="button" onClick={openManager}>管理</button>
    </div>
    {roots.isError ? <Failure error={roots.error} retry={roots.refetch} />
      : groupingCurrent && grouping.isPending ? <p className="assembly-message" role="status">正在读取分组…</p>
      : groupingCurrent && grouping.isError && !current ? <Failure error={grouping.error} retry={grouping.refetch} />
      : current ? <ul className="assembly-list">
        {current.nodes.map(node => <GroupingBranch key={node.id} node={node} depth={1} detail={current}
          select={select} isOpen={id => overrides[id] ?? true} toggle={toggleNode} />)}
      </ul>
        : roots.data?.length ? <ul className="assembly-list">
          {roots.data.map(row => <SpaceBranch key={objectId(row.ref)} row={row} selected={selected}
            select={select} openState={overrides} toggle={toggleNode} />)}
        </ul> : <p className="assembly-message">暂无空间对象，请前往「空间管理」导入或创建空间。</p>}
  </section>
}

function SpaceBranch({ row, selected, select, openState, toggle }: {
  row: EngineeringSpaceObject
  selected: string | undefined
  select: SelectObject
  openState: Record<string, boolean>
  toggle: (key: string) => void
}) {
  const key = objectId(row.ref)
  const open = openState[key] ?? row.ref.kind === 'tunnel'
  const members = useQuery(assemblyQueries.members(open ? row.ref : undefined))
  const children = members.data?.filter((child): child is EngineeringSpaceObject => !('businessType' in child)) ?? []
  return <li>
    <div className="assembly-tree-row">
      <button type="button" className="assembly-disclosure" aria-label={(open ? '收起 ' : '展开 ') + row.name}
        aria-expanded={open} onClick={() => toggle(key)} />
      <button type="button" className="assembly-node" aria-pressed={selected === key} onClick={() => select(row.ref, false)}>
        <span>{row.name}</span><small>{assemblyTypeName[row.ref.kind]}</small>
      </button>
    </div>
    {open && <ul className="assembly-list">
      {members.isError ? <li><Failure error={members.error} retry={members.refetch} /></li>
        : members.isPending ? <li><p className="assembly-message" role="status">正在读取下级对象…</p></li>
          : children.length ? children.map(child => <SpaceBranch key={objectId(child.ref)} row={child}
            selected={selected} select={select} openState={openState} toggle={toggle} />)
            : <li><p className="assembly-message">没有下级空间对象。</p></li>}
    </ul>}
  </li>
}

function ObjectLink({ row, select }: { row: EngineeringObject; select: SelectObject }) {
  return <button type="button" className="assembly-link" onClick={() => select(row.ref)}>{row.name}</button>
}

function ObjectPath({ ancestors, select }: { ancestors: EngineeringSpaceObject[]; select: SelectObject }) {
  if (!ancestors.length) return null
  return <nav className="assembly-path" aria-label="工程路径">
    {ancestors.map(row => <span key={objectId(row.ref)}>
      <ObjectLink row={row} select={select} /><span aria-hidden="true"> /</span>
    </span>)}
  </nav>
}

const bindingState = (summary: EngineeringBusinessSummary | undefined) =>
  summary?.binding ? (summary.binding.status === 'bound' ? 'bound' : 'invalid') : summary ? 'unbound' : ''

/** 成员表；行数多时才出现检索、筛选与分页，小数据量下与原先一样只有表格。 */
function MemberTable({ rows, select, label, pending = false }: {
  rows: EngineeringObject[]; select: SelectObject; label: string; pending?: boolean
}) {
  const summaries = useQuery(businessQueries.summaries(rows.map(row => row.ref)))
  const [keyword, setKeyword] = useState('')
  const [kind, setKind] = useState('')
  const [binding, setBinding] = useState('')
  const [page, setPage] = useState(1)
  if (!rows.length) return <p className="assembly-message">{pending ? '没有待归属摆放。' : '当前范围没有成员。'}</p>
  const byRef = new Map(summaries.data?.map(summary => [objectId(summary.object), summary]))
  const needle = keyword.trim().toLowerCase()
  const matched = rows.filter(row => (!needle || (row.name + ' ' + objectId(row.ref)).toLowerCase().includes(needle))
    && (!kind || row.ref.kind === kind) && (!binding || bindingState(byRef.get(objectId(row.ref))) === binding))
  const pages = Math.max(1, Math.ceil(matched.length / pageSize))
  const current = Math.min(page, pages)
  const dense = rows.length > denseRows
  return <>
    {summaries.isError && <Failure error={summaries.error} retry={summaries.refetch} />}
    {dense && <TableSearch label={label} keyword={keyword} change={value => { setKeyword(value); setPage(1) }}>
      <label>装配对象类型<select data-control-kind="input" value={kind} onChange={event => { setKind(event.target.value); setPage(1) }}>
        <option value="">全部类型</option>
        {[...new Set(rows.map(row => row.ref.kind))].map(value => <option key={value} value={value}>{assemblyTypeName[value]}</option>)}
      </select></label>
      <label>业务绑定<select data-control-kind="input" value={binding} onChange={event => { setBinding(event.target.value); setPage(1) }}>
        <option value="">全部状态</option>
        <option value="bound">已绑定</option><option value="unbound">未绑定</option><option value="invalid">引用失效</option>
      </select></label>
    </TableSearch>}
    <table className="table assembly-table assembly-members" aria-label={label}>
      <thead><tr><th scope="col">对象</th><th scope="col">装配对象类型</th>
        <th scope="col">业务对象类型</th><th scope="col">业务绑定</th><th scope="col">对象 ID</th></tr></thead>
      <tbody>{matched.slice((current - 1) * pageSize, current * pageSize).map(row => {
        const ref = objectId(row.ref)
        const summary = byRef.get(ref)
        const placement = 'businessType' in row
        return <tr key={ref}>
          <td data-label="对象"><ObjectLink row={row} select={select} /></td>
          <td data-label="装配对象类型"><div>
            {assemblyTypeName[row.ref.kind]}
            {pending && placement && <small>{ownershipProblem(row.ownership)}</small>}
          </div></td>
          <td data-label="业务对象类型"><div>
            {summary ? businessTypeName(summary.businessType) : summaries.isPending ? '读取中…' : '—'}
            {placement && <small>{placementType(row)}</small>}
          </div></td>
          <td data-label="业务绑定">{summary ? (summary.binding ? (summary.binding.status === 'bound' ? '已绑定' : '引用失效') : '未绑定') : '—'}</td>
          <td data-label="对象 ID"><code>{ref}</code></td>
        </tr>
      })}</tbody>
    </table>
    {dense && !matched.length && <p className="assembly-message" role="status">没有符合条件的成员。</p>}
    <TablePager label={label} page={current} pages={pages} total={matched.length} turn={setPage} />
  </>
}

function Members({ row, expanded, select, switchView }: {
  row: EngineeringSpaceObject; expanded: boolean; select: SelectObject; switchView: (expanded: boolean) => void
}) {
  const direct = useQuery(assemblyQueries.members(expanded ? undefined : row.ref))
  const recursive = useQuery(assemblyQueries.expanded(expanded ? row.ref : undefined))
  const query = expanded ? recursive : direct
  return <>
    <div className="assembly-switch" role="group" aria-label="成员范围">
      <button className="btn assembly-mode" type="button" aria-pressed={!expanded} onClick={() => switchView(false)}>直属成员</button>
      <button className="btn assembly-mode" type="button" aria-pressed={expanded} onClick={() => switchView(true)}>递归摆放</button>
    </div>
    {query.isError ? <Failure error={query.error} retry={query.refetch} />
      : query.isPending ? <p className="assembly-message" role="status">正在读取成员…</p>
      : <MemberTable key={objectId(row.ref) + (expanded ? ':expanded' : '')} rows={query.data} select={select}
        label={expanded ? '递归摆放' : '直属成员'} />}
  </>
}

export default function AssemblyManagement() {
  const [params, navigate] = useSearchParams()
  const [managerOpen, setManagerOpen] = useState(false)
  const groupParam = params.get('group')
  const groupId = groupParam && /^[1-9]\d*$/.test(groupParam) ? Number(groupParam) : undefined
  const client = useQueryClient()
  const roots = useQuery(assemblyQueries.roots)
  const pending = useQuery(assemblyQueries.pending)
  const groupingList = useQuery(groupingQueries.list)
  // 详情只读列表里仍有的分组：分组被删除后（含在别的窗口删除）不再去读它。
  const known = groupingList.data?.some(row => row.id === groupId)
  const grouping = useQuery(groupingQueries.detail(groupId && known ? groupId : undefined))
  useEffect(() => {
    if (groupId && groupingList.isSuccess && !known) navigate({}, { replace: true })
  }, [groupId, groupingList.isSuccess, known, navigate])
  const businessId = params.get('business')
  const showBusiness = params.get('view') === 'business'
  const showPending = params.get('view') === 'pending'
  const ref = showPending || showBusiness || businessId ? undefined : parseObject(params.get('object')) ?? roots.data?.[0]?.ref
  const detail = useQuery(assemblyQueries.detail(ref))
  const selected = ref && objectId(ref)
  const revealPath = detail.data?.ancestors.filter(row => row.ref.kind !== 'segment').map(row => objectId(row.ref)).join('/') ?? ''
  const surface = useRef<HTMLElement | null>(null)
  const [live, setLive] = useState<'connected' | 'disconnected'>('connected')
  useEffect(() => {
    // 只失效受这类变更影响的查询；重连后不知道断了哪些事件，全量补读。
    const refresh = (kind: EngineeringAssemblyChange['kind'] | 'reconnect') => {
      if (kind !== 'grouping') {
        void refreshQueries(client, { queryKey: assemblyKey })
        void refreshQueries(client, { queryKey: businessKey })
        if (kind !== 'business') void refreshQueries(client, { queryKey: ['assembly-positioning'] })
      }
      // 摆放改名、移段与删除都走 space 事件，分组详情里的设备名与「已失效」标记要随之重读。
      if (kind !== 'business') void refreshGroupings(client)
    }
    return subscribeEngineeringAssembly({
      onChange: change => refresh(change.kind),
      onReconnect: () => refresh('reconnect'),
      onStatus: setLive,
    })
  }, [client])

  const focusSurface = () => surface.current?.focus({ preventScroll: !matchMedia('(max-width: 1050px)').matches })
  const select: SelectObject = (target, focusDetails = true) => {
    navigate(previous => {
      const next = new URLSearchParams(previous)
      next.set('object', objectId(target))
      next.delete('view')
      next.delete('business')
      return next
    })
    if (focusDetails || matchMedia('(max-width: 1050px)').matches) focusSurface()
  }
  const showPendingList = () => {
    navigate({ view: 'pending' })
    focusSurface()
  }
  const openBusiness = (id?: string) => {
    navigate(id ? { business: id } : { view: 'business' })
    focusSurface()
  }
  const switchGrouping = (id: string) => navigate(id ? { group: id } : {}, { replace: true })
  const switchView = (expanded: boolean) => {
    if (!ref) return
    navigate(expanded ? { object: objectId(ref), view: 'expanded' } : { object: objectId(ref) }, { replace: true })
  }

  let content: ReactNode
  const item = detail.data?.object
  if (businessId) {
    content = <BusinessDetails key={businessId} id={businessId} standalone selectObject={select}
      onDeleted={() => openBusiness()} />
  } else if (showBusiness) {
    content = <BusinessDirectory openInstance={openBusiness} />
  } else if (showPending) {
    content = <>
      <h2>待归属摆放</h2>
      {pending.isError ? <Failure error={pending.error} retry={pending.refetch} />
        : pending.isPending ? <p className="assembly-message" role="status">正在读取待归属摆放…</p>
        : <MemberTable pending rows={pending.data} select={select} label="待归属摆放" />}
    </>
  } else if (detail.isError && !item) {
    content = <Failure error={detail.error} retry={detail.refetch} />
  } else if (item && detail.data) {
    const { ancestors } = detail.data
    content = <>
      {detail.isError && <Failure error={detail.error} retry={detail.refetch} />}
      <ObjectPath ancestors={ancestors} select={select} />
      <div className="assembly-object-head"><h2>{item.name}</h2><code>{objectId(item.ref)}</code></div>
      {'businessType' in item
        ? <PlacementDetails key={objectId(item.ref)} row={item} ancestors={ancestors} />
        : <>
          <a className="assembly-link assembly-space-link" href={spaceManagementHref(item.ref, currentTwinPath())}>
            去空间管理
          </a>
          <Members row={item} expanded={params.get('view') === 'expanded'} select={select} switchView={switchView} />
          <ObjectBusiness key={objectId(item.ref)} object={item.ref} openInstance={openBusiness} selectObject={select} />
        </>}
      {'businessType' in item && <PlacementBusiness key={'business-' + objectId(item.ref)} row={item} openInstance={openBusiness} selectObject={select} />}
    </>
  } else {
    content = <p className="assembly-message" role="status">
      {ref || roots.isPending ? '正在读取装配明细…' : '选择空间对象或待归属摆放查看装配明细。'}
    </p>
  }

  return <div className="assembly-management">
    <header className="page-head assembly-page-head">
      <div><div className="crumb">资源管理 / 装配管理</div><h1>装配管理</h1></div>
      <div className="assembly-page-actions">
        <button className="btn assembly-mode" type="button" onClick={() => openBusiness()} aria-pressed={showBusiness || !!businessId}>业务实例</button>
        <button className="btn assembly-mode" type="button" onClick={showPendingList} aria-pressed={showPending}>
          待归属摆放{pending.isSuccess ? '（' + pending.data.length + '）' : ''}
        </button>
      </div>
    </header>
    <div className="assembly-grid">
      <AssemblyTree roots={roots} select={select} selected={selected} reveal={revealPath} grouping={grouping}
        groupingOptions={groupingList.data ?? []} groupingCurrent={groupId} switchGrouping={switchGrouping}
        openManager={() => setManagerOpen(true)} />
      <section className="panel assembly-surface" aria-label="装配明细" ref={surface} tabIndex={-1}>{content}</section>
    </div>
    {/* 放在版面之后：断线提示出现时树与明细都不位移。 */}
    {live === 'disconnected' && <p className="assembly-message" data-tone="warning" role="status">
      实时更新已中断，正在重新连接；恢复后会自动刷新。
    </p>}
    {managerOpen && <GroupingDialog close={() => setManagerOpen(false)} />}
  </div>
}
