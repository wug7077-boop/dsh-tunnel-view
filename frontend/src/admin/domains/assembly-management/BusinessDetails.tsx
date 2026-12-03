import BusinessDetailContributions from './BusinessDetailContributions'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
import type {
  BusinessDocument, BusinessInstance, BusinessInstanceSummary, EngineeringObjectRef, EngineeringSpaceKind,
} from '../../../../../src/engineering-objects-contract'
import BusinessForm, { formText } from './BusinessForm'
import { assemblyQueries, businessQueries, businessTypeName, objectId, requestMessage } from './assembly-api'

export function businessBindingText(record: BusinessInstanceSummary) {
  if (record.binding?.status === 'bound') return '已绑定'
  if (record.binding?.status !== 'invalid') return '未绑定'
  return record.binding.object.kind === 'placement' ? '摆放引用已失效' : '空间引用已失效'
}

function TargetSelect({ kind, select }: { kind: EngineeringSpaceKind; select: (ref: EngineeringObjectRef | null) => void }) {
  const [tunnelId, setTunnel] = useState('')
  const [lineId, setLine] = useState('')
  const roots = useQuery(assemblyQueries.roots)
  const tunnel = roots.data?.find(row => String(row.ref.id) === tunnelId)
  const lines = useQuery(assemblyQueries.members(kind !== 'tunnel' ? tunnel?.ref : undefined))
  const line = lines.data?.find(row => row.ref.kind === 'line' && String(row.ref.id) === lineId)
  const segments = useQuery(assemblyQueries.members(kind === 'segment' ? line?.ref : undefined))
  const failed = [roots, lines, segments].find(query => query.isError)
  return <>
    <label>目标单体
      <select data-control-kind="input" required value={tunnel?.ref.id ?? ''} onChange={event => {
        setTunnel(event.target.value)
        setLine('')
        select(kind === 'tunnel' ? roots.data?.find(row => String(row.ref.id) === event.target.value)?.ref ?? null : null)
      }}>
        <option value="">选择单体</option>
        {roots.data?.map(row => <option key={row.ref.id} value={row.ref.id}>{row.name}</option>)}
      </select>
    </label>
    {kind !== 'tunnel' && <label>目标线路
      <select data-control-kind="input" required disabled={!tunnel || !lines.data} value={line?.ref.id ?? ''} onChange={event => {
        setLine(event.target.value)
        select(kind === 'line' ? lines.data?.find(row => String(row.ref.id) === event.target.value)?.ref ?? null : null)
      }}>
        <option value="">选择线路</option>
        {lines.data?.filter(row => row.ref.kind === 'line').map(row => <option key={row.ref.id} value={row.ref.id}>{row.name}</option>)}
      </select>
    </label>}
    {kind === 'segment' && <label>目标工程段
      <select data-control-kind="input" required disabled={!line || !segments.data} defaultValue=""
        key={line?.ref.id} onChange={event => {
          select(segments.data?.find(row => String(row.ref.id) === event.target.value)?.ref ?? null)
        }}>
        <option value="">选择工程段</option>
        {segments.data?.filter(row => row.ref.kind === 'segment').map(row => <option key={row.ref.id} value={row.ref.id}>{row.name}</option>)}
      </select>
    </label>}
    {failed && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(failed.error)} <button type="button" className="assembly-link" onClick={() => void failed.refetch()}>重试读取</button>
    </p>}
  </>
}

function RebindForm({ record, kind, close }: { record: BusinessInstance; kind: EngineeringSpaceKind; close: () => void }) {
  const [target, select] = useState<EngineeringObjectRef | null>(null)
  return <BusinessForm title={record.binding?.status === 'invalid' ? '重新绑定' : '绑定空间'} action="确认绑定" close={close}
    disabled={!target} submit={() => engineeringBusinessApi.bind(record.id, { object: target!, expectRevision: record.revision })}>
    <TargetSelect kind={kind} select={select} />
  </BusinessForm>
}

function documentLink(value: string) {
  const url = URL.parse(value)
  return url?.protocol === 'http:' || url?.protocol === 'https:' ? url.href : null
}

function DocumentReference({ document }: { document: BusinessDocument }) {
  const href = documentLink(document.reference)
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{document.reference}</a> : <span>{document.reference}</span>
}

type Edit = { kind: 'status' | 'unbind' | 'rebind' } | { kind: 'document'; index: number }

