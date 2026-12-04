import BusinessDetailContributions from './BusinessDetailContributions'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Select } from 'antd'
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

function RebindForm({ record, kind, close, reload }: {
  record: BusinessInstance; kind: EngineeringSpaceKind; close: () => void; reload: () => Promise<string>
}) {
  const [target, select] = useState<EngineeringObjectRef | null>(null)
  return <BusinessForm title={record.binding?.status === 'invalid' ? '重新绑定' : '绑定空间'} action="确认绑定" close={close}
    disabled={!target} reload={reload}
    submit={() => engineeringBusinessApi.bind(record.id, { object: target!, expectRevision: record.revision })}>
    <TargetSelect kind={kind} select={select} />
  </BusinessForm>
}

/** 摆放类业务实例（元模型 / 目录类型）的重新绑定：只列同类型且当前未绑定的摆放。 */
function PlacementRebindForm({ record, close, reload }: {
  record: BusinessInstance; close: () => void; reload: () => Promise<string>
}) {
  const objects = useQuery(assemblyQueries.objectsForGrouping)
  const placementRefs = useMemo(() => (objects.data ?? [])
    .flatMap(row => row.object.ref.kind === 'placement' ? [row.object.ref] : []), [objects.data])
  const summaries = useQuery(businessQueries.summaries(placementRefs))
  const [selected, setSelected] = useState<EngineeringObjectRef>()
  const type = record.businessType
  const candidates = useMemo(() => {
    if (!objects.data || !summaries.data) return []
    const byRef = new Map(summaries.data.map(summary => [objectId(summary.object), summary]))
    return objects.data.flatMap(row => {
      if (row.object.ref.kind !== 'placement') return []
      const summary = byRef.get(objectId(row.object.ref))
      if (!summary || summary.binding || !summary.businessType) return []
      const candidate = summary.businessType
      if (candidate.kind !== type.kind) return []
      if (type.kind === 'meta-model' && (candidate.kind !== 'meta-model' || candidate.metaModelId !== type.metaModelId)) return []
      if (type.kind === 'catalog' && (candidate.kind !== 'catalog' || candidate.id !== type.id)) return []
      return [{ ref: row.object.ref, name: row.object.name, path: row.ancestors.map(item => item.name).join(' / ') }]
    })
  }, [objects.data, summaries.data, type])
  const failed = objects.isError ? objects.error : summaries.isError ? summaries.error : undefined
  const loading = objects.isPending || (placementRefs.length > 0 && summaries.isPending)
  return <BusinessForm title={record.binding?.status === 'invalid' ? '重新绑定' : '绑定摆放'} action="确认绑定" close={close}
    disabled={!selected} reload={reload}
    submit={() => engineeringBusinessApi.bind(record.id, { object: selected!, expectRevision: record.revision })}>
    <label>同类未绑定摆放
      <Select aria-label="目标摆放" showSearch optionFilterProp="label" value={selected ? objectId(selected) : undefined}
        placeholder={loading ? '正在读取摆放候选…' : '选择摆放'}
        notFoundContent={loading ? '正在读取摆放候选…' : '没有可绑定的同类摆放'}
        onChange={value => setSelected(candidates.find(row => objectId(row.ref) === value)?.ref)}
        options={candidates.map(row => ({
          value: objectId(row.ref), label: row.name + ' · ' + objectId(row.ref) + (row.path ? ' · ' + row.path : ''),
        }))} />
    </label>
    {failed && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(failed)} <button type="button" className="assembly-link"
        onClick={() => { void objects.refetch(); void summaries.refetch() }}>重试读取</button>
    </p>}
    {!loading && !failed && !candidates.length && <p className="assembly-message">
      当前没有同类型且未绑定的摆放；可先在空间或元模型管理中创建摆放。
    </p>}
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

