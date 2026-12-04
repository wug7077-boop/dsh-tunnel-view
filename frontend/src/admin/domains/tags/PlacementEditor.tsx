import { useMemo, useState } from 'react'
import { Alert, Button, Form, Input, InputNumber, Modal, Select } from 'antd'
import { useMutation, useQuery } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { modelApi } from '@shared/api/models'
import { parseVector, spaceApi, type Anchor, type Placement, type Space } from '@shared/api/spaceApi'

type FormValues = {
  name: string; modelId: number; spaceId?: number | null; versionId?: number | null; anchorKind: 'none' | Anchor['kind']
  frameId?: number; position?: string; rotation?: string; metres?: string; lateral?: number; vertical?: number; heading?: number
}
export default function PlacementEditor({ placement, target: initialTarget, tags, close, onSaved }: {
  placement?: Placement; target?: number
  tags: Space[]; close: () => void; onSaved: (row: Placement) => Promise<void>
}) {
  // Keep the persisted fields captured when the editor opens.
  const [{ row, target }] = useState(() => ({ row: placement, target: initialTarget }))
  /** 提交用的修订基线；遇 409 在弹窗内载入最新修订后更新，已填内容不动。 */
  const [revision, setRevision] = useState(placement?.revision)
  const [reloadNote, setReloadNote] = useState<string>()
  const [form] = Form.useForm<FormValues>()
  const anchorKind = Form.useWatch('anchorKind', form)
  const watchedSpaceId = Form.useWatch('spaceId', form)
  const spaceId = watchedSpaceId === undefined ? target : (watchedSpaceId ?? undefined)
  const watchedModelId = Form.useWatch('modelId', form)
  const activeModelId = row?.modelId ?? watchedModelId
  const isMetaModelPlacement = row?.metaModelId != null
  const tagsById = useMemo(() => new Map(tags.map(item => [item.id, item])), [tags])
  const segments = useMemo(() => tags.filter(item => item.kind === 'segment').map(item => ({
    value: item.id, label: [item.parentId === null ? undefined : tagsById.get(item.parentId)?.name, item.name].filter(Boolean).join(' / '),
  })), [tags, tagsById])
  const parentOf = (item?: Space) => item?.parentId == null ? undefined : tagsById.get(item.parentId)
  const framesFor = (id: number | undefined) => {
    const segment = id === undefined ? undefined : tagsById.get(id)
    const line = parentOf(segment)
    return [parentOf(line), line, segment].filter((item): item is Space => item !== undefined)
  }
  const frames = framesFor(spaceId)
  const models = useQuery({ queryKey: ['placement-models'], queryFn: modelApi.list, enabled: !row })
  const modelDetail = useQuery({
    queryKey: ['placement-model-versions', activeModelId],
    queryFn: () => modelApi.get(activeModelId!),
    enabled: Boolean(activeModelId),
  })
  const versionOptions = useMemo(() => {
    const versions = (modelDetail.data?.data?.versions ?? []).filter(v => (v as { available?: boolean }).available !== false)
    const opts = versions.map(v => ({
      value: v.id,
      label: `${v.version}${v.isCurrent ? '（当前发布）' : ''} · #${v.id}`,
    }))
    if (row?.assetVersionId && !opts.some(item => item.value === row.assetVersionId)) {
      opts.unshift({ value: row.assetVersionId, label: `已固定版本 #${row.assetVersionId}` })
    }
    return opts
  }, [modelDetail.data, row?.assetVersionId])
  const saved = useMutation({ mutationFn: async (values: FormValues) => {
    const resolvedSpaceId = values.spaceId ?? null
    let anchor: Anchor | null = null
    if (resolvedSpaceId === null) {
      if (values.anchorKind !== 'none') throw new Error('移回待归属时请将定位方式设为「待定位」。')
    } else if (values.anchorKind === 'world') {
      anchor = { kind: 'world', position: parseVector(values.position), rotation: parseVector(values.rotation) }
    } else if (values.anchorKind === 'space') {
      anchor = { kind: 'space', spaceId: values.frameId ?? resolvedSpaceId,
        offset: parseVector(values.position), rotation: parseVector(values.rotation) }
    } else if (values.anchorKind === 'chainage') {
      const line = parentOf(tagsById.get(resolvedSpaceId))
      if (line?.kind !== 'line') throw new Error('桩号定位须选择有归属线路的工程段。')
      anchor = { kind: 'chainage', lineId: line.id, metres: values.metres ?? '', lateral: values.lateral ?? 0,
        vertical: values.vertical ?? 0, heading: values.heading ?? 0 }
    }
    return (await spaceApi.savePlacement({
      name: isMetaModelPlacement ? row?.name : (values.name?.trim() || undefined),
      modelId: values.modelId,
      spaceId: resolvedSpaceId,
      expectRevision: revision,
      assetVersionId: values.versionId ?? null,
      anchor,
    }, row?.id)).data
  }, onSuccess: onSaved })
  const failure = saved.isError && (isAxiosError(saved.error)
    ? saved.error.response?.data?.message ?? '无法保存摆放，请检查连接后重试。'
    : saved.error.message)
  const reloading = useMutation({ mutationFn: () => spaceApi.placement(row!.id!), onSuccess: response => {
    const remote = response.data
    setRevision(remote.revision)
    saved.reset()
    setReloadNote('已载入最新修订 #' + remote.revision + '；远端归属：'
      + (remote.ownership.status === 'assigned' ? remote.path.map(item => item.name).join(' / ') : '待归属')
      + '。已填内容已保留，保存会覆盖远端修改，请核对后重新保存。')
  } })
  const reload = isAxiosError(saved.error) && saved.error.response?.status === 409
    ? { action: <Button size="small" loading={reloading.isPending} onClick={() => reloading.mutate()}>载入最新修订</Button> }
    : undefined
  const anchor = row?.anchor
  return (
    <Modal title={row ? '调整归属与定位' : '添加模型摆放'} open onCancel={close} onOk={() => form.submit()}
      okText={row ? '保存归属' : '添加摆放'} cancelButtonProps={{ 'aria-label': '取消' }} confirmLoading={saved.isPending}>
      {row && <p><code>placement:{row.id}</code></p>}
      {failure && <Alert type="error" message={failure} {...reload} />}
      {reloading.isError && <Alert type="error" message={isAxiosError(reloading.error)
        ? reloading.error.response?.data?.message ?? '无法读取最新修订，请检查连接后重试。' : reloading.error.message} />}
      {reloadNote && <p role="status">{reloadNote}</p>}
      <Form form={form} layout="vertical" initialValues={{
        name: row?.name, spaceId: target, versionId: row?.assetVersionId,
        anchorKind: anchor?.kind ?? 'none',
        frameId: anchor?.kind === 'space' && target !== undefined ? anchor.spaceId : undefined,
        position: anchor?.kind === 'world' ? anchor.position.join(', ') : anchor?.kind === 'space' ? anchor.offset.join(', ') : '',
        rotation: anchor?.kind === 'world' || anchor?.kind === 'space' ? anchor.rotation.join(', ') : '0, 0, 0',
        metres: anchor?.kind === 'chainage' ? String(anchor.metres) : '',
        lateral: anchor?.kind === 'chainage' ? anchor.lateral : 0,
        vertical: anchor?.kind === 'chainage' ? anchor.vertical : 0,
        heading: anchor?.kind === 'chainage' ? anchor.heading : 0,
      }} onValuesChange={changed => {
        if ('modelId' in changed) {
          form.setFieldValue('versionId', undefined)
        }
        if (!('spaceId' in changed)) return
        if (!changed.spaceId) {
          form.setFieldsValue({ anchorKind: 'none', frameId: undefined })
          return
        }
        const frameId = form.getFieldValue('frameId')
        if (frameId !== undefined && !framesFor(changed.spaceId).some(item => item.id === frameId)) {
          form.setFieldValue('frameId', undefined)
        }
      }} onFinish={values => { setReloadNote(undefined); reloading.reset(); saved.mutate(values) }}>
        <Form.Item
          name="name"
          label="摆放实例名称"
          extra={isMetaModelPlacement ? '元模型实例编号由元模型管理统一维护，此处禁止改名。' : undefined}
        >
          <Input placeholder="留空时使用模型名称" disabled={isMetaModelPlacement} />
        </Form.Item>
        {!row && <Form.Item name="modelId" label="模型" rules={[{ required: true }]}>
          <Select aria-label="模型" showSearch optionFilterProp="label" options={(models.data?.data ?? []).filter(model =>
            !model.isInstance).map(model => ({ value: model.id, label: model.name }))} />
        </Form.Item>}
        <Form.Item
          name="spaceId"
          label="归属空间"
          rules={row ? undefined : [{ required: true, message: '请选择归属工程段' }]}
          extra={row ? '清空归属空间可将此摆放移回「待归属摆放」（定位方式将同步重置为待定位）。' : undefined}
        >
          <Select aria-label="归属空间" allowClear={Boolean(row)} showSearch optionFilterProp="label" placeholder="留空移回待归属" options={segments} />
        </Form.Item>
        <Form.Item name="versionId" label="固定资源版本">
          <Select
            aria-label="固定资源版本"
            allowClear
            loading={modelDetail.isLoading}
            placeholder="留空使用当前发布版本"
            options={versionOptions}
            notFoundContent={activeModelId ? '暂无可选已确认版本' : '请先选择模型'}
          />
        </Form.Item>
        <Form.Item name="anchorKind" label="定位方式">
          <Select aria-label="定位方式" disabled={spaceId === undefined} options={[{ value: 'none', label: '待定位' }, { value: 'world', label: '隧道坐标' },
            { value: 'space', label: '空间参考点' }, { value: 'chainage', label: '线路桩号' }]} />
        </Form.Item>
        {anchorKind === 'space' && <Form.Item name="frameId" label="参考空间">
          <Select aria-label="参考空间" allowClear placeholder="默认使用归属空间"
            options={frames.map(item => ({ value: item.id, label: item.name }))} />
        </Form.Item>}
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
