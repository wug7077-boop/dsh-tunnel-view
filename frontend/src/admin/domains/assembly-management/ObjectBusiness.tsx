import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
import { businessTypeKey, type BusinessInstanceSummary, type BusinessTypeSummary } from '../../../../../src/engineering-objects-contract'
import type { EngineeringBusinessSummary, EngineeringObjectRef } from '../../../../../src/engineering-objects-contract'
import { assemblyTypeName, businessQueries, businessTypeName, objectId, requestMessage } from './assembly-api'
import BusinessDetails, { businessBindingText } from './BusinessDetails'
import BusinessForm, { formText } from './BusinessForm'
import { TablePager, TableSearch, denseRows, pageSize } from './TableTools'

const bindingState = (record: BusinessInstanceSummary) =>
  record.binding ? (record.binding.status === 'bound' ? 'bound' : 'invalid') : 'unbound'

function BindPicker({ object, type, close }: {
  object: EngineeringObjectRef; type: BusinessTypeSummary; close: () => void
}) {
  const instances = useQuery(businessQueries.list(type))
  const [selectedId, choose] = useState('')
  const detail = useQuery(businessQueries.detail(selectedId || undefined))
  const available = instances.data?.filter(record => record.binding?.status !== 'bound') ?? []
  // 选中的实例始终取列表里的最新一份，载入最新修订后提交基线随之更新。
  const selected = available.find(row => row.id === selectedId)
  const reload = async () => {
    const [listResult] = await Promise.all([instances.refetch(), selectedId ? detail.refetch() : Promise.resolve()])
    const rows = listResult.data
    // 重取失败时 refetch() 不抛错，只带 isError 返回旧 data；不能把旧修订当成最新修订。
    if (listResult.isError || !rows) return '未能读取远端最新状态，请稍后重试。'
    const latest = rows.find(row => row.id === selectedId)
    if (!latest) return selectedId ? '该业务实例已不存在或已被其他对象绑定，请重新选择。' : '已载入最新的业务实例列表。'
    return '已载入最新修订 #' + latest.revision + '；远端状态：' + (latest.binding ? businessBindingText(latest) : '未绑定')
  }
  return <BusinessForm title="绑定业务实例" action="确认绑定" close={close} reload={reload}
    disabled={Boolean(selectedId) && !selected}
    submit={data => selected
      ? engineeringBusinessApi.bind(selected.id, { object, expectRevision: selected.revision })
      : selectedId
        ? Promise.reject(new Error('所选业务实例已不可用，请重新选择。'))
        : engineeringBusinessApi.create({ object, name: formText(data, 'name') })}>
    <label>同类型业务实例
      <select data-control-kind="input" value={selectedId} onChange={event => choose(event.target.value)}>
        {available.map(record => <option key={record.id} value={record.id}>
          {record.name} · {record.id}{record.binding?.status === 'invalid' ? '（' + businessBindingText(record) + '）' : ''}
        </option>)}
        {selectedId && !selected && <option value={selectedId}>{detail.data?.name ?? '原选实例'}（需重新选择）</option>}
        <option value="">新建业务实例</option>
      </select>
    </label>
    {instances.isPending && <p className="assembly-message" role="status">正在读取已有业务实例…</p>}
    {instances.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(instances.error)} <button type="button" className="assembly-link" onClick={() => void instances.refetch()}>重试读取</button>
    </p>}
    {selectedId ? <div aria-label="业务实例预览">
      {detail.isPending && <p className="assembly-message" role="status">正在读取业务实例…</p>}
      {detail.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(detail.error)}</p>}
      {detail.data && <>
        <p>状态 · {detail.data.status?.text ?? '待登记'}</p>
        {detail.data.documents.length ? <ul>{detail.data.documents.map((document, index) =>
          <li key={index}>{document.title} · {document.reference}</li>)}</ul> : <p>暂无资料。</p>}
      </>}
    </div> : <label>实例名称<input data-control-kind="input" name="name" required maxLength={180} /></label>}
  </BusinessForm>
}

