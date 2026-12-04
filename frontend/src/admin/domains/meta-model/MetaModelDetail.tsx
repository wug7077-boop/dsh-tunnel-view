import ReducedMotionProvider from '../../components/ReducedMotionProvider'
import RouteSearchBridge from '../../components/RouteSearchBridge'
import { useState, useRef, useMemo } from 'react'
import { useParams, Link, useSearchParams } from 'react-router-dom'
import {
  Alert,
  Card,
  Tabs,
  Table,
  Button,
  Modal,
  Input,
  message,
  Upload,
  Space,
  Tag,
  Popconfirm,
  Select,
  Switch,
  Progress,
  Tooltip,
} from 'antd'
import { UploadOutlined, PlusOutlined, LinkOutlined } from '@ant-design/icons'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { metaModelsApi } from '@shared/api/meta-models'
import { spaceApi, type Anchor } from '@shared/api/spaceApi'
import { tagsApi } from '@shared/api/tags'
import { modelApi } from '@shared/api/models'
import { uploadFileWithProgress } from '@shared/utils/upload'
import { formatFileSize } from '@shared/utils/format'
import type { TagWithCount } from '@shared/types'
import type { MetaModelDetail, MetaModelVersion, MetaModelInstance } from '@shared/types/meta-model'
import ModuleEditorPanel from './components/ModuleEditorPanel'
import {
} from '@shared/navigation/pipelineContext'
import './metaModelDetail.css'

/** G2/F3：模块定义面 provider 选择（与 Assembly 页同口径；默认 http，`?provider=mock` 切夹具） */
function moduleProviderKindFromLocation(): 'mock' | 'http' {
  if (typeof window === 'undefined') return 'http'
  return new URLSearchParams(window.location.search).get('provider') === 'mock' ? 'mock' : 'http'
}

