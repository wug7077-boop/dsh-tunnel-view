import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { subscribeEngineeringAssembly } from '@shared/api/engineeringBusiness'
import { spaceManagementHref } from '@shared/navigation/engineeringObjects'
import type {
  EngineeringObject, EngineeringObjectRef, EngineeringSpaceObject,
} from '../../../../../src/engineering-objects-contract'
import {
  assemblyKey, assemblyQueries, assemblyTypeName, businessKey, businessQueries, businessTypeName, objectId,
  ownershipProblem, placementType, requestMessage,
} from './assembly-api'
import BusinessDetails from './BusinessDetails'
import { BusinessDirectory, ObjectBusiness } from './ObjectBusiness'
import PlacementBusiness from './PlacementBusiness'
import PlacementDetails from './PlacementDetails'
import './assembly-management.css'

type SelectObject = (ref: EngineeringObjectRef, focusDetails?: boolean) => void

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

type TreeControls = {
  selected: string | undefined
  isOpen: (row: EngineeringSpaceObject) => boolean
  toggle: (row: EngineeringSpaceObject) => void
  select: SelectObject
}

function TreeBranch({ row, controls }: { row: EngineeringSpaceObject; controls: TreeControls }) {
  const branch = row.ref.kind !== 'segment'
  const open = branch && controls.isOpen(row)
  const members = useQuery(assemblyQueries.members(open ? row.ref : undefined))
  const children = members.data?.filter((child): child is EngineeringSpaceObject => !('businessType' in child)) ?? []
  const listId = 'assembly-children-' + objectId(row.ref)
  return <li>
    <div className="assembly-tree-row">
      {branch ? <button type="button" className="assembly-disclosure"
        aria-label={(open ? '收起 ' : '展开 ') + row.name} aria-expanded={open}
        aria-controls={open ? listId : undefined} onClick={() => controls.toggle(row)} /> : <span />}
      <button type="button" className="assembly-node" aria-pressed={controls.selected === objectId(row.ref)}
        onClick={() => controls.select(row.ref, false)}>
        <span>{row.name}</span><small>{assemblyTypeName[row.ref.kind]}</small>
      </button>
    </div>
    {open && <ul className="assembly-list" id={listId}>
      {members.isError ? <li><Failure error={members.error} retry={members.refetch} /></li>
        : members.isPending ? <li><p className="assembly-message" role="status">正在读取下级对象…</p></li>
        : children.length ? children.map(child => <TreeBranch key={objectId(child.ref)} row={child} controls={controls} />)
        : <li><p className="assembly-message">没有下级工程对象。</p></li>}
    </ul>}
  </li>
}

function AssemblyTree({ roots, selected, reveal, select }: {
  roots: UseQueryResult<EngineeringSpaceObject[]>
  selected: string | undefined
  reveal: string
  select: SelectObject
}) {
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const root = roots.data?.[0]
  const defaultOpen = root ? objectId(root.ref) : undefined
  useEffect(() => {
    if (!reveal) return
    setOverrides(previous => ({ ...previous, ...Object.fromEntries(reveal.split('/').map(id => [id, true])) }))
  }, [reveal, selected])
  const isOpen = (row: EngineeringSpaceObject) => overrides[objectId(row.ref)] ?? objectId(row.ref) === defaultOpen
  const controls: TreeControls = {
    selected, select, isOpen,
    toggle: row => setOverrides(previous => ({ ...previous, [objectId(row.ref)]: !isOpen(row) })),
  }
  return <section className="panel assembly-tree" aria-labelledby="assembly-tree-title">
    <h2 id="assembly-tree-title">工程对象</h2>
    {roots.isError ? <Failure error={roots.error} retry={roots.refetch} />
      : roots.isPending ? <p className="assembly-message" role="status">正在读取工程对象…</p>
      : roots.data?.length ? <ul className="assembly-list">
        {roots.data.map(row => <TreeBranch key={objectId(row.ref)} row={row} controls={controls} />)}
      </ul> : <p className="assembly-message">暂无工程对象，请在「空间与对象」导入或创建工程空间。</p>}
  </section>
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

function MemberTable({ rows, select, label, pending = false }: {
  rows: EngineeringObject[]; select: SelectObject; label: string; pending?: boolean
}) {
  const summaries = useQuery(businessQueries.summaries(rows.map(row => row.ref)))
  if (!rows.length) return <p className="assembly-message">{pending ? '没有待归属摆放。' : '当前范围没有成员。'}</p>
  const byRef = new Map(summaries.data?.map(summary => [objectId(summary.object), summary]))
  return <>
    {summaries.isError && <Failure error={summaries.error} retry={summaries.refetch} />}
    <table className="table assembly-table assembly-members" aria-label={label}>
      <thead><tr><th scope="col">对象</th><th scope="col">装配对象类型</th>
        <th scope="col">业务对象类型</th><th scope="col">业务绑定</th><th scope="col">对象 ID</th></tr></thead>
      <tbody>{rows.map(row => {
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
          <td data-label="业务绑定">{summary ? summary.binding ? '已绑定' : '未绑定' : '—'}</td>
          <td data-label="对象 ID"><code>{ref}</code></td>
        </tr>
      })}</tbody>
    </table>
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
      : <MemberTable rows={query.data} select={select} label={expanded ? '递归摆放' : '直属成员'} />}
  </>
}

