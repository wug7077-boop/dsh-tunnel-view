import { useState, useRef } from 'react'
import { Link } from 'react-router-dom'
import {
  Table,
  Button,
  Modal,
  Input,
  Select,
  message,
  Space,
  Popconfirm,
  Upload,
  Tag,
  Progress,
} from 'antd'
import { PlusOutlined, DeleteOutlined, UploadOutlined, FileTextOutlined } from '@ant-design/icons'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { metaModelsApi } from '@shared/api/meta-models'
import { uploadFileWithProgress } from '@shared/utils/upload'
import type { MetaModelItem } from '@shared/types/meta-model'

export default function MetaModelList() {
  const queryClient = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newCodePrefix, setNewCodePrefix] = useState('')
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadingFile, setUploadingFile] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const { data: listRes, isLoading } = useQuery({
    queryKey: ['meta-models'],
    queryFn: () => metaModelsApi.list(),
  })
  const list: MetaModelItem[] = listRes?.data ?? []
  const [keyword, setKeyword] = useState('')
  const [kind, setKind] = useState('')
  const [release, setRelease] = useState('')
  const needle = keyword.trim().toLowerCase()
  // 元模型多时才按条件筛选；少量时整表直接列出，不出检索工具。
  const dense = list.length > 12
  const shown = !dense || (!needle && !kind && !release) ? list : list.filter(record =>
    (!needle || (record.name + ' ' + (record.codePrefix ?? '')).toLowerCase().includes(needle))
    && (!kind || String(record.isDecorative) === kind)
    && (!release || Boolean(record.currentVersion) === (release === 'published')))

  const createMutation = useMutation({
    mutationFn: async (name: string) => {
      // 未选文件:仅创建(原行为)
      const created = await metaModelsApi.create(name, newCodePrefix.trim() || undefined)
      if (!uploadFile) return { created, version: null }
      // 选文件:创建 → 预签名 → 上传资产 → 确认 → 发布
      const metaModelId = created.data.id
      const abort = new AbortController()
      abortRef.current = abort
      setUploadingFile(true)
      setUploadProgress(0)
      try {
        const presign = await metaModelsApi.presignUpload(metaModelId, {
          fileName: uploadFile.name,
          fileSize: uploadFile.size,
        })
        const { id: versionId, uploadUrl, version } = presign.data
        // 预签名上传资产：XHR 上报字节级进度，支持 aborted 取消
        await uploadFileWithProgress(uploadFile, uploadUrl, {
          onProgress: setUploadProgress,
          signal: abort.signal,
        })
        await metaModelsApi.confirmUpload(versionId)
        await metaModelsApi.publish(metaModelId, versionId)
        return { created, version }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') {
          const err = new Error('上传已取消，元模型已创建，可到详情页上传')
          err.name = 'UploadAborted'
          throw err
        }
        // create 已成功,上传阶段失败:避免重试重复创建,引导到详情页上传
        const err = new Error(
          `元模型已创建，文件上传失败，请到详情页「上传新版本」重试：${(e as Error).message}`,
        )
        err.name = 'PostCreateFailure'
        throw err
      } finally {
        setUploadingFile(false)
        abortRef.current = null
      }
    },
    onSuccess: res => {
      queryClient.invalidateQueries({ queryKey: ['meta-models'] })
      setCreateOpen(false)
      setNewName('')
      setNewCodePrefix('')
      setUploadFile(null)
      setUploadProgress(0)
      message.success(res.version ? `元模型已创建并发布 ${res.version}` : '元模型已创建')
    },
    onError: (err: any) => {
      if (err?.name === 'PostCreateFailure' || err?.name === 'UploadAborted') {
        // 元模型已创建,关闭 Modal 并刷新,引导到详情页重试上传
        setCreateOpen(false)
        setNewName('')
        setNewCodePrefix('')
        setUploadFile(null)
        setUploadProgress(0)
        queryClient.invalidateQueries({ queryKey: ['meta-models'] })
      }
      message.error(err?.response?.data?.message || err?.message || '创建失败')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: number) => metaModelsApi.delete(id),
    onSuccess: res => {
      queryClient.invalidateQueries({ queryKey: ['meta-models'] })
      message.success(res.data?.message || '已删除')
    },
    onError: (err: any) => {
      message.error(err?.response?.data?.message || '删除失败')
    },
  })

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, record: MetaModelItem) => (
        <Link to={`/meta-models/${record.id}`}>{name}</Link>
      ),
    },
    {
      title: '当前版本',
      key: 'currentVersion',
      render: (_: any, record: MetaModelItem) => record.currentVersion?.version ?? '-',
    },
    {
      title: '实例数',
      dataIndex: 'instanceCount',
      key: 'instanceCount',
    },
    {
      title: '装饰',
      key: 'isDecorative',
      render: (_: any, record: MetaModelItem) =>
        record.isDecorative ? <Tag color="blue">装饰</Tag> : '-',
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
      render: (_: any, record: MetaModelItem) => (
        <Space>
          <Link to={`/meta-models/${record.id}`}>管理</Link>
          {record.instanceCount > 0 ? (
            <Button
              type="link"
              size="small"
              danger
              disabled
              title={`存在 ${record.instanceCount} 个摆放实例，请进入详情清理实例后再删除`}
            >
              <DeleteOutlined /> 删除
            </Button>
          ) : (
            <Popconfirm
              title={`删除「${record.name}」`}
              description="将删除该元模型及其所有版本与模块定义，此操作不可撤销"
              onConfirm={() => deleteMutation.mutate(record.id)}
            >
              <Button type="link" size="small" danger>
                <DeleteOutlined /> 删除
              </Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ]

  return (
    <div>
      {/* 页名由壳层顶栏单行路径承载（C-057 §3），页内只留主操作；flex-end 保持操作原右对齐位置 */}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
          新建元模型
        </Button>
      </div>

      <Table
        dataSource={shown}
        columns={columns}
        rowKey="id"
        loading={isLoading}
        scroll={{ x: 720 }}
        title={dense ? () => (
          <Space wrap>
            <Input.Search allowClear aria-label="搜索元模型" placeholder="按名称或代号前缀搜索" style={{ width: 240 }}
              onChange={event => setKeyword(event.target.value)} />
            <Select aria-label="构件类型" value={kind} style={{ width: 128 }} onChange={setKind} options={[
              { value: '', label: '全部构件' }, { value: 'true', label: '装饰构件' }, { value: 'false', label: '普通构件' }]} />
            <Select aria-label="版本状态" value={release} style={{ width: 128 }} onChange={setRelease} options={[
              { value: '', label: '全部版本' }, { value: 'published', label: '已发布版本' }, { value: 'draft', label: '未发布版本' }]} />
          </Space>
        ) : undefined}
        pagination={{
          defaultPageSize: 20,
          pageSizeOptions: [10, 20, 50, 100],
          showSizeChanger: true,
          showTotal: t => `共 ${t} 个元模型`,
          size: 'small',
        }}
      />

      <Modal
        title="新建元模型"
        open={createOpen}
        onCancel={() => {
          if (createMutation.isPending) {
            abortRef.current?.abort()
            return
          }
          setCreateOpen(false)
          setNewName('')
          setNewCodePrefix('')
          setUploadFile(null)
        }}
        onOk={() => {
          if (!newName.trim()) {
            message.warning('请输入名称')
            return
          }
          createMutation.mutate(newName.trim())
        }}
        confirmLoading={createMutation.isPending}
      >
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 4 }}>模型文件（可选，选择后上传完成将自动发布）</div>
          <Upload
            accept=".glb"
            beforeUpload={file => {
              setUploadFile(file)
              return false
            }}
            maxCount={1}
            onRemove={() => setUploadFile(null)}
          >
            <Button icon={<UploadOutlined />}>选择文件</Button>
          </Upload>
        </div>
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 4 }}>代号前缀（可选，实例编号前缀，如「摄像机」）</div>
          <Input
            placeholder="如：摄像机"
            value={newCodePrefix}
            onChange={e => setNewCodePrefix(e.target.value)}
          />
        </div>
        <div style={{ marginBottom: 8 }}>
          <div style={{ marginBottom: 4 }}>元模型名称</div>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              placeholder="元模型名称（如：摄像机）"
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onPressEnter={() => {
                if (newName.trim()) createMutation.mutate(newName.trim())
              }}
            />
            <Button
              icon={<FileTextOutlined />}
              disabled={!uploadFile}
              onClick={() => {
                if (uploadFile) setNewName(uploadFile.name.replace(/\.[^.]+$/, ''))
              }}
            >
              引用文件名
            </Button>
          </Space.Compact>
        </div>
        {uploadFile && (
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            ⓘ 上传完成后将自动发布为当前版本
          </div>
        )}
        {uploadingFile && (
          <Progress
            percent={uploadProgress}
            status={uploadProgress > 0 ? 'active' : 'normal'}
            style={{ marginTop: 12 }}
          />
        )}
      </Modal>
    </div>
  )
}
