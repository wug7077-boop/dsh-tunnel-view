/**
 * G6（t82）隔离查看页面 —— 双模式隔离与恢复契约的管理端落点。
 *
 * 边界：
 *  - 本页只产出**隔离请求**（`IsolationRequest`）与**退出意图**，零显隐写入、零落库；
 *  - 实际隔离由场景运行时经 G5 唯一显隐入口执行（容器侧接线，见 `scene-runtime/isolated-view/`）；
 *  - 未注入 `onRequest` / `onExit` 时显式提示"未接线"，不假装已生效。
 */
import { useMemo, useState } from 'react'
import { Alert, Button, Card, Input, Radio, Space, Typography } from 'antd'
import type { IsolationMountRef, IsolationRequest } from '@shared/types'
import {
  COMPLEMENT_NOTICE,
  DIAGNOSIS_TEXT,
  INSTANCED_SINGLE_NOTICE,
  ISOLATION_MODE_OPTIONS,
  ISOLATION_PERSISTENCE_NOTICE,
  ISOLATION_SELECTION_TYPE_OPTIONS,
  ISOLATION_SLOT_OPTIONS,
  ISOLATION_WIRING_NOTICE,
  buildExitIntent,
  buildIsolationRequest,
  createIsolationDraft,
  describeIsolationDraft,
  isolationDraftDiagnostics,
  type IsolationDraft,
  type IsolationExitIntent,
} from './isolationDraft'

export interface IsolationViewConfigProps {
  initialDraft?: Partial<IsolationDraft>
  /** 运行时接线（容器侧注入）：把隔离请求交给该挂载的隔离会话 */
  onRequest?: (request: IsolationRequest) => void
  /** 运行时接线（容器侧注入）：统一退出入口 */
  onExit?: (intent: IsolationExitIntent) => void
}

export default function IsolationViewConfig({
  initialDraft,
  onRequest,
  onExit,
}: IsolationViewConfigProps) {
  const [draft, setDraft] = useState<IsolationDraft>(() => createIsolationDraft(initialDraft))
  const patch = (next: Partial<IsolationDraft>) => setDraft(prev => ({ ...prev, ...next }))

  const request = useMemo(() => buildIsolationRequest(draft), [draft])
  const diagnostics = useMemo(() => isolationDraftDiagnostics(draft), [draft])
  const mount: IsolationMountRef = {
    containerId: draft.containerId.trim(),
    slotId: draft.slotId.trim(),
  }
  const hasEmptyResult = diagnostics.some(d => d.diagnosis === 'empty-selection')

  return (
    <Card title="隔离查看（G6）" size="small">
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="双模式隔离（临时运行时覆盖）"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {ISOLATION_MODE_OPTIONS.map(option => (
                <li key={option.value}>
                  <Typography.Text strong>{option.label}</Typography.Text>：{option.description}
                </li>
              ))}
            </ul>
          }
        />
        <Alert type="warning" showIcon message={INSTANCED_SINGLE_NOTICE} />
        <Alert type="info" showIcon message={ISOLATION_PERSISTENCE_NOTICE} />
        {!onRequest && <Alert type="warning" showIcon message={ISOLATION_WIRING_NOTICE} />}

        <div>
          <Typography.Text strong>模式</Typography.Text>
          <div>
            <Radio.Group
              value={draft.mode}
              onChange={event => patch({ mode: event.target.value as IsolationDraft['mode'] })}
              options={ISOLATION_MODE_OPTIONS.map(option => ({
                label: option.label,
                value: option.value,
              }))}
            />
          </div>
        </div>

        <div>
          <Typography.Text strong>范围（挂载：容器 + 槽位）</Typography.Text>
          <div>
            <Space>
              <Input
                aria-label="容器 id"
                placeholder="容器 id"
                value={draft.containerId}
                onChange={event => patch({ containerId: event.target.value })}
                style={{ width: 220 }}
              />
              <Radio.Group
                value={draft.slotId}
                onChange={event => patch({ slotId: event.target.value as string })}
                options={ISOLATION_SLOT_OPTIONS.map(slot => ({ label: slot, value: slot }))}
              />
            </Space>
          </div>
        </div>

        <div>
          <Typography.Text strong>目标选择</Typography.Text>
          <div>
            <Radio.Group
              value={draft.selectionType}
              onChange={event =>
                patch({ selectionType: event.target.value as IsolationDraft['selectionType'] })
              }
              options={ISOLATION_SELECTION_TYPE_OPTIONS.map(option => ({
                label: option.label,
                value: option.value,
              }))}
            />
          </div>
          <Input.TextArea
            aria-label="目标值"
            rows={2}
            placeholder={
              ISOLATION_SELECTION_TYPE_OPTIONS.find(o => o.value === draft.selectionType)?.hint
            }
            value={draft.selectionText}
            onChange={event => patch({ selectionText: event.target.value })}
          />
        </div>

        <div>
          <Typography.Text strong>单实例（可选，合批目标）</Typography.Text>
          <div>
            <Input
              aria-label="单实例 id"
              placeholder="instanceId"
              value={draft.instanceIdText}
              onChange={event => patch({ instanceIdText: event.target.value })}
              style={{ width: 220 }}
            />
          </div>
        </div>

        {diagnostics.length > 0 && (
          <Alert
            type={hasEmptyResult ? 'warning' : 'error'}
            showIcon
            message={`隔离请求诊断（${diagnostics.length}）`}
            description={
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {diagnostics.map((d, index) => (
                  <li key={`${d.diagnosis}-${d.at}-${index}`}>
                    {DIAGNOSIS_TEXT[d.diagnosis]}（at: {d.at}）{d.detail ? ` — ${d.detail}` : ''}
                  </li>
                ))}
              </ul>
            }
          />
        )}

        <div>
          <Typography.Text strong>隔离请求预览</Typography.Text>
          <pre data-testid="isolation-request-preview">
            {request ? JSON.stringify(request, null, 2) : '（未生成请求：请先补全挂载与目标）'}
          </pre>
        </div>

        <div>
          <Typography.Text strong>范围/补集/退出口径</Typography.Text>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {describeIsolationDraft(draft).map(row => (
              <li key={row}>{row}</li>
            ))}
          </ul>
          {draft.mode === 'target-only' && (
            <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
              {COMPLEMENT_NOTICE}
            </Typography.Paragraph>
          )}
        </div>

        <Space>
          <Button
            type="primary"
            disabled={!request}
            onClick={() => {
              if (request) onRequest?.(request)
            }}
          >
            应用隔离
          </Button>
          <Button danger onClick={() => onExit?.(buildExitIntent(mount))}>
            退出隔离
          </Button>
        </Space>
      </Space>
    </Card>
  )
}
