import { useId, useState, type ReactNode } from 'react'
import { Modal } from 'antd'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { businessKey, requestMessage } from './assembly-api'

export const formText = (data: FormData, name: string) => String(data.get(name) ?? '').trim()

export default function BusinessForm({ title, action, children, submit, close, disabled, danger, reload, secondary, onSuccess }: {
  title: string
  action: string
  children: ReactNode
  submit: (data: FormData) => Promise<unknown>
  close: () => void
  disabled?: boolean
  danger?: boolean
  /** 遇 409 时在弹窗内载入最新修订；返回远端最新状态摘要。 */
  reload?: () => Promise<string | undefined | void>
  /** 与主操作并列的附加动作（如清除状态），共享错误提示与刷新。 */
  secondary?: { label: string; submit: () => Promise<unknown> }
  /** 提交成功并关闭弹窗后的附加动作（如跳回目录）。 */
  onSuccess?: () => void
}) {
  const formId = useId()
  const client = useQueryClient()
  const [reloadNote, setReloadNote] = useState<string>()
  const refresh = () => client.invalidateQueries({ queryKey: businessKey })
  const onSuccessHandler = () => {
    // 失效查询会等待活动请求重取；详情贡献卡片每 5 秒刷新，等待它会让确认按钮迟迟不能恢复。
    void refresh()
    close()
    onSuccess?.()
  }
  const onError = () => { void refresh() }
  const save = useMutation({ mutationFn: submit, onSuccess: onSuccessHandler, onError })
  const alternate = useMutation({ mutationFn: secondary?.submit ?? (async () => undefined), onSuccess: onSuccessHandler, onError })
  const reloading = useMutation({
    mutationFn: async () => reload ? await reload() : undefined,
    onSuccess: note => {
      setReloadNote(note || '已载入最新修订，请核对后重新提交。')
      save.reset()
      alternate.reset()
    },
  })
  const failure = save.error ?? alternate.error
  const conflict = isAxiosError(failure) && failure.response?.status === 409
  // 载入最新修订期间同样不能提交：载入完成会重置提交状态，否则请求在途时按钮会提前恢复。
  const pending = save.isPending || alternate.isPending || reloading.isPending
  // 确认按钮用禁用而不用 confirmLoading 的加载图标：图标离场依赖过渡动画的结束事件，
  // 请求快速失败时该事件不会触发，图标会一直留在按钮里，可访问名称变成「loading …」。
  return <Modal open title={title} className="assembly-management-dialog" onCancel={close} closable={!pending} keyboard={!pending}
    mask={{ closable: false }} okText={action} cancelText="取消"
    okButtonProps={{ disabled: disabled || pending, danger, htmlType: 'submit', form: formId }} cancelButtonProps={{ disabled: pending }}>
    <form id={formId} onSubmit={event => {
      event.preventDefault()
      if (!disabled && !pending) {
        setReloadNote(undefined)
        save.mutate(new FormData(event.currentTarget))
      }
    }}>
      <fieldset className="assembly-business-fields" disabled={pending}>
        {children}
      </fieldset>
      {failure && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(failure)}</p>}
      {conflict && reload && <div className="assembly-form-actions">
        <button type="button" className="assembly-link" disabled={reloading.isPending}
          onClick={() => reloading.mutate()}>{reloading.isPending ? '正在载入最新修订…' : '载入最新修订'}</button>
        {reloading.isError && <span className="assembly-message" data-tone="danger" role="alert">
          {requestMessage(reloading.error)}
        </span>}
      </div>}
      {reloadNote && <p className="assembly-message" role="status">{reloadNote}</p>}
      {secondary && <div className="assembly-form-actions">
        <button type="button" className="btn" data-variant="danger" disabled={pending}
          onClick={() => { setReloadNote(undefined); alternate.mutate() }}>{secondary.label}</button>
      </div>}
    </form>
  </Modal>
}