export function ObjectBusiness({ object, openInstance, selectObject, typeActions }: {
  object: EngineeringObjectRef
  openInstance: (id: string) => void
  selectObject: (ref: EngineeringObjectRef) => void
  typeActions?: (summary: EngineeringBusinessSummary) => ReactNode
}) {
  const summary = useQuery(businessQueries.summary(object))
  const [picking, setPicking] = useState<BusinessTypeSummary>()
  const business = summary.data?.binding?.business
  const type = summary.data?.businessType
  const canBind = type && (type.kind !== 'meta-model' || type.name !== null)
  return <section aria-label="业务绑定" className="assembly-business">
    <div className="assembly-object-head">
      <h3>业务绑定</h3>
      {business && <button type="button" className="assembly-link" onClick={() => openInstance(business.id)}>查看业务实例</button>}
    </div>
    {summary.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(summary.error)} <button type="button" className="assembly-link" onClick={() => void summary.refetch()}>重试读取</button>
    </p>}
    {summary.isPending && <p className="assembly-message" role="status">正在读取业务绑定…</p>}
    {summary.data && <>
      <dl className="assembly-facts">
        <dt>装配对象类型</dt><dd>{assemblyTypeName[object.kind]}</dd>
        <dt>业务对象类型</dt><dd>{businessTypeName(type ?? null)}</dd>
      </dl>
      {typeActions?.(summary.data)}
    </>}
    {business ? <BusinessDetails id={business.id} selectObject={selectObject} /> : summary.data && <div className="assembly-form-actions">
      <span>未绑定</span>
      {canBind && <button type="button" className="btn" data-variant="primary" onClick={() => setPicking(type)}>绑定业务实例</button>}
      {type?.kind === 'meta-model' && !canBind && <span>摆放引用的元模型已失效。</span>}
    </div>}
    {picking && <BindPicker object={object} type={picking} close={() => setPicking(undefined)} />}
  </section>
}

export function BusinessDirectory({ openInstance }: { openInstance: (id: string) => void }) {
  const instances = useQuery(businessQueries.list())
  const [keyword, setKeyword] = useState('')
  const [type, setType] = useState('')
  const [binding, setBinding] = useState('')
  const [page, setPage] = useState(1)
  const rows = instances.data ?? []
  const needle = keyword.trim().toLowerCase()
  const matched = rows.filter(record => (!needle || (record.name + ' ' + record.id).toLowerCase().includes(needle))
    && (!type || businessTypeKey(record.businessType) === type) && (!binding || bindingState(record) === binding))
  const pages = Math.max(1, Math.ceil(matched.length / pageSize))
  const current = Math.min(page, pages)
  return <>
    <h2>业务实例</h2>
    {instances.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(instances.error)} <button type="button" className="assembly-link" onClick={() => void instances.refetch()}>重试读取</button>
    </p>}
    {instances.isPending && <p className="assembly-message" role="status">正在读取业务实例…</p>}
    {rows.length > denseRows && <TableSearch label="业务实例" keyword={keyword} change={value => { setKeyword(value); setPage(1) }}>
      <label>业务对象类型<select data-control-kind="input" value={type} onChange={event => { setType(event.target.value); setPage(1) }}>
        <option value="">全部类型</option>
        {[...new Map(rows.map(record => [businessTypeKey(record.businessType), businessTypeName(record.businessType)]) as [string, string][])]
          .map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      <label>绑定状态<select data-control-kind="input" value={binding} onChange={event => { setBinding(event.target.value); setPage(1) }}>
        <option value="">全部状态</option>
        <option value="bound">已绑定</option><option value="unbound">未绑定</option><option value="invalid">引用失效</option>
      </select></label>
    </TableSearch>}
    {matched.length ? <table className="table assembly-table" aria-label="业务实例">
      <thead><tr><th scope="col">实例</th><th scope="col">业务对象类型</th><th scope="col">绑定状态</th></tr></thead>
      <tbody>{matched.slice((current - 1) * pageSize, current * pageSize).map(record => <tr key={record.id}>
        <td data-label="实例"><div><button type="button" className="assembly-link" onClick={() => openInstance(record.id)}>{record.name}</button>
          <small>{record.id}</small></div></td>
        <td data-label="业务对象类型">{businessTypeName(record.businessType)}</td>
        <td data-label="绑定状态">{businessBindingText(record)}</td>
      </tr>)}</tbody>
    </table> : instances.isSuccess && <p className="assembly-message">{rows.length ? '没有符合条件的业务实例。' : '暂无业务实例。'}</p>}
    <TablePager label="业务实例" page={current} pages={pages} total={matched.length} turn={setPage} />
  </>
}
