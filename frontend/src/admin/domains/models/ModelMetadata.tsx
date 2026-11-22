import { Spin, Descriptions } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { modelsApi } from '@shared/api/models'

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const size = bytes / Math.pow(1024, i)
  return `${size.toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

export default function ModelMetadata({ versionId }: { versionId: number }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['model-metadata', versionId],
    queryFn: () => modelsApi.getMetadata(versionId),
    enabled: !!versionId,
  })

  if (isLoading) return <Spin size="small" />
  if (error || !data?.data) return <span style={{ color: 'var(--muted)' }}>暂无元数据</span>

  const m = data.data
  return (
    <Descriptions size="small" column={3} bordered>
      <Descriptions.Item label="包围盒">
        {m.boundingBox.size.map((v: number) => v.toFixed(2) + 'm').join(' × ')}
      </Descriptions.Item>
      <Descriptions.Item label="中心点">
        ({m.boundingBox.center.map((v: number) => v.toFixed(2)).join(', ')})
      </Descriptions.Item>
      <Descriptions.Item label="走向">{m.modelAxis} 轴</Descriptions.Item>
      <Descriptions.Item label="节点总数">{m.nodeCount}</Descriptions.Item>
      <Descriptions.Item label="网格数">{m.meshCount}</Descriptions.Item>
      <Descriptions.Item label="材质数">{m.materialCount}</Descriptions.Item>
      <Descriptions.Item label="命名节点">{m.namedNodeCount}</Descriptions.Item>
      <Descriptions.Item label="文件大小">{formatFileSize(m.fileSize)}</Descriptions.Item>
      <Descriptions.Item label="范围">
        ({m.boundingBox.min.map((v: number) => v.toFixed(2)).join(', ')}) ~ (
        {m.boundingBox.max.map((v: number) => v.toFixed(2)).join(', ')})
      </Descriptions.Item>
    </Descriptions>
  )
}
