import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Form, Input, Button, Checkbox, Upload, message, Alert, Space, Steps, Progress } from 'antd'
import { InboxOutlined } from '@ant-design/icons'
import type { UploadFile } from 'antd'
import { modelsApi } from '@shared/api/models'
import { uploadFileWithProgress } from '@shared/utils/upload'

const { Dragger } = Upload
/** GLB 文件头与数据块头共 20 字节，比它小的不是有效模型。 */
const MIN_SIZE = 20
const MAX_SIZE = 512 * 1024 * 1024
const ALLOWED_EXTS = ['.glb']

interface ModelUploadProps {
  onSuccess?: () => void
  onCancel?: () => void
  modelId?: number
  initialName?: string
}

export default function ModelUpload({
  onSuccess,
  onCancel,
  modelId,
  initialName,
}: ModelUploadProps) {
  const navigate = useNavigate()
  const [form] = Form.useForm()
  const [currentStep, setCurrentStep] = useState(0)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [warnings, setWarnings] = useState<string[]>([])
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (initialName) {
      form.setFieldsValue({ name: initialName })
    }
  }, [initialName, form])

  // 关闭弹窗或离开页面即中止传输，不让上传在后台继续。
  useEffect(() => () => abortRef.current?.abort(), [])

  const checkModelWarnings = (fileName: string): string[] => {
    const warnings: string[] = []
    const lower = fileName.toLowerCase()
    if (lower.includes('cm') || lower.includes('mm') || lower.includes('inch')) {
      warnings.push('模型可能使用非米制单位（检测到 cm/mm/inch），建议使用米制（1 unit = 1m）')
    }
    if (lower.includes('zup') || lower.includes('z_up')) {
      warnings.push('模型可能使用 Z-up 坐标系，系统默认 Y-up')
    }
    return warnings
  }

  const validateFile = (file: File): boolean => {
    const ext = '.' + file.name.split('.').pop()?.toLowerCase()
    if (!ALLOWED_EXTS.includes(ext)) {
      message.error(`仅支持 ${ALLOWED_EXTS.join(', ')} 格式`)
      return false
    }
    if (file.size > MAX_SIZE) {
      message.error('文件大小不能超过 512MB')
      return false
    }
    if (file.size < MIN_SIZE) {
      message.error('文件不是有效的 GLB 模型（至少 20 字节）')
      return false
    }
    return true
  }

  const handleUpload = async () => {
    if (!file) return
    const values = await form.validateFields().catch(() => null)
    if (!values) return

    setUploading(true)
    setProgress(0)
    setCurrentStep(0)
    const abort = new AbortController()
    abortRef.current = abort

    try {
      setCurrentStep(0)
      const presignRes = await modelsApi.presignUpload({
        fileName: file.name,
        fileSize: file.size,
        name: values.name,
        modelId,
        notes: values.notes,
        assemblyInheritMode: undefined,
        assemblyInheritFromId: undefined,
      })
      // presign 同时返回两个身份：modelId = **模型 id**、versionId = **版本 id**。
      // 确认链（confirmUpload）是**版本语义** ⇒ 只能用 versionId，⛔ 不得拿 modelId 冒充（TD-047）。
      const { uploadUrl, versionId } = presignRes.data

      setCurrentStep(1)
      // 预签名直传 MinIO：XHR 上报字节级进度（fetch PUT 无上传进度事件），支持 aborted 取消
      await uploadFileWithProgress(file, uploadUrl, {
        contentType: 'model/gltf-binary',
        onProgress: setProgress,
        signal: abort.signal,
      })

      setCurrentStep(2)
      await modelsApi.confirmUpload(versionId)
      if (abort.signal.aborted) return
      if (values.publish) {
        try {
          await modelsApi.publish(versionId)
          message.success(initialName ? '新版本上传成功并已发布' : '模型上传成功并已发布')
        } catch (err: any) {
          message.warning(`文件已上传为草稿，但自动发布失败：${err?.response?.data?.message || err?.message || '请稍后手动发布'}`)
        }
      } else {
        message.success(initialName ? '新版本上传成功' : '模型上传成功')
      }
      if (abort.signal.aborted) return
      if (onSuccess) onSuccess()
      else navigate('/models')
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        message.info('已取消上传')
      } else {
        message.error(err?.response?.data?.message || err?.message || '上传失败')
      }
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  return (
    <>
      {warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="模型检查提示"
          description={warnings.map((w, i) => (
            <div key={i}>{w}</div>
          ))}
          style={{ marginBottom: 16 }}
        />
      )}

      <Steps
        current={currentStep}
        size="small"
        style={{ marginBottom: 24 }}
        items={[{ title: '获取上传凭证' }, { title: '上传文件' }, { title: '确认完成' }]}
      />

      <Form form={form} layout="vertical">
        <Form.Item
          name="name"
          label="模型名称"
          rules={[{ required: true, message: '请输入模型名称' }]}
          tooltip={initialName ? '版本归属当前模型' : '输入模型名称'}
        >
          <Input placeholder="例如：K12+200~K13+500 右线" disabled={!!initialName} />
        </Form.Item>
        <Form.Item name="notes" label="备注">
          <Input.TextArea rows={3} placeholder="此版本的变更说明" />
        </Form.Item>
        <Form.Item name="publish" valuePropName="checked">
          <Checkbox>上传完成后立即发布</Checkbox>
        </Form.Item>
      </Form>

      <Dragger
        accept=".glb"
        maxCount={1}
        beforeUpload={f => {
          const valid = validateFile(f)
          if (valid) {
            setFile(f)
            setWarnings(checkModelWarnings(f.name))
          }
          return false
        }}
        onRemove={() => {
          setFile(null)
          setWarnings([])
        }}
        fileList={file ? ([{ uid: '-1', name: file.name, status: 'done' }] as UploadFile[]) : []}
        disabled={uploading}
      >
        <p className="ant-upload-drag-icon">
          <InboxOutlined />
        </p>
        <p className="ant-upload-text">点击或拖拽文件到此区域</p>
        <p className="ant-upload-hint">支持内嵌资源的 GLB，20B ～ 512 MB</p>
      </Dragger>

      {uploading && (
        <Progress
          percent={progress}
          status={progress > 0 ? 'active' : 'normal'}
          style={{ marginTop: 16 }}
        />
      )}

      <Space style={{ marginTop: 24 }}>
        {uploading ? (
          <Button onClick={() => abortRef.current?.abort()}>取消上传</Button>
        ) : (
          <Button onClick={() => (onCancel ? onCancel() : navigate('/models'))}>取消</Button>
        )}
        <Button type="primary" onClick={handleUpload} loading={uploading} disabled={!file}>
          开始上传
        </Button>
      </Space>
    </>
  )
}