/** 按内容定位资料：载入最新修订后远端可能已增删靠前的条目，打开时的下标不能沿用。 */
const documentIndex = (documents: BusinessDocument[], target: BusinessDocument) =>
  documents.findIndex(document => document.title === target.title && document.reference === target.reference)

type Edit =
  | { kind: 'status' | 'unbind' | 'rebind' | 'placement-rebind' }
  | { kind: 'document'; target?: BusinessDocument }
  | { kind: 'document-remove'; target: BusinessDocument }

/**
 * 弹窗打开时冻结的编辑目标与实例快照：并发修改照常返回 409；载入最新修订只替换快照，已填内容不动。
 * 资料编辑与删除记的是目标内容而不是下标，载入后按当前列表重新定位；添加始终追加到最新列表末尾。
 */
type Draft = { edit: Edit; record: BusinessInstance }

function InstanceEditor({ draft, close, reload }: { draft: Draft; close: () => void; reload: () => Promise<string> }) {
  const { edit: editor, record } = draft
  const { id, revision: expectRevision } = record
  if (editor.kind === 'status') {
    return <BusinessForm title="登记业务状态" action="保存状态" close={close} reload={reload}
      submit={data => engineeringBusinessApi.update(id, { expectRevision, status: formText(data, 'status') })}
      secondary={record.status ? { label: '清除状态', submit: () => engineeringBusinessApi.update(id, { expectRevision, status: null }) } : undefined}>
      <label>当前状态<input data-control-kind="input" name="status" required maxLength={180} defaultValue={record.status?.text} /></label>
      {record.status && <p className="assembly-message">清除后状态将变为「等待状态登记」，历史资料不受影响。</p>}
    </BusinessForm>
  }
  if (editor.kind === 'unbind') {
    return <BusinessForm title="解除业务绑定" action="解除绑定" danger close={close} reload={reload}
      submit={() => engineeringBusinessApi.bind(id, { expectRevision, object: null })}>
      <p>解除后可从业务实例选择器找回原状态和资料。</p>
    </BusinessForm>
  }
  if (editor.kind === 'document') {
    const target = editor.target
    const index = target ? documentIndex(record.documents, target) : record.documents.length
    const lost = index < 0
    return <BusinessForm title={target ? '编辑资料' : '添加资料'} action="保存资料" close={close} reload={reload} disabled={lost}
      submit={data => {
        const documents = [...record.documents]
        documents[index] = { title: formText(data, 'title'), reference: formText(data, 'reference') }
        return engineeringBusinessApi.update(id, { expectRevision, documents })
      }}>
      <label>资料标题<input data-control-kind="input" name="title" required maxLength={180} defaultValue={target?.title} /></label>
      <label>资料链接或文件引用<input data-control-kind="input" name="reference" required maxLength={2048} defaultValue={target?.reference} /></label>
      {lost && <p className="assembly-message" data-tone="danger" role="alert">
        这条资料已被其他窗口修改或删除，请关闭弹窗后重新打开。
      </p>}
    </BusinessForm>
  }
  if (editor.kind === 'document-remove') {
    const index = documentIndex(record.documents, editor.target)
    const lost = index < 0
    return <BusinessForm title="删除资料" action="删除" danger close={close} reload={reload} disabled={lost}
      submit={() => engineeringBusinessApi.update(id, {
        expectRevision, documents: record.documents.filter((_, position) => position !== index),
      })}>
      <p>删除「{editor.target.title}」后不可恢复；业务状态与其他资料不受影响。</p>
      {lost && <p className="assembly-message" data-tone="danger" role="alert">
        这条资料已被其他窗口修改或删除，请关闭弹窗后重新打开。
      </p>}
    </BusinessForm>
  }
  if (editor.kind === 'placement-rebind') {
    return <PlacementRebindForm record={record} close={close} reload={reload} />
  }
  if (record.businessType.kind === 'space') return <RebindForm record={record} kind={record.businessType.spaceKind} close={close} reload={reload} />
  return null
}