function MetaModelDetailPageContents() {
  const { id } = useParams<{ id: string }>()
  const metaModelId = Number(id)
  /**
   * 切片 C（assembly-object-workbench-ui-01）：聚合侧「查看部件定义」入口以
   * `returnTo=<encodeURIComponent(应用内URL)>` 带来回跳目标。经 react-router 查询参数读取
   * （HashRouter 下查询串在 hash 内，`window.location.search` 取不到）；存在 ⇒ 模块定义 Tab
   * 以「部件定义」独立工作面（standalone）承载并默认激活。
   */
  const [searchParams] = useSearchParams()
  const returnTo = searchParams.get('returnTo')
  // 对象配置线深链（P1 上下文承接）：`?instanceId=N` ⇒ 默认激活「实例管理」页签并高亮该行
  const highlightInstanceId = Number(searchParams.get('instanceId')) || null

  const { data: detailRes } = useQuery({
    queryKey: ['meta-model', metaModelId],
    queryFn: () => metaModelsApi.get(metaModelId),
    enabled: !!metaModelId,
  })
  const detail: MetaModelDetail | null = detailRes?.data ?? null

  const queryClient = useQueryClient()
  const [prefixOpen, setPrefixOpen] = useState(false)
  const [prefixValue, setPrefixValue] = useState('')
  const [nameOpen, setNameOpen] = useState(false)
  const [nameValue, setNameValue] = useState('')
  const updatePrefixMutation = useMutation({
    mutationFn: (codePrefix: string) => metaModelsApi.update(metaModelId, { codePrefix }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setPrefixOpen(false)
      message.success('实例代号前缀已更新')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '更新失败'),
  })

  const updateNameMutation = useMutation({
    mutationFn: (name: string) => metaModelsApi.update(metaModelId, { name }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setNameOpen(false)
      message.success('名称已更新')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '更新失败'),
  })

  const updateDecorativeMutation = useMutation({
    mutationFn: (isDecorative: boolean) => metaModelsApi.update(metaModelId, { isDecorative }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      message.success('装饰构件标记已更新')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '更新失败'),
  })

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <Link to="/meta-models" style={{ marginRight: 8 }}>
          &larr; 返回元模型列表
        </Link>
        <h2 style={{ display: 'inline', marginLeft: 8 }}>元模型: {detail?.name ?? '加载中...'}</h2>
        <Button
          type="link"
          size="small"
          onClick={() => {
            setNameValue(detail?.name ?? '')
            setNameOpen(true)
          }}
        >
          修改名称
        </Button>
      </div>
      <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ color: 'var(--ink-soft)' }}>
          实例代号前缀:{' '}
          {detail?.codePrefix ?? <span style={{ color: 'var(--faint)' }}>（未设置）</span>}
        </span>
        <Button
          type="link"
          size="small"
          onClick={() => {
            setPrefixValue(detail?.codePrefix ?? '')
            setPrefixOpen(true)
          }}
        >
          修改
        </Button>
      </div>
      <Alert
        type="info"
        message="装配业务编码由类型编码配置统一生成，元模型不再提供覆盖设置。实例代号前缀仍仅影响实例标签。"
      />
      <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ color: 'var(--ink-soft)' }}>
          纯装饰构件（大屏 InstancedMesh 合并渲染，无 hover/选中交互；装饰实例无需再配置 Mesh
          可选或拾取策略）
        </span>
        <Switch
          checked={detail?.isDecorative ?? false}
          loading={updateDecorativeMutation.isPending}
          onChange={v => updateDecorativeMutation.mutate(v)}
        />
        <Tag color="orange">TerrainBend 顶点弯曲：跳过不执行</Tag>
      </div>

      <Tabs
        defaultActiveKey={
          returnTo ? 'modules' : highlightInstanceId !== null ? 'instances' : 'versions'
        }
        items={[
          {
            key: 'versions',
            label: '版本管理',
            children: <VersionTab metaModelId={metaModelId} detail={detail} />,
          },
          {
            key: 'instances',
            label: '实例管理',
            children: (
              <InstanceTab
                metaModelId={metaModelId}
                detail={detail}
                highlightInstanceId={highlightInstanceId}
              />
            ),
          },
          {
            key: 'modules',
            label: '模块定义',
            children: (
              <ModuleEditorPanel
                metaModelId={metaModelId}
                modelId={detail?.currentVersion?.modelId ?? null}
                versionKey={detail?.currentVersion?.id ?? null}
                providerKind={moduleProviderKindFromLocation()}
                standalone={returnTo != null}
                returnTo={returnTo}
              />
            ),
          },
        ]}
      />

      <Modal
        title="修改实例代号前缀"
        open={prefixOpen}
        onCancel={() => setPrefixOpen(false)}
        onOk={() => updatePrefixMutation.mutate(prefixValue.trim())}
        confirmLoading={updatePrefixMutation.isPending}
      >
        <div style={{ marginBottom: 4 }}>实例代号前缀（实例编号前缀，可随时修改）</div>
        <Input
          placeholder="如：摄像机"
          value={prefixValue}
          onChange={e => setPrefixValue(e.target.value)}
        />
      </Modal>

      <Modal
        title="修改元模型名称"
        open={nameOpen}
        onCancel={() => setNameOpen(false)}
        onOk={() => {
          if (!nameValue.trim()) {
            message.warning('请输入名称')
            return
          }
          updateNameMutation.mutate(nameValue.trim())
        }}
        confirmLoading={updateNameMutation.isPending}
      >
        <div style={{ marginBottom: 4 }}>元模型名称</div>
        <Input
          placeholder="如：摄像机"
          value={nameValue}
          onChange={e => setNameValue(e.target.value)}
          onPressEnter={() => {
            if (!nameValue.trim()) return
            updateNameMutation.mutate(nameValue.trim())
          }}
        />
      </Modal>
    </div>
  )
}

// ========== 版本管理 Tab ==========

