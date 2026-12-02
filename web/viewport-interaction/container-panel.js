import { mountBinding } from '../plugin-instance-panels.js'

export function mountContainerConfigPanel(host, options) {
  return mountBinding(host, options, 'viewport-interaction', ({ config }) =>
    [config.mode === 'skip' ? '穿透跳过' : '阻断拾取', { placement: '摆放实例', segment: '工程段', tunnel: '单体' }[config.selectionGranularity],
    config.rules.length + ' 条拾取规则', config.focus.enabled ? '双击聚焦' : '关闭聚焦'].join(' · '))
}