function InstanceEditor({ editor, record, close }: { editor: Edit; record: BusinessInstance; close: () => void }) {
  const { id, revision: expectRevision } = record
  if (editor.kind === 'status') {
    return <BusinessForm title="登记业务状态" action="保存状态" close={close}
      submit={data => engineeringBusinessApi.update(id, { expectRevision, status: formText(data, 'status') })}>
      <label>当前状态<input data-control-kind="input" name="status" required maxLength={180} defaultValue={record.status?.text} /></label>
    </BusinessForm>
  }
  if (editor.kind === 'unbind') {
    return <BusinessForm title="解除业务绑定" action="解除绑定" danger close={close}
      submit={() => engineeringBusinessApi.bind(id, { expectRevision, object: null })}>
      <p>解除后可从业务实例选择器找回原状态和资料。</p>
    </BusinessForm>
  }
  if (editor.kind === 'document') {
    const current = record.documents[editor.index]
    return <BusinessForm title={current ? '编辑资料' : '添加资料'} action="保存资料" close={close} submit={data => {
      const documents = [...record.documents]
      documents[editor.index] = { title: formText(data, 'title'), reference: formText(data, 'reference') }
      return engineeringBusinessApi.update(id, { expectRevision, documents })
    }}>
      <label>资料标题<input data-control-kind="input" name="title" required maxLength={180} defaultValue={current?.title} /></label>
      <label>资料链接或文件引用<input data-control-kind="input" name="reference" required maxLength={2048} defaultValue={current?.reference} /></label>
    </BusinessForm>
  }
  if (record.businessType.kind === 'space') return <RebindForm record={record} kind={record.businessType.spaceKind} close={close} />
  return null
}

function Instance({ record, standalone, selectObject }: {
  record: BusinessInstance
  standalone: boolean
  selectObject: (ref: EngineeringObjectRef) => void
}) {
  const [editor, setEditor] = useState<{ edit: Edit; snapshot: BusinessInstance }>()
  const open = (edit: Edit) => setEditor({ edit, snapshot: record })
  const { binding, businessType, status, documents } = record
  const invalid = binding?.status === 'invalid'
  const target = binding?.object.kind === 'placement' ? '摆放' : '空间'

  return <section aria-label="业务详情" className="assembly-business">
    <div className="assembly-object-head">
      {standalone ? <h2>{record.name}</h2> : <h4>{record.name}</h4>}
      <code aria-label="业务实例 ID">{record.id}</code>
    </div>
    <dl className="assembly-facts">
      {standalone && <><dt>业务对象类型</dt><dd>{businessTypeName(businessType)}</dd></>}
      <dt>绑定状态</dt><dd>{businessBindingText(record)}</dd>
      {standalone && binding && <><dt>{(invalid ? '原' : '绑定') + target}</dt>
        <dd>{binding.objectName} · <code>{objectId(binding.object)}</code></dd></>}
    </dl>
    <div className="assembly-form-actions">
      {standalone && binding?.status === 'bound' && <button type="button" className="btn"
        onClick={() => selectObject(binding.object)}>查看绑定{target}</button>}
      {standalone && binding?.status !== 'bound' && businessType.kind === 'space' && <button type="button"
        className="btn" data-variant="primary" onClick={() => open({ kind: 'rebind' })}>{invalid ? '重新绑定' : '绑定空间'}</button>}
      {binding && <button type="button" className="assembly-link" onClick={() => open({ kind: 'unbind' })}>解除绑定</button>}
    </div>
    <div className="assembly-business-panels">
      <section aria-label="业务状态">
        <div className="assembly-object-head">
          <h3>业务状态</h3>
          <button type="button" className="assembly-link" onClick={() => open({ kind: 'status' })}>登记状态</button>
        </div>
        {status ? <><p><strong>{status.text}</strong></p>
          <p className="assembly-message">更新于 <time dateTime={status.updatedAt}>{new Date(status.updatedAt).toLocaleString('zh-CN')}</time></p>
        </> : <p className="assembly-message">等待状态登记。</p>}
      </section>
      <BusinessDetailContributions businessId={record.id} />
      <section aria-label="资料">
        <div className="assembly-object-head">
          <h3>资料</h3>
          <button type="button" className="assembly-link" onClick={() => open({ kind: 'document', index: documents.length })}>添加资料</button>
        </div>
        {documents.length ? <ul className="assembly-documents">{documents.map((document, index) => <li key={index}>
          <div><strong>{document.title}</strong><br /><DocumentReference document={document} /></div>
          <button type="button" className="assembly-link" aria-label={'编辑资料 ' + document.title}
            onClick={() => open({ kind: 'document', index })}>编辑</button>
        </li>)}</ul> : <p className="assembly-message">暂无资料。</p>}
      </section>
    </div>
    {editor && <InstanceEditor editor={editor.edit} record={editor.snapshot} close={() => setEditor(undefined)} />}
  </section>
}

export default function BusinessDetails({ id, standalone = false, selectObject }: {
  id: string
  standalone?: boolean
  selectObject: (ref: EngineeringObjectRef) => void
}) {
  const detail = useQuery(businessQueries.detail(id))
  return <>
    {detail.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(detail.error)} <button type="button" className="assembly-link" onClick={() => void detail.refetch()}>重试读取</button>
    </p>}
    {detail.isPending && <p className="assembly-message" role="status">正在读取业务实例…</p>}
    {detail.data && <Instance key={detail.data.id} record={detail.data} standalone={standalone} selectObject={selectObject} />}
  </>
}