function VersionTab({
  metaModelId,
  detail,
}: {
  metaModelId: number
  detail: MetaModelDetail | null
}) {
  const queryClient = useQueryClient()
  const fileRef = useRef<File | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadVersion, setUploadVersion] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const abortRef = useRef<AbortController | null>(null)

  const versions = detail?.versions ?? []

  const publishMutation = useMutation({
    mutationFn: (versionId: number) => metaModelsApi.publish(metaModelId, versionId),
    onSuccess: res => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      message.success(res.data?.message || '发布成功')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '发布失败'),
  })

  function closeUpload() {
    setUploadOpen(false)
    setUploadVersion('')
    fileRef.current = null
    setUploadProgress(0)
  }

  function handleUploadCancel() {
    if (uploading) {
      abortRef.current?.abort()
      return
    }
    closeUpload()
  }

  async function handleUpload() {
    const file = fileRef.current
    if (!file) {
      message.warning('请选择文件')
      return
    }
    setUploading(true)
    setUploadProgress(0)
    const abort = new AbortController()
    abortRef.current = abort
    try {
      const res = await metaModelsApi.presignUpload(metaModelId, {
        fileName: file.name,
        fileSize: file.size,
        version: uploadVersion || undefined,
      })
      // 预签名上传资产：XHR 上报字节级进度，支持 aborted 取消
      await uploadFileWithProgress(file, res.data.uploadUrl, {
        onProgress: setUploadProgress,
        signal: abort.signal,
      })
      await metaModelsApi.confirmUpload(res.data.id)
      message.success('上传成功')
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      closeUpload()
    } catch (err: any) {
      if (err?.name === 'AbortError') message.info('已取消上传')
      else message.error(err?.response?.data?.message || err?.message || '上传失败')
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  const versionColumns = [
    { title: '版本', dataIndex: 'version', key: 'version' },
    {
      title: '文件大小',
      dataIndex: 'fileSize',
      key: 'fileSize',
      render: (v: number | null) => (v ? formatFileSize(v) : '-'),
    },
    {
      title: '状态',
      dataIndex: 'isCurrent',
      key: 'isCurrent',
      render: (v: boolean) => (v ? <Tag color="green">当前</Tag> : <Tag>旧版本</Tag>),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      render: (v: string) => (v ? new Date(v).toLocaleString() : '-'),
    },
    {
      title: '操作',
      key: 'actions',
      render: (_: any, record: MetaModelVersion) => (
        <Space>
          {!record.isCurrent && (
            <Popconfirm
              title="发布后将自动更新所有实例标签的模型引用"
              onConfirm={() => publishMutation.mutate(record.id)}
            >
              <a>发布</a>
            </Popconfirm>
          )}
          <a
            onClick={async () => {
              try {
                const res = await metaModelsApi.getDownloadUrl(record.id)
                const { downloadUrl } = res.data as unknown as { downloadUrl: string }
                if (downloadUrl) window.open(downloadUrl, '_blank')
              } catch {
                message.error('获取下载链接失败')
              }
            }}
          >
            下载
          </a>
        </Space>
      ),
    },
  ]

  return (
    <Card
      title="版本列表"
      extra={
        <Button icon={<UploadOutlined />} onClick={() => setUploadOpen(true)}>
          上传新版本
        </Button>
      }
    >
      <Table
        dataSource={versions}
        columns={versionColumns}
        rowKey="id"
        pagination={{
          defaultPageSize: 10,
          pageSizeOptions: [10, 20, 50],
          showSizeChanger: true,
          showTotal: t => `共 ${t} 个版本`,
          size: 'small',
        }}
        loading={!detail}
      />

      <Modal
        title="上传新版本"
        open={uploadOpen}
        onCancel={handleUploadCancel}
        onOk={handleUpload}
        confirmLoading={uploading}
      >
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4 }}>版本号（可选，留空自动生成）</div>
          <Input
            placeholder="v2"
            value={uploadVersion}
            onChange={e => setUploadVersion(e.target.value)}
          />
        </div>
        <div>
          <div style={{ marginBottom: 4 }}>GLB 文件</div>
          <Upload
            accept=".glb"
            beforeUpload={file => {
              fileRef.current = file
              return false
            }}
            maxCount={1}
            onRemove={() => {
              fileRef.current = null
            }}
          >
            <Button icon={<UploadOutlined />}>选择文件</Button>
          </Upload>
        </div>
        {uploading && (
          <Progress
            percent={uploadProgress}
            status={uploadProgress > 0 ? 'active' : 'normal'}
            style={{ marginTop: 12 }}
          />
        )}
      </Modal>
    </Card>
  )
}