function Instance({ record, standalone, selectObject, latest, onDeleted }: {
  record: BusinessInstance
  standalone: boolean
  selectObject: (ref: EngineeringObjectRef) => void
  /** 重读远端实例；读不到时返回 undefined。 */
  latest: () => Promise<BusinessInstance | undefined>
  onDeleted?: () => void
}) {
  const [draft, setDraft] = useState<Draft>()
  const [removing, setRemoving] = useState(false)
  // 打开前重读远端作为修订基线：上一次保存成功后弹窗即关，缓存此刻可能尚未刷新。
  const open = async (edit: Edit) => setDraft({ edit, record: await latest() ?? record })
  const reload = async () => {
    const remote = await latest()
    if (!remote) return '未能读取远端最新修订，请稍后重试。'
    setDraft(current => current && { ...current, record: remote })
    return '已载入最新修订 #' + remote.revision + '；远端当前状态：' + businessBindingText(remote)
  }
  const { binding, businessType, status, documents } = record
  const invalid = binding?.status === 'invalid'
  const target = binding?.object.kind === 'placement' ? '摆放' : '空间'
  const removable = standalone && binding?.status !== 'bound'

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
      {standalone && binding?.status !== 'bound' && businessType.kind !== 'space' && <button type="button"
        className="btn" data-variant="primary" onClick={() => open({ kind: 'placement-rebind' })}>{invalid ? '重新绑定' : '绑定摆放'}</button>}
      {removable && <button type="button" className="assembly-link" data-variant="danger"
        onClick={() => setRemoving(true)}>删除业务实例</button>}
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
          <button type="button" className="assembly-link" onClick={() => open({ kind: 'document' })}>添加资料</button>
        </div>
        {documents.length ? <ul className="assembly-documents">{documents.map((document, index) => <li key={index}>
          <div><strong>{document.title}</strong><br /><DocumentReference document={document} /></div>
          <div className="assembly-row-actions">
            <button type="button" className="assembly-link" aria-label={'编辑资料 ' + document.title}
              onClick={() => open({ kind: 'document', target: document })}>编辑</button>
            <button type="button" className="assembly-link" data-variant="danger" aria-label={'删除资料 ' + document.title}
              onClick={() => open({ kind: 'document-remove', target: document })}>删除</button>
          </div>
        </li>)}</ul> : <p className="assembly-message">暂无资料。</p>}
      </section>
    </div>
    {draft && <InstanceEditor draft={draft} close={() => setDraft(undefined)} reload={reload} />}
    {removing && <BusinessForm title="删除业务实例" action="删除业务实例" danger close={() => setRemoving(false)}
      reload={reload} onSuccess={onDeleted}
      submit={() => engineeringBusinessApi.remove(record.id, record.revision)}>
      <p>删除后，业务实例「{record.name}」的状态与资料将不可恢复；原摆放或空间不受影响。</p>
      <p className="assembly-message">仍存在有效绑定时服务端会拒绝删除，请先解除绑定。</p>
    </BusinessForm>}
  </section>
}

export default function BusinessDetails({ id, standalone = false, selectObject, onDeleted }: {
  id: string
  standalone?: boolean
  selectObject: (ref: EngineeringObjectRef) => void
  onDeleted?: () => void
}) {
  const detail = useQuery(businessQueries.detail(id))
  // 重取失败时 refetch() 不抛错，只带 isError 返回旧 data；不能把旧修订当成最新修订。
  const latest = async () => {
    const result = await detail.refetch()
    return result.isError ? undefined : result.data
  }
  return <>
    {detail.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(detail.error)} <button type="button" className="assembly-link" onClick={() => void detail.refetch()}>重试读取</button>
    </p>}
    {detail.isPending && <p className="assembly-message" role="status">正在读取业务实例…</p>}
    {detail.data && <Instance key={detail.data.id} record={detail.data} standalone={standalone} selectObject={selectObject}
      latest={latest} onDeleted={onDeleted} />}
  </>
}
