import { useState, useEffect, useMemo } from 'react'
import AssetRangePreviewPanel from './AssetRangePreviewPanel'
import { useParams, useNavigate, Link } from 'react-router-dom'
import {
  Card,
  Descriptions,
  Button,
  Tag,
  Space,
  message,
  Spin,
  Popconfirm,
  Table,
  Drawer,
  Empty,
  Select,
  InputNumber,
  Typography,
} from 'antd'
import {
  ArrowLeftOutlined,
  DownloadOutlined,
  CheckCircleOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { modelApi, modelsApi } from '@shared/api/models'
import { tagsApi } from '@shared/api/tags'
import { sceneContainerApi } from '@shared/api/scene-container'
import {
  buildTagParentById,
  containerRefsModelId,
  modelTagIdsOf,
} from '@shared/utils/container-tag-refs'
import type { Tag as TagType, ModelVersion, SceneContainerRecord } from '@shared/types'
import ModelUpload from './ModelUpload'
import ModelMetadata from './ModelMetadata'

// eslint-disable-next-line react-refresh/only-export-components
export function formatFileSize(bytes: number): string {
  if (!bytes) return '-'
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const size = bytes / Math.pow(1024, i)
  return `${size.toFixed(i === 0 ? 0 : 2)} ${['B', 'KB', 'MB', 'GB'][i]}`
}

// eslint-disable-next-line react-refresh/only-export-components
export const upLabel = (v: string) =>
  ({ y: '朝上+Y', ny: '朝上-Y', z: '朝上+Z', nz: '朝上-Z' })[v] ?? v
// eslint-disable-next-line react-refresh/only-export-components
export const forwardLabel = (v: string) =>
  ({ z: '前进+Z', nz: '前进-Z', x: '前进+X', nx: '前进-X', y: '前进+Y', ny: '前进-Y' })[v] ?? v

const UP_OPTIONS = [
  { value: 'y', label: '朝上+Y' },
  { value: 'ny', label: '朝上-Y' },
  { value: 'z', label: '朝上+Z' },
  { value: 'nz', label: '朝上-Z' },
]
const FORWARD_OPTIONS = [
  { value: 'z', label: '前进+Z' },
  { value: 'nz', label: '前进-Z' },
  { value: 'x', label: '前进+X' },
  { value: 'nx', label: '前进-X' },
  { value: 'y', label: '前进+Y' },
  { value: 'ny', label: '前进-Y' },
]
/** 同一根轴的正负方向互为平行，不能一个朝上、一个前进。 */
const parallelAxes = (upAxis: string, forwardAxis: string) =>
  upAxis.replace(/^n/, '') === forwardAxis.replace(/^n/, '')

export default function ModelDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const modelId = Number(id)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [transform, setTransform] = useState<any>(null)
  const [transformLoading, setTransformLoading] = useState(false)
  const [transformSaving, setTransformSaving] = useState(false)

  const { data: modelRes, isLoading } = useQuery({
    queryKey: ['model', modelId],
    queryFn: () => modelApi.get(modelId),
    enabled: !isNaN(modelId),
  })
  const model = modelRes?.data
  const isInstanceModel = model?._metaModelInfo != null
  const metaInfo = isInstanceModel ? model!._metaModelInfo! : null

  // Task 6：容器引用（只读反查 + 跳转工作台资产页）
  // 2026-08-30：标签组引用（tagRefs）支持——容器引用该模型 = modelRefs 显式 或 tagRefs 标签组命中
  const { data: containersRes } = useQuery({
    queryKey: ['scene-containers'],
    queryFn: () => sceneContainerApi.list(),
  })
  const { data: tagsRes } = useQuery({
    queryKey: ['tags'],
    queryFn: () => tagsApi.list(),
  })
  const parentById = useMemo(
    () =>
      buildTagParentById((tagsRes?.data ?? []) as Array<{ id: number; parentId?: number | null }>),
    [tagsRes],
  )
  const containerRefs = useMemo(
    () =>
      containerRefsModelId(
        modelId,
        modelTagIdsOf(model),
        (containersRes?.data ?? []) as unknown as Array<
          Pick<SceneContainerRecord, 'id' | 'level' | 'definition'>
        >,
        parentById,
      ),
    [containersRes, modelId, model, parentById],
  )

  const publishedVersion = model?.versions?.find(v => v.isCurrent) ?? null
  const siblingVersions = model?.versions ?? []
  const [selectedVersionId, setSelectedVersionId] = useState<number | null>(null)
  const inspectedVersion =
    (selectedVersionId != null
      ? siblingVersions.find(v => v.id === selectedVersionId)
      : null) ??
    publishedVersion ??
    siblingVersions[0] ??
    null
  const currentVersion = inspectedVersion
  // Phase 4：当前标签读模型级（唯一真相源）——Model 类型已含 tags（shared/types/model.ts），无需断言
  const tagsOfCurrent = model?.tags ?? []

  const publishMutation = useMutation({
    mutationFn: (versionId: number) => modelsApi.publish(versionId),
    onSuccess: () => {
      message.success('已发布')
      queryClient.invalidateQueries({ queryKey: ['model', modelId] })
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '发布失败'),
  })

  // 实例模型的坐标系同样读出来展示，只是不可编辑（版本由元模型维护）。
  useEffect(() => {
    if (!currentVersion) return
    setTransformLoading(true)
    import('@shared/api/model-transform')
      .then(({ modelTransformApi }) =>
        modelTransformApi.get(currentVersion.id).then(res => setTransform(res.data)),
      )
      .catch(() => {})
      .finally(() => setTransformLoading(false))
  }, [currentVersion])

  async function saveTransform() {
    if (!transform || !currentVersion) return
    if (parallelAxes(transform.upAxis, transform.forwardAxis)) {
      message.error('朝上方向与前进方向不能平行，请重新选择')
      return
    }
    setTransformSaving(true)
    try {
      const { modelTransformApi } = await import('@shared/api/model-transform')
      await modelTransformApi.update(currentVersion.id, transform)
      message.success('坐标系已保存')
    } catch (err: any) {
      message.error(err?.response?.data?.message || err?.message || '保存失败')
    } finally {
      setTransformSaving(false)
    }
  }

  const deleteVersionMutation = useMutation({
    mutationFn: (versionId: number) => modelsApi.deleteVersion(versionId),
    onSuccess: () => {
      message.success('版本已删除')
      queryClient.invalidateQueries({ queryKey: ['model', modelId] })
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '删除失败'),
  })

  const versionColumns = useMemo(() => {
    const cols: any[] = [
      { title: '版本号', dataIndex: 'version', width: 100 },
      {
        title: '状态',
        width: 80,
        render: (_: unknown, v: ModelVersion) =>
          v.isCurrent ? (
            <Tag color="green" icon={<CheckCircleOutlined />}>
              当前
            </Tag>
          ) : null,
      },
      {
        title: '大小',
        width: 100,
        render: (_: unknown, v: ModelVersion) => formatFileSize(v.fileSize),
      },
      {
        title: '上传时间',
        width: 160,
        render: (_: unknown, v: ModelVersion) => new Date(v.createdAt).toLocaleString('zh-CN'),
      },
      {
        title: '操作',
        width: 200,
        render: (_: unknown, v: ModelVersion) => (
          <Space>
            {v.id !== inspectedVersion?.id && (
              <Button
                size="small"
                type="link"
                onClick={e => {
                  e.stopPropagation()
                  setSelectedVersionId(v.id)
                }}
              >
                查看
              </Button>
            )}
            <Popconfirm
              title="确认发布此版本？"
              description="发布后该版本将替换当前版本"
              onConfirm={e => {
                e?.stopPropagation()
                publishMutation.mutate(v.id)
              }}
              okText="确认"
              cancelText="取消"
            >
              <Button size="small" type="link" onClick={e => e.stopPropagation()}>
                {v.isCurrent ? '重发布' : '发布'}
              </Button>
            </Popconfirm>
            {!v.isCurrent && (
              <Popconfirm
                title="确定删除此版本？"
                onConfirm={() => deleteVersionMutation.mutate(v.id)}
              >
                <Button size="small" type="link" danger>
                  删除
                </Button>
              </Popconfirm>
            )}
          </Space>
        ),
      },
    ]
    if (isInstanceModel) return cols.filter((c: any) => c.title !== '操作')
    return cols
  }, [currentVersion, publishMutation, deleteVersionMutation, isInstanceModel])

  if (isLoading) return <Spin style={{ display: 'block', marginTop: 100 }} />
  if (!model) return <div style={{ padding: 24, color: 'var(--muted)' }}>模型不存在</div>

  return (
    <div>
      <div
        style={{
          marginBottom: 16,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <Button
          type="link"
          icon={<ArrowLeftOutlined />}
          onClick={() => navigate('/models')}
          style={{ padding: 0, fontSize: 14 }}
        >
          返回模型管理
        </Button>
        <Space>
          {currentVersion && (
            <Button
              size="small"
              icon={<DownloadOutlined />}
              onClick={() => {
                modelsApi.getDownloadUrl(currentVersion.id).then(res => {
                  window.open(res.data.downloadUrl, '_blank')
                }).catch((err: any) => message.error(err?.response?.data?.message || '下载失败'))
              }}
            >
              下载
            </Button>
          )}
          {currentVersion && (
            <Button size="small" onClick={() => navigate(`/mesh-manager?modelId=${modelId}`)}>
              Mesh 管理
            </Button>
          )}
          {!isInstanceModel && (
            <Button icon={<UploadOutlined />} onClick={() => setUploadOpen(true)}>
              上传版本
            </Button>
          )}
        </Space>
      </div>

      {/* 实例信息卡片 */}
      {metaInfo && (
        <Card title="实例信息" style={{ marginBottom: 16, background: '#f5f5f5' }}>
          <Descriptions column={2} bordered size="small">
            <Descriptions.Item label="实例编号">{metaInfo.instanceTagName}</Descriptions.Item>
            <Descriptions.Item label="所属元模型">
              <Space>
                {metaInfo.metaModelName}
                <Button
                  type="link"
                  size="small"
                  onClick={() => navigate(`/meta-models/${metaInfo.metaModelId}`)}
                >
                  [查看元模型 →]
                </Button>
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label="元模型版本">{metaInfo.version}</Descriptions.Item>
            <Descriptions.Item label="共享资产归属">
              <Link to={`/meta-models/${metaInfo.metaModelId}`}>前往元模型维护实例与版本</Link>
            </Descriptions.Item>
          </Descriptions>
        </Card>
      )}

      {/* 模型信息 */}
      <Card title={`模型：${model.name}`} style={{ marginBottom: 16 }}>
        <Descriptions column={2} bordered size="small">
          <Descriptions.Item label="模型名称">{model.name}</Descriptions.Item>
          <Descriptions.Item label="版本数">{siblingVersions.length}</Descriptions.Item>
          <Descriptions.Item label="当前发布版本">
            {publishedVersion ? (
              <Tag color="green" icon={<CheckCircleOutlined />}>
                {publishedVersion.version}
              </Tag>
            ) : siblingVersions.length > 0 ? (
              <Tag color="default">未发布（草稿）</Tag>
            ) : (
              <Tag>暂无版本</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="创建时间">
            {new Date(model.createdAt).toLocaleString('zh-CN')}
          </Descriptions.Item>
          <Descriptions.Item label="启用状态">
            {model.enabled === undefined ? '-' : model.enabled
              ? <Tag color="green">已启用</Tag> : <Tag color="default">已停用</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="坐标系">
            {transformLoading ? (
              <Spin size="small" />
            ) : isInstanceModel ? (
              transform ? (
                `${upLabel(transform.upAxis)} / ${forwardLabel(transform.forwardAxis)} / 缩放 ${transform.scale}`
              ) : (
                '-'
              )
            ) : transform ? (
              <Space wrap>
                <Select
                  size="small"
                  aria-label="朝上方向"
                  value={transform.upAxis}
                  style={{ width: 90 }}
                  onChange={v => setTransform({ ...transform, upAxis: v })}
                  options={UP_OPTIONS.map(option => ({ ...option,
                    disabled: parallelAxes(option.value, transform.forwardAxis) }))}
                />
                <Select
                  size="small"
                  aria-label="前进方向"
                  value={transform.forwardAxis}
                  style={{ width: 90 }}
                  onChange={v => setTransform({ ...transform, forwardAxis: v })}
                  options={FORWARD_OPTIONS.map(option => ({ ...option,
                    disabled: parallelAxes(transform.upAxis, option.value) }))}
                />
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>缩放</span>
                <InputNumber
                  size="small"
                  value={transform.scale}
                  min={0.001}
                  max={100}
                  step={0.01}
                  style={{ width: 70 }}
                  onChange={v => setTransform({ ...transform, scale: v ?? 1 })}
                />
                <Button
                  size="small"
                  type="primary"
                  loading={transformSaving}
                  onClick={saveTransform}
                >
                  保存
                </Button>
              </Space>
            ) : (
              '-'
            )}
          </Descriptions.Item>
        </Descriptions>
        <div style={{ marginTop: 12 }}>
          <Space align="center" wrap>
            <span style={{ fontWeight: 500 }}>标签：</span>
            {tagsOfCurrent.length === 0 && <span style={{ color: 'var(--muted)' }}>暂无标签</span>}
            {tagsOfCurrent.map((t: { tag: TagType }) => (
              <Tag key={t.tag.id}>{t.tag.name}</Tag>
            ))}
          </Space>
        </div>
      </Card>

      {/* 版本历史 */}
      <Card title="被引用的场景容器" size="small" style={{ marginBottom: 16 }}>
        {/* D6-F1/F4（t149）：资产范围预览 + 内容转 Assembly 旧范围预览。
          口径 = G4 `resolveSceneContentScope`（**容器/挂载作用域**）。
          I-08（t19）：本处不再是**无源占位** —— 模型详情页按模型维度展示、无容器作用域来源 ⇒
          显式给出原因与去处（**不显示 0**，避免被误读为「范围正确」）。*/}
        {/* 本页只有不可用的占位说明：默认折叠，不占版面。 */}
        <details style={{ marginBottom: 12 }}>
          <summary style={{ cursor: 'pointer', color: 'var(--muted)' }}>资源范围预览说明</summary>
          <div style={{ marginTop: 8 }}>
        <AssetRangePreviewPanel
          scope={null}
          unavailableReason="本页按单个模型展示；资源范围按场景容器统计，请到「场景容器」编辑器的「资源范围」中查看。"
        />
          </div>
        </details>

        <Descriptions column={2} bordered size="small">
          <Descriptions.Item label="容器引用">
            {containerRefs.length > 0 ? (
              <Space wrap>
                {containerRefs.map(c => (
                  <Tag
                    key={c.id}
                    color="green"
                    style={{ cursor: 'pointer', marginBottom: 4 }}
                    onClick={() => location.assign(`/twin/scene-containers?id=${c.id}`)}
                  >
                    {c.id}
                  </Tag>
                ))}
              </Space>
            ) : (
              '-'
            )}
            <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
              此处只展示引用关系；新增或修改引用请到场景容器页
            </Typography.Text>
          </Descriptions.Item>
        </Descriptions>
      </Card>
      <Card title="版本历史" size="small" style={{ marginBottom: 16 }}>
        {siblingVersions.length === 0 ? (
          <Empty description="暂无版本，请上传第一个版本" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <>
            <Table
              dataSource={siblingVersions}
              rowKey="id"
              size="small"
              pagination={{
                defaultPageSize: 10,
                hideOnSinglePage: true,
                showTotal: t => `共 ${t} 个版本`,
                size: 'small',
              }}
              onRow={v => ({
                onClick: () => setSelectedVersionId(v.id),
                style: {
                  cursor: 'pointer',
                  background: v.id === inspectedVersion?.id ? 'var(--color-info-soft)' : undefined,
                },
              })}
              columns={versionColumns}
            />
            {isInstanceModel && (
              <div
                style={{ color: 'var(--muted)', fontSize: 12, marginTop: 8, textAlign: 'center' }}
              >
                版本由元模型管理，不可在此处修改
              </div>
            )}
          </>
        )}
      </Card>

      {/* 当前版本的元数据 */}
      {currentVersion && (
        <Card title={`元数据（${currentVersion.version}）`} size="small">
          <ModelMetadata versionId={currentVersion.id} />
        </Card>
      )}

      {!isInstanceModel && (
        <Drawer
          title="上传版本"
          placement="right"
          size="large"
          open={uploadOpen}
          onClose={() => setUploadOpen(false)}
          destroyOnHidden
        >
          {uploadOpen && (
            <ModelUpload
              modelId={modelId}
              initialName={model.name}
              onSuccess={() => {
                setUploadOpen(false)
                queryClient.invalidateQueries({ queryKey: ['model', modelId] })
              }}
              onCancel={() => setUploadOpen(false)}
            />
          )}
        </Drawer>
      )}
    </div>
  )
}