export default function AssemblyManagement() {
  const [params, navigate] = useSearchParams()
  const client = useQueryClient()
  const roots = useQuery(assemblyQueries.roots)
  const pending = useQuery(assemblyQueries.pending)
  const businessId = params.get('business')
  const showBusiness = params.get('view') === 'business'
  const showPending = params.get('view') === 'pending'
  const ref = showPending || showBusiness || businessId ? undefined : parseObject(params.get('object')) ?? roots.data?.[0]?.ref
  const detail = useQuery(assemblyQueries.detail(ref))
  const surface = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const refresh = (spaces: boolean) => {
      if (spaces) {
        void client.invalidateQueries({ queryKey: assemblyKey })
        void client.invalidateQueries({ queryKey: ['assembly-positioning'] })
      }
      void client.invalidateQueries({ queryKey: businessKey })
    }
    return subscribeEngineeringAssembly(change => refresh(change.kind === 'space'), () => refresh(true))
  }, [client])

  const focusSurface = () => surface.current?.focus({ preventScroll: !matchMedia('(max-width: 1050px)').matches })
  const select: SelectObject = (target, focusDetails = true) => {
    navigate({ object: objectId(target) })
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
  const switchView = (expanded: boolean) => {
    if (!ref) return
    navigate(expanded ? { object: objectId(ref), view: 'expanded' } : { object: objectId(ref) }, { replace: true })
  }

  let content: ReactNode
  const item = detail.data?.object
  if (businessId) {
    content = <BusinessDetails key={businessId} id={businessId} standalone selectObject={select} />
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
          <a className="assembly-link assembly-space-link" href={spaceManagementHref(item.ref)}>
            去空间管理
          </a>
          <Members row={item} expanded={params.get('view') === 'expanded'} select={select} switchView={switchView} />
          <ObjectBusiness key={objectId(item.ref)} object={item.ref} openInstance={openBusiness} selectObject={select} />
        </>}
      {'businessType' in item && <PlacementBusiness key={'business-' + objectId(item.ref)} row={item} openInstance={openBusiness} selectObject={select} />}
    </>
  } else {
    content = <p className="assembly-message" role="status">
      {ref || roots.isPending ? '正在读取装配明细…' : '选择工程对象或待归属摆放查看明细。'}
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
      <AssemblyTree roots={roots} select={select} selected={ref && objectId(ref)}
        reveal={detail.data?.ancestors.filter(row => row.ref.kind !== 'segment').map(row => objectId(row.ref)).join('/') ?? ''} />
      <section className="panel assembly-surface" aria-label="装配明细" ref={surface} tabIndex={-1}>{content}</section>
    </div>
  </div>
}
