import { useMemo, useState } from 'react'
import { Alert, App, Button, Descriptions, Form, Input, InputNumber, Modal, Popconfirm, Select, Space as Actions, Table, Tabs } from 'antd'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { modelApi } from '@shared/api/models'
import WorkbenchTree from './workbench/WorkbenchTree'
import { spaceApi, type Anchor, type Kind, type Placement, type Space, type Vector } from '@shared/api/spaceApi'
import './spaceManagement.css'

const kindName = { tunnel: '单体隧道', line: '线路', segment: '线段' }
const pending = { unclassified: 0, 'unassigned-assembly': 0, 'no-space': 0, 'broken-reference': 0 }
const childKind = { tunnel: 'line', line: 'segment', segment: null } as const
type SpaceDraft = { id?: number; revision?: number; name: string; parentId: number | null; kind: Kind }
type PlacementDraft = { row?: Placement; target: number | null }
function errorMessage(error: unknown) {
  return (error as { response?: { data?: { message?: string } } })?.response?.data?.message ??
    '操作失败，请检查数据配置后重试。'
}
const showVector = (values: number[]) => values.map(value => value.toFixed(3)).join('，')

export default function SpaceManagement() {
  const [params, select] = useSearchParams()
  const query = useQueryClient()
  const { message } = App.useApp()
  const entries = useQuery({ queryKey: ['tunnel-spaces'], queryFn: spaceApi.list })
  const tags = useMemo(() => entries.data?.data ?? [], [entries.data])
  const selected = tags.find(row => row.id === Number(params.get('space'))) ?? tags.find(row => row.kind === 'tunnel')
  const detail = useQuery({ queryKey: ['tunnel-space', selected?.id],
    queryFn: () => spaceApi.detail(selected!.id), enabled: Boolean(selected) })
  const unassigned = useQuery({ queryKey: ['unassigned-placements'], queryFn: spaceApi.unassigned })
  const knownLines = useMemo(() => new Set(tags.filter(row => row.kind === 'line').map(row => row.id)), [tags])
  const tab = ['children', 'placements', 'unassigned'].includes(params.get('view') ?? '') ? params.get('view')! : 'children'
  const setTab = (view: string) => select(old => {
    const next = new URLSearchParams(old)
    next.set('view', view)
    return next
  })
  const [spaceDraft, editSpace] = useState<SpaceDraft | null>(null)
  const [placementDraft, editPlacement] = useState<PlacementDraft | null>(null)
  const [spaceForm] = Form.useForm<SpaceDraft & { referencePosition: string; referenceRotation: string }>()
  const reference = useMutation({ mutationFn: (remove: boolean) => {
    const current = selectedSpace!.space
    return spaceApi.save({ expectRevision: current.revision, reference: remove ? null : {
      position: parseVector(spaceForm.getFieldValue('referencePosition')),
      rotation: parseVector(spaceForm.getFieldValue('referenceRotation')),
    } }, current.id)
  }, onSuccess: async () => { editSpace(null); await refresh() }, onError: error => message.error(errorMessage(error)) })
  const openSpace = (draft: SpaceDraft) => {
    const current = tags.find(row => row.id === draft.id)?.reference
    spaceForm.setFieldsValue({ ...draft, referencePosition: current?.position.join(', ') ?? '',
      referenceRotation: current?.rotation.join(', ') ?? '0, 0, 0' })
    editSpace(draft)
  }
  const selectedSpace = detail.data?.data
  const refresh = () => Promise.all(['tunnel-spaces', 'tunnel-space', 'unassigned-placements', 'meta-models', 'meta-model']
    .map(key => query.invalidateQueries({ queryKey: [key] })))
  const imported = useMutation({ mutationFn: spaceApi.seed, onSuccess: async response => {
    await refresh()
    message.success('已核对并导入 ' + response.data.spaces + ' 个空间。')
  }, onError: error => message.error(errorMessage(error)) })
  const save = useMutation({ mutationFn: (values: SpaceDraft) => spaceApi.save({
    name: values.name, kind: spaceDraft!.kind, parentId: values.parentId ?? null, expectRevision: spaceDraft!.revision,
  }, spaceDraft!.id), onSuccess: async () => { editSpace(null); await refresh() }, onError: error => message.error(errorMessage(error)) })
  const remove = useMutation({ mutationFn: spaceApi.remove, onSuccess: async () => { select({}); await refresh() },
    onError: error => message.error(errorMessage(error)) })
  const removePlacement = useMutation({ mutationFn: spaceApi.removePlacement, onSuccess: refresh,
    onError: error => message.error(errorMessage(error)) })
  const scope = (id: number) => {
    select({ space: String(id), view: tags.find(row => row.id === id)?.kind === 'segment' ? 'placements' : 'children' })
  }
  const rows = (items: Placement[]) => (
    <Table rowKey="id" size="small" dataSource={items} pagination={{ pageSize: 12 }} locale={{ emptyText: '暂无摆放实例' }} columns={[
      { title: '摆放实例', dataIndex: 'name' },
      { title: '归属空间', render: (_, row) => row.path.map(item => item.name).join(' / ') || '待分配' },
      { title: '模型与版本', render: (_, row) => (
        <Actions wrap>
          <Link to={'/models/' + row.modelId}>{row.model.name}</Link>
          {row.resource && <Link to={'/mesh-manager?modelId=' + row.modelId + '&placementId=' + row.id + '&versionId=' + row.resource.id}>
            {row.resource.version} · {row.resource.meshCount} 个网格
          </Link>}
        </Actions>
      ) },
      { title: '定位', render: (_, row) => row.positioning.position ? showVector(row.positioning.position) : row.positioning.message },
      { title: '操作', render: (_, row) => (
        <Actions wrap>
          <Button type="link" onClick={() => editPlacement({ row, target: row.spaceId ?? selected?.id ?? null })}>调整归属与定位</Button>
          {!row.metaModelId && <Popconfirm title="删除该摆放实例？" onConfirm={() => removePlacement.mutate(row)}>
            <Button type="link" danger>删除</Button>
          </Popconfirm>}
        </Actions>
      ) },
    ]} />
  )

  return (
    <div className="space-management">
      <div className="space-management-heading">
        <h1>空间管理</h1>
        <Actions wrap>
          <Button onClick={() => imported.mutate()} loading={imported.isPending}>导入已有隧道与线路</Button>
          <Button type="primary" onClick={() => openSpace({ kind: 'tunnel', parentId: null, name: '' })}>新建单体隧道</Button>
        </Actions>
      </div>
      {entries.isError && <Alert type="error" message={errorMessage(entries.error)} />}
      <div className="space-management-grid">
        <aside data-surface="group" aria-label="空间树">
          <WorkbenchTree tags={tags} view="space" scopeId={selected?.id ?? null}
            selectedKey={selected ? 'tag:' + selected.id : null}
            content={tab === 'children' ? 'space' : 'member'} pendingKind={tab === 'unassigned' ? 'no-space' : null}
            pendingCounts={{ ...pending, 'no-space': unassigned.data?.data.length ?? 0 }} layoutLineTagIds={knownLines}
            onScopeChange={id => { if (id !== null) scope(id) }} onSelectEntity={row => { if (row) scope(row.id) }}
            onOpenPending={() => setTab('unassigned')} />
        </aside>
        <section data-surface="group" aria-label="空间详情">
          {detail.isError && <Alert type="error" message={errorMessage(detail.error)} />}
          {selectedSpace && (
            <>
              <div className="space-management-heading">
                <div><h2>{selectedSpace.space.name}</h2><p className="muted">{selectedSpace.path.map(row => row.name).join(' / ')}</p></div>
                <Actions wrap>
                  {childKind[selectedSpace.space.kind] && <Button onClick={() => openSpace({
                    kind: childKind[selectedSpace.space.kind]!, parentId: selectedSpace.space.id, name: '',
                  })}>新建{kindName[childKind[selectedSpace.space.kind]!]}</Button>}
                  <Button onClick={() => openSpace(selectedSpace.space)}>编辑空间</Button>
                  <Popconfirm title="删除该空间？" onConfirm={() => remove.mutate(selectedSpace.space)}>
                    <Button danger>删除空间</Button>
                  </Popconfirm>
                </Actions>
              </div>
              <Descriptions size="small" bordered column={1}>
                <Descriptions.Item label="空间类型">{kindName[selectedSpace.space.kind]}</Descriptions.Item>
                {selectedSpace.segment?.mileage && <Descriptions.Item label="工程桩号（米）">
                  {selectedSpace.segment.mileage.start} 至 {selectedSpace.segment.mileage.end}
                </Descriptions.Item>}
                {selectedSpace.segment?.positioning && <Descriptions.Item label="生效定位">
                  {showVector([selectedSpace.segment.positioning.offsetX, selectedSpace.segment.positioning.offsetY,
                    selectedSpace.segment.positioning.offsetZ])}
                  {' · ' + selectedSpace.segment.positioning.source}
                </Descriptions.Item>}
                {selectedSpace.space.reference && <Descriptions.Item label="自定义空间参考点">
                  {showVector(selectedSpace.space.reference.position)} · 旋转 {showVector(selectedSpace.space.reference.rotation)}
                </Descriptions.Item>}
                {selectedSpace.referencePoint && <Descriptions.Item label="旧测量参考点">
                  {showVector([selectedSpace.referencePoint.offsetX, selectedSpace.referencePoint.offsetY, selectedSpace.referencePoint.offsetZ])}
                </Descriptions.Item>}
              </Descriptions>
            </>
          )}
          <Tabs activeKey={tab} onChange={setTab} items={[
            { key: 'children', label: '空间节点', children: (
              <Table dataSource={selectedSpace?.children ?? []} rowKey="id" size="small" pagination={{ pageSize: 12 }} columns={[
                { title: '名称', render: (_, row) => <Button type="link" onClick={() => scope(row.id)}>{row.name}</Button> },
                { title: '类型', render: (_, row) => kindName[row.kind] },
              ]} />
            ) },
            { key: 'placements', label: '摆放实例', children: (
              <>
                {selected && <Button onClick={() => editPlacement({ target: selected.id })}>添加模型摆放</Button>}
                {rows(selectedSpace?.placements ?? [])}
              </>
            ) },
            { key: 'unassigned', label: '待归属实例', children: rows(unassigned.data?.data ?? []) },
          ]} />
        </section>
      </div>
      <Modal title={spaceDraft?.id ? '编辑空间' : '新建空间'} open={Boolean(spaceDraft)} onCancel={() => editSpace(null)}
        onOk={() => spaceForm.submit()} confirmLoading={save.isPending}>
        <Form form={spaceForm} layout="vertical" onFinish={values => save.mutate(values)}>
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
              <Button onClick={() => reference.mutate(false)} loading={reference.isPending}>保存参考点</Button>
              <Button disabled={!selectedSpace?.space.reference} onClick={() => reference.mutate(true)}>清除自定义参考点</Button>
            </Actions>
          </fieldset>}
        </Form>
      </Modal>
      {placementDraft && <PlacementEditor draft={placementDraft} tags={tags}
        close={() => editPlacement(null)} onSaved={async () => { editPlacement(null); await refresh() }} />}
    </div>
  )
}

