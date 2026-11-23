import { useState } from 'react'
import { Alert, Button, Descriptions, Select, Table } from 'antd'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { apiClient } from '@shared/api/client'
import { modelApi } from '@shared/api/models'
import { spaceApi } from '../tags/spaceApi'

type MeshRow = { id: number; modelId: number; name: string; nodePath: string }
function numberId(input: string | null) {
  const number = Number(input)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

export default function MeshCatalog() {
  const [params, setParams] = useSearchParams()
  const id = numberId(params.get('modelId'))
  const placementId = numberId(params.get('placementId'))
  const pinnedVersion = numberId(params.get('versionId'))
  const [path, setPath] = useState<string | null>(null)
  const models = useQuery({ queryKey: ['models-list'], queryFn: modelApi.list, enabled: id === null })
  const model = useQuery({ queryKey: ['model', id], queryFn: () => modelApi.get(id!), enabled: id !== null })
  const placement = useQuery({ queryKey: ['placement', placementId], queryFn: () => spaceApi.placement(placementId!), enabled: placementId !== null })
  const saved = placement.data?.data
  const resource = model.data?.data.versions?.find(row => row.id === pinnedVersion) ?? model.data?.data.currentVersion
  const version = pinnedVersion ?? resource?.id
  const meshes = useQuery({ queryKey: ['version-meshes', version], enabled: Boolean(version),
    queryFn: () => apiClient.get<{ data: MeshRow[] }>('/model-versions/' + version + '/meshes') })
  const resolve = useMutation({ mutationFn: (meshPath: string) => spaceApi.locate(placementId!, version!, meshPath) })
  const resolution = resolve.data?.data
  if (id === null) {
    const options = models.data?.data.filter(item => item.currentVersion)
      .map(item => ({ label: item.name, value: item.id })) ?? []
    return <section className="base-card mesh-browser" data-surface="card" aria-labelledby="mesh-browser-heading">
      <h1 id="mesh-browser-heading">网格目录</h1>
      <label className="query-field" htmlFor="mesh-model-select">
        模型
        <Select id="mesh-model-select" showSearch optionFilterProp="label"
          placeholder="选择已发布版本的模型" loading={models.isPending}
          options={options} notFoundContent="没有可选模型"
          onChange={modelId => {
            setPath(null)
            resolve.reset()
            setParams({ modelId: String(modelId) })
          }} />
      </label>
      {models.isError && <Alert type="error" message="无法读取模型列表。" />}
    </section>
  }
  const invalid = model.isError || meshes.isError || placement.isError || Boolean(saved && saved.modelId !== id)
  return (
    <div>
      <Link to={id ? '/models/' + id : '/models'}>返回模型</Link>
      {saved?.spaceId && <Link style={{ marginInlineStart: 12 }} to={'/tags?space=' + saved.spaceId + '&view=placements'}>返回摆放实例</Link>}
      <h2>网格目录</h2>
      {invalid && <Alert type="error" message="无法读取对应模型、实例或网格目录。" />}
      {resource && <p>{model.data?.data.name} · {resource.version}</p>}
      {saved && <p>{saved.name} · {saved.path.map(item => item.name).join(' / ') || '待归属'}</p>}
      {!invalid && <Table rowKey="id" dataSource={meshes.data?.data.filter(row => row.modelId === id) ?? []} loading={meshes.isLoading} columns={[
        { title: '网格名称', dataIndex: 'name' },
        { title: '模型内路径', dataIndex: 'nodePath' },
        { title: '网格编号', dataIndex: 'id' },
        { title: '操作', render: (_, row) => <Button type="link" onClick={() => {
          setPath(row.nodePath)
          if (placementId && version) resolve.mutate(row.nodePath)
        }}>{placementId ? '核对实例定位' : '查看路径'}</Button> },
      ]} />}
      {path && <Descriptions title="选中网格" column={1}>
        <Descriptions.Item label="节点路径">{path}</Descriptions.Item>
        {resolution?.mesh?.nodePath === path && <Descriptions.Item label="实例网格定位">
          {resolution.mesh.status === 'resolved' ? '已匹配实例资源版本' : '引用已失效，请重新选择网格'}
        </Descriptions.Item>}
        {resolution?.positioning.position && <Descriptions.Item label="实例原点">
          {resolution.positioning.position.join(' / ')}
        </Descriptions.Item>}
        {resolve.isError && <Descriptions.Item label="定位">无法核对实例定位。</Descriptions.Item>}
      </Descriptions>}
    </div>
  )
}
