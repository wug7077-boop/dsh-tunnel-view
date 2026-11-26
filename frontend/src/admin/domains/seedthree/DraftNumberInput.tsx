import { Input } from 'antd'

export function draftNumberLabel(value: unknown): string {
  if (value == null || Number.isNaN(value)) return '未填写'
  return typeof value === 'number' ? String(value) : JSON.stringify(value)
}

/** Native bounds constrain the spinner without replacing a typed value on blur.
 * An empty input emits NaN, which the draft validator reports as a missing number. */
export function DraftNumberInput({ label, className, min, max, step, value, disabled, onChange }: {
  label: string
  className: string
  min?: number
  max?: number
  step?: number
  value: number
  disabled?: boolean
  onChange: (value: number) => void
}) {
  return <Input type="number" size="small" className={className} aria-label={label}
    min={min} max={max} step={step} disabled={disabled} value={Number.isFinite(value) ? value : ''}
    onChange={event => onChange(event.currentTarget.valueAsNumber)} />
}
