import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, App, Button, Form, Input, Modal, Popconfirm, Select, Space as Actions, Tabs } from 'antd'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { isAxiosError } from 'axios'
import { engineeringBusinessApi, subscribeEngineeringAssembly } from '@shared/api/engineeringBusiness'
import { parseVector, spaceApi, type Kind, type Placement, type Space } from '@shared/api/spaceApi'
import { assemblyObjectHref, engineeringObjectKey, safeReturnTo } from '@shared/navigation/engineeringObjects'
import PlacementEditor from './PlacementEditor'
import {
  BindingSummary, BusinessType, ChildSpaces, PlacementRows, bindingWarning, objectType, placementRef, showVector, spaceRef,
} from './SpaceObjectRows'
import WorkbenchTree from './workbench/WorkbenchTree'
import './spaceManagement.css'

const kindName = { tunnel: '隧道单体', line: '线路', segment: '工程段' }
const pending = { unclassified: 0, 'unassigned-assembly': 0, 'no-space': 0, 'broken-reference': 0 }
const childKind = { tunnel: 'line', line: 'segment', segment: null } as const
const spaceKey = ['space-management'] as const
const businessKey = ['space-management-business'] as const
const conflict = (error: unknown) => isAxiosError(error) && error.response?.status === 409
type SpaceDraft = { id?: number; revision?: number; name: string; parentId: number | null; kind: Kind; reference?: Space['reference'] }

