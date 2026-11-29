import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
import type {
  BusinessInstanceSummary, BusinessTypeSummary, EngineeringBusinessSummary, EngineeringObjectRef,
} from '../../../../../src/engineering-objects-contract'
import { assemblyTypeName, businessQueries, businessTypeName, requestMessage } from './assembly-api'
import BusinessDetails, { businessBindingText } from './BusinessDetails'
import BusinessForm, { formText } from './BusinessForm'

function BindPicker({ object, type, close }: {
  object: EngineeringObjectRef; type: BusinessTypeSummary; close: () => void
}) {
  const instances = useQuery(businessQueries.list(type))
  const [selected, choose] = useState<BusinessInstanceSummary>()
  const detail = useQuery(businessQueries.detail(selected?.id))
  const available = instances.data?.filter(record => record.binding?.status !== 'bound') ?? []
  const stillAvailable = selected && available.some(row => row.id === selected.id)
  return <BusinessForm title="绑定业务实例" action="确认绑定" close={close}
    submit={data => selected
      ? engineeringBusinessApi.bind(selected.id, { object, expectRevision: selected.revision })
      : engineeringBusinessApi.create({ object, name: formText(data, 'name') })}>
    <label>同类型业务实例
      <select data-control-kind="input" value={selected?.id ?? ''} onChange={event => choose(available.find(row => row.id === event.target.value))}>
        {available.map(record => <option key={record.id} value={record.id}>
          {record.name} · {record.id}{record.binding?.status === 'invalid' ? '（' + businessBindingText(record) + '）' : ''}
        </option>)}
        {selected && !stillAvailable && <option value={selected.id}>{selected.name}（需重新选择）</option>}
        <option value="">新建业务实例</option>
      </select>
    </label>
    {instances.isPending && <p className="assembly-message" role="status">正在读取已有业务实例…</p>}
    {instances.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(instances.error)} <button type="button" className="assembly-link" onClick={() => void instances.refetch()}>重试读取</button>
    </p>}
    {selected ? <div aria-label="业务实例预览">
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
  return <>
    <h2>业务实例</h2>
    {instances.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(instances.error)} <button type="button" className="assembly-link" onClick={() => void instances.refetch()}>重试读取</button>
    </p>}
    {instances.isPending && <p className="assembly-message" role="status">正在读取业务实例…</p>}
    {instances.data?.length ? <table className="table assembly-table" aria-label="业务实例">
      <thead><tr><th scope="col">实例</th><th scope="col">业务对象类型</th><th scope="col">绑定状态</th></tr></thead>
      <tbody>{instances.data.map(record => <tr key={record.id}>
        <td data-label="实例"><div><button type="button" className="assembly-link" onClick={() => openInstance(record.id)}>{record.name}</button>
          <small>{record.id}</small></div></td>
        <td data-label="业务对象类型">{businessTypeName(record.businessType)}</td>
        <td data-label="绑定状态">{businessBindingText(record)}</td>
      </tr>)}</tbody>
    </table> : instances.isSuccess && <p className="assembly-message">暂无业务实例。</p>}
  </>
}