type FormValues = {
  name: string; modelId: number; spaceId: number; versionId?: number; anchorKind: 'none' | Anchor['kind']
  position?: string; rotation?: string; metres?: string; lateral?: number; vertical?: number; heading?: number
}
function parseVector(value: string | undefined): Vector {
  const pieces = (value ?? '').split(/[,，]/).map(text => text.trim())
  if (pieces.length !== 3 || pieces.some(text => !text || !Number.isFinite(Number(text)))) {
    throw new Error('请用逗号分隔三个有效数字。')
  }
  return pieces.map(Number) as Vector
}
function PlacementEditor({ draft, tags, close, onSaved }: {
  draft: PlacementDraft; tags: Space[]; close: () => void; onSaved: () => Promise<void>
}) {
  const [form] = Form.useForm<FormValues>()
  const anchorKind = Form.useWatch('anchorKind', form)
  const row = draft.row
  const { message } = App.useApp()
  const models = useQuery({ queryKey: ['placement-models'], queryFn: modelApi.list, enabled: !row })
  const saved = useMutation({ mutationFn: async (values: FormValues) => {
    let anchor: Anchor | null = null
    if (values.anchorKind === 'world') {
      anchor = { kind: 'world', position: parseVector(values.position), rotation: parseVector(values.rotation) }
    } else if (values.anchorKind === 'space') {
      anchor = { kind: 'space', spaceId: values.spaceId, offset: parseVector(values.position), rotation: parseVector(values.rotation) }
    } else if (values.anchorKind === 'chainage') {
      const owner = tags.find(item => item.id === values.spaceId)
      const lineId = owner?.kind === 'line' ? owner.id : owner?.kind === 'segment' ? owner.parentId : null
      if (!lineId) throw new Error('桩号定位须归属线路或线段。')
      anchor = { kind: 'chainage', lineId, metres: values.metres ?? '', lateral: values.lateral ?? 0,
        vertical: values.vertical ?? 0, heading: values.heading ?? 0 }
    }
    return spaceApi.savePlacement({ name: values.name?.trim() || undefined, modelId: values.modelId, spaceId: values.spaceId,
      expectRevision: row?.revision, assetVersionId: values.versionId ?? null, anchor }, row?.id)
  }, onSuccess: onSaved, onError: error => {
    const response = (error as { response?: unknown })?.response
    message.error(response ? errorMessage(error) : (error as Error).message)
  } })
  const anchor = row?.anchor
  return (
    <Modal title={row ? '调整归属与定位' : '添加模型摆放'} open onCancel={close} onOk={() => form.submit()} confirmLoading={saved.isPending}>
      <Form form={form} layout="vertical" initialValues={{
        name: row?.name, spaceId: draft.target ?? undefined, versionId: row?.assetVersionId,
        anchorKind: anchor?.kind ?? 'none',
        position: anchor?.kind === 'world' ? anchor.position.join(', ') : anchor?.kind === 'space' ? anchor.offset.join(', ') : '',
        rotation: anchor?.kind === 'world' || anchor?.kind === 'space' ? anchor.rotation.join(', ') : '0, 0, 0',
        metres: anchor?.kind === 'chainage' ? String(anchor.metres) : '',
        lateral: anchor?.kind === 'chainage' ? anchor.lateral : 0,
        vertical: anchor?.kind === 'chainage' ? anchor.vertical : 0,
        heading: anchor?.kind === 'chainage' ? anchor.heading : 0,
      }} onFinish={values => saved.mutate(values)}>
        <Form.Item name="name" label="摆放实例名称"><Input placeholder="留空时使用模型名称" /></Form.Item>
        {!row && <Form.Item name="modelId" label="模型" rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" options={(models.data?.data ?? []).filter(model =>
            !model.isInstance).map(model => ({ value: model.id, label: model.name }))} />
        </Form.Item>}
        <Form.Item name="spaceId" label="归属空间" rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" options={tags.map(item => ({
            value: item.id, label: item.name + ' · ' + kindName[item.kind],
          }))} />
        </Form.Item>
        <Form.Item name="versionId" label="固定资源版本 ID"><InputNumber placeholder="留空使用当前发布版本" min={1} /></Form.Item>
        <Form.Item name="anchorKind" label="定位方式">
          <Select options={[{ value: 'none', label: '待定位' }, { value: 'world', label: '隧道坐标' },
            { value: 'space', label: '所属空间参考点' }, { value: 'chainage', label: '线路桩号' }]} />
        </Form.Item>
        {(anchorKind === 'world' || anchorKind === 'space') && <>
          <Form.Item name="position" label={anchorKind === "space" ? "局部偏移 XYZ（米）" : "位置 XYZ（米）"}><Input /></Form.Item>
          <Form.Item name="rotation" label="旋转 XYZ（弧度）"><Input /></Form.Item>
        </>}
        {anchorKind === 'chainage' && <>
          <Form.Item name="metres" label="工程桩号"><Input placeholder="K8+005 或 8005" /></Form.Item>
          <Form.Item name="lateral" label="横向偏移（米，沿增桩方向向右为正）"><InputNumber /></Form.Item>
          <Form.Item name="vertical" label="高程偏移（米）"><InputNumber /></Form.Item>
          <Form.Item name="heading" label="朝向偏角（度）"><InputNumber /></Form.Item>
        </>}
      </Form>
    </Modal>
  )
}