function errorMessage(error: unknown) {
  return (error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
    '操作失败，请检查数据配置后重试。'
}

function paramId(value: string | null) {
  const id = Number(value)
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export default function SpaceManagement() {
  const [params, select] = useSearchParams()
  const query = useQueryClient()
  const { message } = App.useApp()
  // 页内切换空间会改写查询串，回跳目标只在进入页面时读一次。
  const [returnTo] = useState(() => safeReturnTo(params.get('returnTo')))
  const [live, setLive] = useState<'connected' | 'disconnected'>('connected')
  const entries = useQuery({ queryKey: [...spaceKey, 'tree'], queryFn: spaceApi.list })
  const tags = useMemo(() => entries.data?.data ?? [], [entries.data])
  const focusedId = paramId(params.get('placement'))
  const placement = useQuery({
    queryKey: [...spaceKey, 'placement', focusedId],
    queryFn: focusedId === undefined ? skipToken : () => spaceApi.placement(focusedId),
  })
  const focused = placement.data?.data
  const owner = focused?.ownership
  const selectedId = owner?.status === 'assigned' ? owner.segmentId : paramId(params.get('space'))
  const selected = selectedId === undefined ? tags.find(row => row.kind === 'tunnel') : tags.find(row => row.id === selectedId)
  const detail = useQuery({
    queryKey: [...spaceKey, 'detail', selected?.id], queryFn: selected ? () => spaceApi.detail(selected.id) : skipToken,
  })
  const unassigned = useQuery({ queryKey: [...spaceKey, 'pending'], queryFn: spaceApi.pending })
  const knownLines = useMemo(() => new Set(tags.filter(row => row.kind === 'line').map(row => row.id)), [tags])
  const view = params.get('view')
  const tab = owner ? (owner.status === 'assigned' ? 'placements' : 'unassigned')
    : view === 'placements' || view === 'unassigned' ? view : 'children'
  const setTab = (nextView: string) => select(selected ? { space: String(selected.id), view: nextView } : { view: nextView })
  const selectedSpace = detail.data?.data
  const children = selectedSpace?.children ?? []
  const assigned = selectedSpace?.placements.filter(row => row.ownership.status === 'assigned') ?? []
  const waiting = unassigned.data?.data ?? []
  const refs = [
    ...(selectedSpace && tab !== 'unassigned' ? [spaceRef(selectedSpace.space)] : []),
    ...(tab === 'children' ? children.map(spaceRef) : (tab === 'placements' ? assigned : waiting).map(placementRef)),
  ]
  const business = useQuery({
    queryKey: [...businessKey, refs],
    queryFn: refs.length ? async () => new Map((await engineeringBusinessApi.summaries(refs))
      .map(summary => [engineeringObjectKey(summary.object), summary] as const)) : skipToken,
  })
  const refreshSpaces = useCallback(() => query.invalidateQueries({ queryKey: spaceKey }), [query])
  const refreshBusiness = useCallback(() => query.invalidateQueries({ queryKey: businessKey }), [query])
  useEffect(() => {
    // 空间变更会连带改变绑定是否有效；分组变更与本页无关。重连后全量补读。
    const refresh = (spaces: boolean) => {
      if (spaces) void refreshSpaces()
      void refreshBusiness()
    }
    return subscribeEngineeringAssembly({
      onChange: change => refresh(change.kind === 'space'),
      onReconnect: () => refresh(true),
      onStatus: setLive,
    })
  }, [refreshSpaces, refreshBusiness])
  const refresh = () => Promise.all([
    refreshSpaces(), refreshBusiness(), ...['meta-models', 'meta-model'].map(key => query.invalidateQueries({ queryKey: [key] })),
  ])

  const [spaceDraft, editSpace] = useState<SpaceDraft | null>(null)
  const [addingPlacement, addPlacement] = useState(false)
  const [treeExpanded, expandTree] = useState(false)
  const [spaceForm] = Form.useForm<SpaceDraft & { referencePosition: string; referenceRotation: string }>()
  const reference = useMutation({ mutationFn: (remove: boolean) => {
    const values = spaceForm.getFieldsValue()
    return spaceApi.save({
      name: values.name?.trim() || spaceDraft!.name,
      kind: spaceDraft!.kind,
      parentId: spaceDraft!.kind === 'tunnel' ? null : (values.parentId ?? spaceDraft!.parentId ?? null),
      expectRevision: spaceDraft!.revision,
      reference: remove ? null : {
        position: parseVector(values.referencePosition),
        rotation: parseVector(values.referenceRotation),
      },
    }, spaceDraft!.id)
  }, onSuccess: async () => { editSpace(null); await refresh() }, onError: error => message.error(errorMessage(error)) })
  const openSpace = (draft: SpaceDraft) => {
    const current = draft.reference
    save.reset()
    reference.reset()
    reloading.reset()
    setReloadNote(undefined)
    spaceForm.setFieldsValue({ ...draft, referencePosition: current?.position.join(', ') ?? '',
      referenceRotation: current?.rotation.join(', ') ?? '0, 0, 0' })
    editSpace(draft)
  }
  const closeSpace = () => {
    save.reset()
    reference.reset()
    reloading.reset()
    setReloadNote(undefined)
    editSpace(null)
  }
  const imported = useMutation({ mutationFn: spaceApi.seed, onSuccess: async response => {
    await refresh()
    message.success('已核对并导入 ' + response.data.spaces + ' 个空间。')
  }, onError: error => message.error(errorMessage(error)) })
  const save = useMutation({ mutationFn: (values: SpaceDraft & { referencePosition?: string; referenceRotation?: string }) => {
    const refPos = values.referencePosition?.trim() ?? ''
    const hasRefEdit = Boolean(spaceDraft?.id) && (refPos.length > 0 || Boolean(spaceDraft?.reference))
    const referencePayload = !hasRefEdit
      ? undefined
      : refPos.length === 0
        ? null
        : {
            position: parseVector(refPos),
            rotation: parseVector(values.referenceRotation?.trim() || '0, 0, 0'),
          }
    return spaceApi.save({
      name: values.name,
      kind: spaceDraft!.kind,
      parentId: values.parentId ?? null,
      expectRevision: spaceDraft!.revision,
      ...(referencePayload !== undefined ? { reference: referencePayload } : {}),
    }, spaceDraft!.id)
  }, onSuccess: async () => { editSpace(null); await refresh() }, onError: error => message.error(errorMessage(error)) })
  // 遇 409 时在弹窗内载入最新修订：只更新提交基线，已填内容不动。
  const [reloadNote, setReloadNote] = useState<string>()
  const reloading = useMutation({ mutationFn: () => spaceApi.detail(spaceDraft!.id!), onSuccess: response => {
    const remote = response.data.space
    editSpace(draft => draft && { ...draft, revision: remote.revision })
    save.reset()
    reference.reset()
    setReloadNote('已载入最新修订 #' + remote.revision + '（远端名称「' + remote.name + '」）；已填内容已保留，保存会覆盖远端修改，请核对后重新保存。')
  } })
  const remove = useMutation({ mutationFn: spaceApi.remove, onSuccess: async () => { select({}); await refresh() },
    onError: error => message.error(errorMessage(error)) })
  const removePlacement = useMutation({ mutationFn: spaceApi.removePlacement, onSuccess: async (_, row) => {
    if (row.id === focusedId) setTab(tab)
    await refresh()
  },
    onError: error => message.error(errorMessage(error)) })
  const scope = (id: number) => {
    select({ space: String(id), view: tags.find(row => row.id === id)?.kind === 'segment' ? 'placements' : 'children' })
  }
  const editPlacement = (id: number) => select({ placement: String(id), edit: '1' })
  const closeEditor = () => {
    if (addingPlacement) addPlacement(false)
    else select(old => {
      const next = new URLSearchParams(old)
      next.delete('edit')
      return next
    }, { replace: true })
  }
  const savedPlacement = async (row: Placement) => {
    closeEditor()
    if (addingPlacement) select({ placement: String(row.id) })
    await refresh()
    const resolved = row.positioning.status === 'resolved'
    const text = resolved ? '归属已保存，定位已校验。' : row.positioning.status === 'unplaced' ? '归属已保存，定位锚点尚未设置。'
      : '归属已保存，定位待处理。请核对所选工程段和定位锚点后重新保存。'
    message.open({ type: resolved || row.positioning.status === 'unplaced' ? 'success' : 'warning',
      content: <span className="space-management-saved">{text}{returnTo &&
        <Button type="link" size="small" href={returnTo}>← 返回装配管理</Button>}</span> })
  }
  const placementRows = { summaries: business.data, focusedId, edit: editPlacement, remove: removePlacement.mutate }
  // 不在生效段序里的工程段不再出现在线路下，其摆放转入待归属；选中它时给出提示和去向。
  const outside = selectedSpace?.space.kind === 'segment' && (
    selectedSpace.placements.some(row => row.ownership.status === 'pending' && row.ownership.reason === 'segment-outside-layout')
    || waiting.some(row => row.ownership.status === 'pending' && row.ownership.reason === 'segment-outside-layout'
      && row.ownership.storedSpaceId === selectedSpace.space.id)
  )

  return (
    <div className="space-management">
      <div className="space-management-heading">
        <h1>空间管理</h1>
        <Actions wrap>
          {returnTo && <Button href={returnTo}>← 返回装配管理</Button>}
          <Button aria-pressed={tab === 'unassigned'} onClick={() => setTab('unassigned')}>待归属摆放（{waiting.length}）</Button>
          <Button onClick={() => imported.mutate()} loading={imported.isPending}>导入已有隧道与线路</Button>
          <Button type="primary" onClick={() => openSpace({ kind: 'tunnel', parentId: null, name: '' })}>新建隧道单体</Button>
        </Actions>
      </div>
      {live === 'disconnected' && <Alert type="warning" showIcon message="实时更新已中断，正在重新连接；恢复后会自动刷新。" />}
      {entries.isError && <Alert type="error" message={errorMessage(entries.error)} />}
      <div className="space-management-grid">
        <aside className="space-management-tree" data-expanded={treeExpanded} data-surface="group" aria-label="空间树">
          <div className="space-management-heading">
            <h2>空间树</h2>
            <Button className="space-management-tree-toggle" aria-controls="space-management-tree-content"
              aria-expanded={treeExpanded} onClick={() => expandTree(open => !open)}>
              {treeExpanded ? '收起空间树' : '展开空间树'}
            </Button>
          </div>
          <div id="space-management-tree-content">
            <WorkbenchTree tags={tags} view="space" scopeId={selected?.id ?? null}
              selectedKey={selected ? 'tag:' + selected.id : null}
              content={tab === 'unassigned' ? 'pending' : tab === 'children' ? 'space' : 'member'}
              pendingKind={tab === 'unassigned' ? 'no-space' : null}
              pendingCounts={{ ...pending, 'no-space': waiting.length }} layoutLineTagIds={knownLines}
              hideLegacyControls
              onScopeChange={id => { if (id !== null) scope(id) }} onSelectEntity={row => { if (row) scope(row.id) }}
              onOpenPending={() => setTab('unassigned')} />
          </div>
        </aside>
        <section data-surface="group" aria-label="空间详情">
          {detail.isError && <Alert type="error" message={errorMessage(detail.error)} />}
          {selectedId !== undefined && entries.isSuccess && !selected && <Alert type="error" message="找不到所选空间。" />}
          {focusedId !== undefined && placement.isPending && <p role="status">正在读取摆放归属…</p>}
          {placement.isError && <Alert type="error" message={errorMessage(placement.error)} />}
          {business.isError && <Alert type="error" message="无法读取业务对象类型和绑定摘要。"
            action={<Button onClick={() => void business.refetch()}>重试读取</Button>} />}
          {tab === 'unassigned' ? <h2>待归属摆放</h2> : selectedSpace && (
            <>
              <div className="space-management-heading">
                <div>
                  <p className="muted">{selectedSpace.path.map(row => row.name).join(' / ')}</p>
                  <h2>{selectedSpace.space.name}</h2>
                  <code className="space-object-ref">{engineeringObjectKey(spaceRef(selectedSpace.space))}</code>
                </div>
                <Actions wrap>
                  <Button href={assemblyObjectHref(spaceRef(selectedSpace.space))}>查看空间的装配详情</Button>
                  {childKind[selectedSpace.space.kind] && <Button onClick={() => openSpace({
                    kind: childKind[selectedSpace.space.kind]!, parentId: selectedSpace.space.id, name: '',
                  })}>新建{kindName[childKind[selectedSpace.space.kind]!]}</Button>}
                  <Button onClick={() => openSpace(selectedSpace.space)}>编辑空间</Button>
                  <Popconfirm title="删除该空间？"
                    description={bindingWarning(business.data?.get(engineeringObjectKey(spaceRef(selectedSpace.space)))?.binding,
                      selectedSpace.space.name)}
                    onConfirm={() => remove.mutate(selectedSpace.space)}>
                    <Button danger>删除空间</Button>
                  </Popconfirm>
                </Actions>
              </div>
              <dl className="space-management-facts">
                <div><dt>装配对象类型</dt><dd>{objectType[selectedSpace.space.kind]}</dd></div>
                <div><dt>业务对象类型</dt><dd><BusinessType object={spaceRef(selectedSpace.space)} summaries={business.data} /></dd></div>
                <div><dt>业务绑定</dt><dd><BindingSummary object={spaceRef(selectedSpace.space)} summaries={business.data} /></dd></div>
                {selectedSpace.segment?.mileage && <div><dt>工程桩号（米）</dt>
                  <dd>{selectedSpace.segment.mileage.start} 至 {selectedSpace.segment.mileage.end}</dd>
                </div>}
                {selectedSpace.segment?.positioning && <div><dt>生效定位</dt>
                  <dd>{showVector([selectedSpace.segment.positioning.offsetX, selectedSpace.segment.positioning.offsetY,
                    selectedSpace.segment.positioning.offsetZ])}{' · ' + selectedSpace.segment.positioning.source}</dd>
                </div>}
                {selectedSpace.space.reference && <div><dt>自定义空间参考点</dt>
                  <dd>{showVector(selectedSpace.space.reference.position)} · 旋转 {showVector(selectedSpace.space.reference.rotation)}</dd>
                </div>}
                {selectedSpace.referencePoint && <div><dt>旧测量参考点</dt>
                  <dd>{showVector([selectedSpace.referencePoint.offsetX, selectedSpace.referencePoint.offsetY, selectedSpace.referencePoint.offsetZ])}</dd>
                </div>}
              </dl>
            </>
          )}
          {outside && tab !== 'unassigned' && <Alert type="warning" showIcon message="当前工程段未纳入线路生效段序，其摆放已转入待归属摆放"
            action={<Button size="small" onClick={() => setTab('unassigned')}>待归属实例</Button>} />}
          <Tabs activeKey={tab} onChange={setTab} items={[
            { key: 'children', label: '空间节点', children: <ChildSpaces rows={children} summaries={business.data} select={scope} /> },
            { key: 'placements', label: '摆放实例', children: (
              <>
                {selected && <Button onClick={() => addPlacement(true)}>添加模型摆放</Button>}
                <PlacementRows rows={assigned} {...placementRows} />
              </>
            ) },
            { key: 'unassigned', label: '待归属实例', children: <>
              {unassigned.isError && <Alert type="error" message={errorMessage(unassigned.error)} />}
              <PlacementRows rows={waiting} {...placementRows} pending />
            </> },
          ]} />
        </section>
      </div>
      <Modal title={spaceDraft?.id ? '编辑空间' : '新建空间'} open={Boolean(spaceDraft)} onCancel={closeSpace}
        onOk={() => spaceForm.submit()} confirmLoading={save.isPending}>
        <Form form={spaceForm} layout="vertical" onFinish={values => { setReloadNote(undefined); reloading.reset(); save.mutate(values) }}>
          <Form.Item name="name" label="空间名称" rules={[{ required: true }]}><Input /></Form.Item>
          {spaceDraft?.kind !== 'tunnel' && <Form.Item name="parentId" label="上级空间" rules={[{ required: true }]}>
            <Select showSearch optionFilterProp="label" options={tags.filter(row =>
              childKind[row.kind] === spaceDraft?.kind).map(row => ({ value: row.id, label: row.name }))} />
          </Form.Item>}
          {spaceDraft?.id && <fieldset>
            <legend>空间参考点</legend>
            <Form.Item name="referencePosition" label="参考点 XYZ（米）"><Input placeholder="例如 0, 0, 0" /></Form.Item>
            <Form.Item name="referenceRotation" label="参考点旋转 XYZ（弧度）"><Input /></Form.Item>
            <Actions>
              <Button onClick={() => { setReloadNote(undefined); reloading.reset(); reference.mutate(false) }} loading={reference.isPending}>保存参考点</Button>
              <Button disabled={!spaceDraft.reference} onClick={() => { setReloadNote(undefined); reloading.reset(); reference.mutate(true) }}>清除自定义参考点</Button>
            </Actions>
          </fieldset>}
          {(conflict(save.error) || conflict(reference.error)) && <Alert type="warning" showIcon
            message={errorMessage(save.error ?? reference.error)}
            action={<Button size="small" loading={reloading.isPending} onClick={() => reloading.mutate()}>载入最新修订</Button>} />}
          {reloading.isError && <Alert type="error" message={errorMessage(reloading.error)} />}
          {reloadNote && <p role="status">{reloadNote}</p>}
        </Form>
      </Modal>
      {addingPlacement && <PlacementEditor target={selected?.kind === 'segment' ? selected.id : undefined} tags={tags}
        close={closeEditor} onSaved={savedPlacement} />}
      {focused && entries.data && params.get('edit') === '1' && <PlacementEditor key={focused.id} placement={focused}
        target={owner?.status === 'assigned' ? owner.segmentId : undefined} tags={tags} close={closeEditor} onSaved={savedPlacement} />}
    </div>
  )
}
