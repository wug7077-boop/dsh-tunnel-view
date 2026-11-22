import { Alert, Table } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { meshesApi } from '@shared/api/meshes'
import { modelApi } from '@shared/api/models'

export default function MeshCatalog() {
  const [params] = useSearchParams()
  const id = Number(params.get('modelId'))
  const valid = Number.isSafeInteger(id) && id > 0
  const model = useQuery({ queryKey: ['model', id], queryFn: () => modelApi.get(id), enabled: valid })
  const meshes = useQuery({ queryKey: ['model-meshes', id], queryFn: () => meshesApi.list(id), enabled: valid })
  return (
    <div>
      <Link to={valid ? '/models/' + id : '/models'}>返回模型</Link>
      <h2>网格目录</h2>
      {(!valid || model.isError || meshes.isError) && <Alert type="error" message="无法读取该模型的网格目录。" />}
      {model.data?.data.currentVersion && <p>{model.data.data.name} · {model.data.data.currentVersion.version}</p>}
      <Table rowKey="id" dataSource={meshes.data?.data ?? []} loading={meshes.isLoading} columns={[
        { title: '网格名称', dataIndex: 'name' },
        { title: '模型内路径', dataIndex: 'nodePath' },
        { title: '网格编号', dataIndex: 'id' },
      ]} />
    </div>
  )
}
