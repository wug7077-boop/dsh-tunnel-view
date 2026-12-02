import { mountBinding } from '../plugin-instance-panels.js'

export function mountContainerConfigPanel(host, options) {
  return mountBinding(host, options, 'image-adjustments', row =>
    'SMAA ' + (row.smaa ? '开' : '关') + ' · Bloom ' + (row.bloom ? '开' : '关'))
}