// ========== 实例管理 Tab ==========

/** 实例表行数超过它才显示搜索框；更少的实例直接翻看。 */
const denseInstances = 12

function InstanceTab({
  metaModelId,
  detail,
  highlightInstanceId,
}: {
  metaModelId: number
  detail: MetaModelDetail | null
  /** 对象配置线深链高亮（?instanceId=；命中行加底色，不改变列表数据） */
  highlightInstanceId?: number | null
}) {
  const queryClient = useQueryClient()
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchStartInput, setBatchStartInput] = useState('') // 留空=自动递增
  const [batchCount, setBatchCount] = useState(10)
  const [singleOpen, setSingleOpen] = useState(false)
  const [singleCode, setSingleCode] = useState('') // 编号,留空=自动递增
  const [parentOpen, setParentOpen] = useState(false)
  const [parentTarget, setParentTarget] = useState<MetaModelInstance | null>(null)
  const [parentId, setParentId] = useState<number | undefined>(undefined)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<MetaModelInstance | null>(null)
  const [renameCode, setRenameCode] = useState('')

  const { data: tagsRes } = useQuery({
    queryKey: ['tags'],
    queryFn: () => tagsApi.list(),
  })
  const allTags: TagWithCount[] = useMemo(() => tagsRes?.data ?? [], [tagsRes?.data])

  const instances = detail?.instances ?? []
  // 实例已带共享模板模型摘要；缺省时再按模板当前版本查一次，消除逐行 N+1 请求。
  const templateModelId = detail?.currentVersion?.modelId ?? null
  const needTemplateModel = templateModelId !== null && instances.some(record => !record.tag?.models?.length)
  const { data: templateModelRes, isError: templateModelMissing } = useQuery({
    queryKey: ['model', templateModelId],
    queryFn: () => modelApi.get(templateModelId!),
    enabled: needTemplateModel,
  })
  const templateModelName = templateModelRes?.data.name ?? ''
  const [instanceKeyword, setInstanceKeyword] = useState('')
  const needle = instanceKeyword.trim().toLowerCase()
  // 按编号或归属空间筛实例；实例少时不显示搜索框，也就不筛。
  const matchedInstances = instances.length <= denseInstances || !needle ? instances : instances.filter(record =>
    [record.tag?.name, String(record.id), ...(record.tag?.tagAncestors ?? []).map(item => item.name)]
      .join(' ').toLowerCase().includes(needle))

  const singleMutation = useMutation({
    mutationFn: (tagName: string) => metaModelsApi.createInstance(metaModelId, { tagName }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setSingleOpen(false)
      setSingleCode('')
      message.success('实例已创建')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '创建失败'),
  })

  const batchMutation = useMutation({
    mutationFn: () => {
      const startNum =
        batchStartInput.trim() === ''
          ? nextInstanceCode(instances, detail?.codePrefix ?? '')
          : Number(batchStartInput)
      return metaModelsApi.batchCreateInstances(metaModelId, {
        prefix: detail!.codePrefix!,
        startNum,
        count: batchCount,
      })
    },
    onSuccess: res => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setBatchOpen(false)
      message.success(`成功创建 ${res.data?.count ?? 0} 个摆放实例`)
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '创建失败'),
  })

  const deleteMutation = useMutation({
    mutationFn: (instanceId: number) => metaModelsApi.deleteInstance(instanceId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      message.success('已删除摆放实例')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '删除失败'),
  })

  const clearAllMutation = useMutation({
    mutationFn: () => metaModelsApi.clearInstances(metaModelId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      message.success('已清空全部实例')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '清空失败'),
  })

  // 目标标签自身及全部后代(防环,后端仍兜底校验)
  const excludedTagIds = useMemo(() => {
    if (!parentTarget) return new Set<number>()
    const ids = new Set<number>([parentTarget.tagId])
    const collect = (pid: number) => {
      for (const t of allTags) {
        if (t.parentId === pid && !ids.has(t.id)) {
          ids.add(t.id)
          collect(t.id)
        }
      }
    }
    collect(parentTarget.tagId)
    return ids
  }, [parentTarget, allTags])

  const parentOptions = useMemo(
    () =>
      allTags
        .filter(t => !excludedTagIds.has(t.id) && !t.isInstanceTag)
        .map(t => ({ label: t.name, value: t.id })),
    [allTags, excludedTagIds],
  )

  const setParentMutation = useMutation({
    mutationFn: () => {
      const target = parentTarget! as MetaModelInstance & { anchor: Anchor | null; revision: number }
      return spaceApi.savePlacement({ spaceId: parentId ?? null, anchor: target.anchor,
        expectRevision: target.revision }, target.id)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setParentOpen(false)
      setParentTarget(null)
      setParentId(undefined)
      message.success('归属空间已更新')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '更新失败'),
  })

  const renameMutation = useMutation({
    mutationFn: (code: string) => metaModelsApi.renameInstance(renameTarget!.id, code),
    onSuccess: res => {
      queryClient.invalidateQueries({ queryKey: ['meta-model', metaModelId] })
      setRenameOpen(false)
      setRenameTarget(null)
      setRenameCode('')
      message.success(res.data?.message || '编号已更新')
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '更新失败'),
  })

  const instanceColumns = [
    {
      title: '构件编号',
      dataIndex: 'code',
      key: 'code',
      render: (_: any, record: MetaModelInstance) => record.tag?.name ?? '-',
    },
    {
      title: '摆放实例',
      key: 'tag',
      render: (_: any, record: MetaModelInstance) => (
        <Link to={`/tags?placement=${record.id}`}>
          <LinkOutlined /> 摆放: {record.tag?.name ?? `#${record.id}`}
        </Link>
      ),
    },
    {
      title: '绑定模型',
      key: 'models',
      render: (_: unknown, record: MetaModelInstance) => {
        const direct = record.tag?.models?.[0]
        const boundId = direct?.id ?? (templateModelMissing ? null : templateModelId)
        if (boundId == null) return '-'
        const rawName = direct?.name ?? templateModelName
        return (
          <Link to={`/models/${boundId}`}>
            {rawName.startsWith('__meta_') ? rawName.replace('__meta_', '') : rawName || `模型 #${boundId}`}
          </Link>
        )
      },
    },
    {
      title: '归属空间',
      key: 'tagPath',
      render: (_: any, record: MetaModelInstance) => {
        const ancestors = record.tag?.tagAncestors ?? []
        if (!ancestors.length) return '-'
        return (
          <span>
            {ancestors.map((a, i) => (
              <span key={a.id}>
                {i > 0 && <span style={{ margin: '0 4px', color: 'var(--faint)' }}>/</span>}
                <Link to={`/tags?space=${a.id}`}>{a.name}</Link>
              </span>
            ))}
          </span>
        )
      },
    },
    {
      title: '操作',
      key: 'actions',
      render: (_: any, record: MetaModelInstance) => {
        return (
          <>
            <Button
              type="link"
              style={{ marginRight: 12, padding: 0 }}
              onClick={() => {
                setParentTarget(record)
                setParentId(undefined)
                setParentOpen(true)
              }}
            >
              设置归属
            </Button>
            <Button
              type="link"
              style={{ marginRight: 12, padding: 0 }}
              onClick={() => {
                if (!detail?.codePrefix) {
                  message.warning('请先设置实例代号前缀')
                  return
                }
                const m = record.tag?.name?.match(
                  new RegExp(`^${detail.codePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(.+)$`),
                )
                setRenameTarget(record)
                setRenameCode(m?.[1] ?? '')
                setRenameOpen(true)
              }}
            >
              编辑编号
            </Button>
            <Popconfirm
              title="删除实例"
              description="该摆放实例和定位会被删除"
              onConfirm={() => deleteMutation.mutate(record.id)}
              okText="确认"
              cancelText="取消"
            >
              <a style={{ color: 'var(--color-danger)' }}>删除</a>
            </Popconfirm>
          </>
        )
      },
    },
  ]

  return (
    <Card
      title={`复用实例（${instances.length}）`}
      extra={
        <Space>
          <Button
            icon={<PlusOutlined />}
            onClick={() => {
              if (!detail?.codePrefix) {
                message.warning('请先设置实例代号前缀')
                return
              }
              setSingleCode('')
              setSingleOpen(true)
            }}
          >
            添加实例
          </Button>
          <Button
            onClick={() => {
              if (!detail?.codePrefix) {
                message.warning('请先设置实例代号前缀')
                return
              }
              setBatchStartInput('')
              setBatchCount(10)
              setBatchOpen(true)
            }}
          >
            批量添加
          </Button>
          {instances.length > 0 && (
            <Popconfirm
              title="清空全部实例"
              description={`将删除全部 ${instances.length} 个摆放实例和它们的定位`}
              onConfirm={() => clearAllMutation.mutate()}
              okText="确认"
              cancelText="取消"
            >
              <Button danger>清空实例</Button>
            </Popconfirm>
          )}
        </Space>
      }
    >
      <Table
        dataSource={matchedInstances}
        columns={instanceColumns}
        rowKey="id"
        rowClassName={row =>
          highlightInstanceId !== null && row.id === highlightInstanceId
            ? 'cp-deeplink-highlight'
            : ''
        }
        title={instances.length > denseInstances ? () => (
          <Input.Search allowClear aria-label="搜索实例" placeholder="按编号或归属空间搜索实例" style={{ maxWidth: 320 }}
            onChange={event => setInstanceKeyword(event.target.value)} />
        ) : undefined}
        pagination={{
          defaultPageSize: 20,
          pageSizeOptions: [10, 20, 50, 100],
          showSizeChanger: true,
          showTotal: t => `共 ${t} 个实例`,
          size: 'small',
        }}
        loading={!detail}
      />

      <Modal
        title="添加实例"
        open={singleOpen}
        onCancel={() => {
          setSingleOpen(false)
          setSingleCode('')
        }}
        onOk={() => {
          if (!detail?.codePrefix) return
          const code = singleCode.trim()
          const tagName =
            code === ''
              ? `${detail.codePrefix}-${String(nextInstanceCode(instances, detail.codePrefix)).padStart(3, '0')}`
              : `${detail.codePrefix}-${code}`
          singleMutation.mutate(tagName)
        }}
        confirmLoading={singleMutation.isPending}
      >
        <div style={{ marginBottom: 4 }}>实例代号前缀（元模型字段，不可改）</div>
        <Input value={detail?.codePrefix ?? ''} disabled style={{ marginBottom: 12 }} />
        <div style={{ marginBottom: 4 }}>
          编号（留空自动递增，将创建「{detail?.codePrefix ?? ''}-
          {singleCode.trim() ||
            String(nextInstanceCode(instances, detail?.codePrefix ?? '')).padStart(3, '0')}
          」）
        </div>
        <Input
          placeholder="如：006 或 段A（编号可为任意字符串）"
          value={singleCode}
          onChange={e => setSingleCode(e.target.value)}
          onPressEnter={() => {
            if (!detail?.codePrefix) return
            const code = singleCode.trim()
            const tagName =
              code === ''
                ? `${detail.codePrefix}-${String(nextInstanceCode(instances, detail.codePrefix)).padStart(3, '0')}`
                : `${detail.codePrefix}-${code}`
            singleMutation.mutate(tagName)
          }}
        />
      </Modal>

      <Modal
        title="批量添加实例"
        open={batchOpen}
        onCancel={() => setBatchOpen(false)}
        onOk={() => {
          if (!detail?.codePrefix) return
          const startNum =
            batchStartInput.trim() === ''
              ? nextInstanceCode(instances, detail.codePrefix)
              : Number(batchStartInput)
          if (isNaN(startNum) || startNum < 1) {
            message.warning('请输入正确的起始编号')
            return
          }
          batchMutation.mutate()
        }}
        confirmLoading={batchMutation.isPending}
        width={520}
      >
        <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
          <div style={{ flex: 1 }}>
            <div style={{ marginBottom: 4 }}>实例代号前缀（元模型字段，不可改）</div>
            <Input value={detail?.codePrefix ?? ''} disabled />
          </div>
          <div style={{ width: 110 }}>
            <div style={{ marginBottom: 4 }}>起始编号（留空自动递增）</div>
            <Input
              placeholder={`自动: ${detail?.codePrefix ? nextInstanceCode(instances, detail.codePrefix) : '-'}`}
              value={batchStartInput}
              onChange={e => setBatchStartInput(e.target.value)}
            />
          </div>
          <div style={{ width: 80 }}>
            <div style={{ marginBottom: 4 }}>数量</div>
            <Input
              type="number"
              min={1}
              max={100}
              value={batchCount}
              onChange={e => {
                const raw = Math.trunc(Number(e.target.value))
                setBatchCount(Number.isFinite(raw) ? Math.max(1, Math.min(100, raw)) : 1)
              }}
            />
          </div>
        </div>

        {detail?.codePrefix && batchCount >= 1 && (
          <div>
            <div style={{ marginBottom: 4, color: 'var(--muted)' }}>
              预览（将创建 {Math.min(100, Math.max(1, Math.trunc(batchCount)))} 个摆放实例）：
            </div>
            <div
              style={{
                maxHeight: 200,
                overflow: 'auto',
                border: '1px solid var(--line)',
                padding: 8,
                borderRadius: 4,
              }}
            >
              {Array.from({ length: Math.min(100, Math.max(1, Math.trunc(batchCount))) }, (_, i) => {
                const base =
                  batchStartInput.trim() === ''
                    ? nextInstanceCode(instances, detail.codePrefix!)
                    : Number(batchStartInput)
                const num = base + i
                return (
                  <Tag key={num} style={{ marginBottom: 4 }}>
                    {detail.codePrefix}-{num}
                  </Tag>
                )
              })}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        title="设置归属空间"
        open={parentOpen}
        onCancel={() => {
          setParentOpen(false)
          setParentTarget(null)
          setParentId(undefined)
        }}
        onOk={() => parentTarget && setParentMutation.mutate()}
        confirmLoading={setParentMutation.isPending}
      >
        <div style={{ marginBottom: 8 }}>将「{parentTarget?.tag?.name ?? ''}」移动到:</div>
        <Select
          style={{ width: '100%' }}
          showSearch
          placeholder="搜索标签名,如:设备区"
          allowClear
          options={parentOptions}
          value={parentId}
          onChange={setParentId}
          filterOption={(input, option) =>
            ((option?.label as string) ?? '').toLowerCase().includes(input.toLowerCase())
          }
        />
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
          可将尚未定位的实例移到待归属列表
        </div>
      </Modal>

      <Modal
        title="编辑实例编号"
        open={renameOpen}
        onCancel={() => {
          setRenameOpen(false)
          setRenameTarget(null)
          setRenameCode('')
        }}
        onOk={() => {
          if (!renameCode.trim()) {
            message.warning('请输入编号')
            return
          }
          renameMutation.mutate(renameCode.trim())
        }}
        confirmLoading={renameMutation.isPending}
      >
        <div style={{ marginBottom: 4 }}>将「{renameTarget?.tag?.name ?? ''}」重命名为:</div>
        <Input
          placeholder="新编号（可为任意字符串）"
          value={renameCode}
          onChange={e => setRenameCode(e.target.value)}
        />
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
          新名称 = {detail?.codePrefix ?? '-'}-编号;不改变标签树位置
        </div>
      </Modal>
    </Card>
  )
}

/** 解析实例名「前缀-数字」的最大编号 + 1;无匹配返回 1 */
function nextInstanceCode(
  instances: { tag?: { name?: string | null } | null }[],
  prefix: string,
): number {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`)
  let max = 0
  for (const inst of instances) {
    const m = inst.tag?.name?.match(re)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

export default function MetaModelDetailPage() {
  return (
    <RouteSearchBridge>
      {() => (
        <ReducedMotionProvider>
          <MetaModelDetailPageContents />
        </ReducedMotionProvider>
      )}
    </RouteSearchBridge>
  )
}
