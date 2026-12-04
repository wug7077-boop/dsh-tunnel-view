import { useState } from 'react'
import { Alert, Button, Descriptions, Input, Select, Table } from 'antd'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { apiClient } from '@shared/api/client'
import { modelApi } from '@shared/api/models'
import { spaceApi } from '@shared/api/spaceApi'

type MeshRow = { id: number; modelId: number; name: string; nodePath: string }
type VegetationPrimitive = {
  assetMeshId?: number
  gltfNodeIndex: number
  gltfMeshIndex: number
  primitiveIndex: number
}
type VegetationCatalog = {
  models: Array<{
    modelId: number
    versionId: number
    sha256: string
    meshes: VegetationPrimitive[]
  }>
}
function numberId(input: string | null) {
  const number = Number(input)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}
/** 同一个 primitive 编号会出现在不同节点或 mesh 下，选项值必须三者齐全才能区分。 */
const primitiveKey = (mesh: VegetationPrimitive) =>
  `${mesh.gltfNodeIndex}:${mesh.gltfMeshIndex}:${mesh.primitiveIndex}`

export default function MeshCatalog() {
  const [params, setParams] = useSearchParams()
  const id = numberId(params.get('modelId'))
  const placementId = numberId(params.get('placementId'))
  const pinnedVersion = numberId(params.get('versionId'))
  const [path, setPath] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')
  const [primitiveByMesh, setPrimitiveByMesh] = useState<Record<number, string | undefined>>({})
  const models = useQuery({ queryKey: ['models-list'], queryFn: modelApi.list, enabled: id === null })
  const model = useQuery({ queryKey: ['model', id], queryFn: () => modelApi.get(id!), enabled: id !== null })
  const placement = useQuery({ queryKey: ['placement', placementId], queryFn: () => spaceApi.placement(placementId!), enabled: placementId !== null })
  const saved = placement.data?.data
  const versions = model.data?.data.versions ?? []
  // 指定版本必须属于当前模型：不属于时明确报错，不退回当前版本去读别的模型的网格。
  const pinned = pinnedVersion === null || !model.isSuccess ? undefined
    : versions.find(row => row.id === pinnedVersion)
      ?? (model.data.data.currentVersion?.id === pinnedVersion ? model.data.data.currentVersion : null)
  const foreign = pinned === null
  const resource = pinned ?? model.data?.data.currentVersion
  const version = pinned === null ? null : pinnedVersion ?? resource?.id
  const meshes = useQuery({ queryKey: ['version-meshes', version], enabled: version != null,
    queryFn: () => apiClient.get<{ data: MeshRow[] }>('/model-versions/' + version + '/meshes') })
  const vegetation = useQuery({ queryKey: ['vegetation-admin-catalog'], retry: false,
    queryFn: () => apiClient.get<VegetationCatalog>('/vegetation/admin') })
  const versionSha = resource && 'sha256' in resource ? resource.sha256 : undefined
  const vegetationModel = vegetation.data?.models.find(candidate =>
    candidate.modelId === id && candidate.versionId === version && candidate.sha256 === versionSha)
  const resolve = useMutation({ mutationFn: (meshPath: string) => spaceApi.locate(placementId!, version!, meshPath) })
  const resolution = resolve.data?.data
  const needle = keyword.trim().toLowerCase()
  const rows = (meshes.data?.data.filter(row => row.modelId === id) ?? [])
    .filter(row => !needle || (row.name + ' ' + row.nodePath).toLowerCase().includes(needle))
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
      {/* 已归属的摆放回到所在空间的摆放表；待归属摆放没有空间页，按实例引用回到待归属表。 */}
      {saved && (saved.spaceId && saved.ownership.status === 'assigned'
        ? <Link style={{ marginInlineStart: 12 }} to={'/tags?space=' + saved.spaceId + '&view=placements'}>返回摆放实例</Link>
        : <Link style={{ marginInlineStart: 12 }} to={'/tags?placement=' + saved.id}>返回摆放实例</Link>)}
      <h2>网格目录</h2>
      {foreign
        ? <Alert type="error" message={'版本 #' + pinnedVersion + ' 不属于模型「' + model.data?.data.name + '」，请从模型详情重新选择版本。'} />
        : invalid && <Alert type="error" message="无法读取对应模型、实例或网格目录。" />}
      {resource && <p>{model.data?.data.name} · {resource.version}</p>}
      {saved && <p>{saved.name} · {saved.path.map(item => item.name).join(' / ') || '待归属'}</p>}
      {!invalid && !foreign && <>
        <Input.Search allowClear aria-label="搜索网格" placeholder="按网格名称或模型内路径搜索" style={{ maxWidth: 360, marginBlockEnd: 8 }}
          onChange={event => setKeyword(event.target.value)} />
        <Table rowKey="id" dataSource={rows} loading={meshes.isLoading} locale={{ emptyText: '没有匹配的网格' }} columns={[
          { title: '网格名称', dataIndex: 'name' },
          { title: '模型内路径', dataIndex: 'nodePath' },
          { title: '网格编号', dataIndex: 'id' },
          { title: '操作', render: (_, row) => {
            const primitives = vegetationModel?.meshes.filter(mesh => mesh.assetMeshId === row.id) ?? []
            const chosen = primitives.length === 1 ? primitives[0]
              : primitives.find(mesh => primitiveKey(mesh) === primitiveByMesh[row.id])
            const bindingHref = chosen && versionSha && version ? `/twin/vegetation-config?${new URLSearchParams({
              modelId: String(id), versionId: String(version), sha256: versionSha, assetMeshId: String(row.id),
              gltfNodeIndex: String(chosen.gltfNodeIndex), gltfMeshIndex: String(chosen.gltfMeshIndex),
              primitiveIndex: String(chosen.primitiveIndex),
            })}` : undefined
            return <>
              <Button type="link" onClick={() => {
                setPath(row.nodePath)
                if (placementId && version) resolve.mutate(row.nodePath)
              }}>{placementId ? '核对实例定位' : '查看路径'}</Button>
              {primitives.length > 1 && <Select aria-label={`${row.name} 的 glTF primitive`} placeholder="选择 primitive"
                value={primitiveByMesh[row.id]} style={{ width: 150, marginInlineStart: 8 }}
                options={primitives.map(mesh => ({ value: primitiveKey(mesh),
                  label: `节点 ${mesh.gltfNodeIndex} · mesh ${mesh.gltfMeshIndex} · primitive ${mesh.primitiveIndex}` }))}
                onChange={value => setPrimitiveByMesh(current => ({ ...current, [row.id]: value }))} />}
              {bindingHref && <a href={bindingHref} style={{ marginInlineStart: 8 }}>植被绑定</a>}
            </>
          } },
        ]} />
      </>}
      {path && <Descriptions title="选中网格" column={1}>
        <Descriptions.Item label="节点路径">{path}</Descriptions.Item>
        {resolution?.mesh?.nodePath === path && <Descriptions.Item label="实例网格定位">
          {resolution!.mesh!.status === 'resolved' ? '已匹配实例资源版本' : '引用已失效，请重新选择网格'}
        </Descriptions.Item>}
        {resolution?.positioning.position && <Descriptions.Item label="实例原点">
          {resolution.positioning.position.join(' / ')}
        </Descriptions.Item>}
        {resolve.isError && <Descriptions.Item label="定位">无法核对实例定位。</Descriptions.Item>}
      </Descriptions>}
    </div>
  )
}
