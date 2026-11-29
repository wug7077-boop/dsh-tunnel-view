import { useId, type ReactNode } from 'react'
import { Modal } from 'antd'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import type { BusinessWriteReceipt } from '../../../../../src/engineering-objects-contract'
import { businessKey, requestMessage } from './assembly-api'

export const formText = (data: FormData, name: string) => String(data.get(name) ?? '').trim()

export default function BusinessForm({ title, action, children, submit, close, disabled, danger }: {
  title: string
  action: string
  children: ReactNode
  submit: (data: FormData) => Promise<BusinessWriteReceipt>
  close: () => void
  disabled?: boolean
  danger?: boolean
}) {
  const formId = useId()
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: submit,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: businessKey })
      close()
    },
    onError: error => {
      if (isAxiosError(error) && (error.response?.status === 409 || error.response?.status === 404)) {
        void client.invalidateQueries({ queryKey: businessKey })
      }
    },
  })
  return <Modal open title={title} onCancel={close} closable={!save.isPending} keyboard={!save.isPending}
    mask={{ closable: false }} okText={action} cancelText="取消" confirmLoading={save.isPending}
    okButtonProps={{ disabled, danger, htmlType: 'submit', form: formId }} cancelButtonProps={{ disabled: save.isPending }}>
    <form id={formId} onSubmit={event => {
      event.preventDefault()
      if (!disabled && !save.isPending) save.mutate(new FormData(event.currentTarget))
    }}>
      <fieldset className="assembly-business-fields" disabled={save.isPending}>
        {children}
      </fieldset>
      {save.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(save.error)}</p>}
    </form>
  </Modal>
}
