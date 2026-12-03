import { client, announce } from '../plugin-instance-panels.js'

export async function mountContainerConfigPanel(host, { containerId, editable, signal: parentSignal, notifyChanged }) {
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  const request = client('vegetation', signal)
  const write = client('vegetation')
  const path = '/containers/' + encodeURIComponent(containerId)
  host.innerHTML = `<style>
    .vegetation-slot { min-width:0; padding:16px; border:1px solid #d9dee6; border-radius:10px }
    .vegetation-slot legend { font-weight:600 }
    .vegetation-slot .slot-fields { display:flex; flex-wrap:wrap; align-items:center; gap:12px }
    .vegetation-slot label { min-width:0; max-width:100% }
    .vegetation-slot select { max-width:100% }
    .vegetation-slot [data-summary] { overflow-wrap:anywhere }
    @media (max-width:680px) { .vegetation-slot .slot-fields { display:grid; grid-template-columns:minmax(0,1fr) } }
  </style><fieldset class="vegetation-slot"><legend>植被绑定</legend>
    <div class="slot-fields"><label><input type="checkbox"> 启用植被</label>
    <label>植被实例 <select></select></label><button type="button">保存</button></div>
    <p data-summary></p><output role="status"></output>
  </fieldset><a>前往实例与容器 Mesh 绑定</a>`
  const bar = host.querySelector('fieldset'), select = bar.querySelector('select'), enabled = bar.querySelector('input')
  const status = bar.querySelector('output')
  async function refresh() {
    const state = await request('/overview')
    signal.throwIfAborted()
    const binding = state.containerBindings.find(b => b.containerId === containerId && !b.orphan)
    select.replaceChildren(new Option('未绑定', ''), ...state.instances.map(i => new Option(i.name, i.id)))
    select.value = binding?.instanceId ?? ''
    enabled.checked = binding?.enabled ?? true
    const instance = state.instances.find(row => row.id === binding?.instanceId)
    const count = state.presets.filter(p => p.boundInstances.some(i => i.id === instance?.id)).length
    bar.querySelector('[data-summary]').textContent = [
      binding?.enabled ? '已启用' : '已停用', instance?.name ?? '未绑定',
      (instance?.boundMeshCount ?? 0) + ' 个绑定面', count + ' 个预设',
    ].join(' · ')
    const params = new URLSearchParams({ plugin: 'vegetation', tab: 'config', source: 'mesh',
      instance: instance?.id ?? 'default', container: containerId })
    host.querySelector('a').href = '/twin/plugins?' + params
    return state.revision
  }
  bar.disabled = true
  let revision = await refresh()
  signal.throwIfAborted()
  bar.disabled = editable === false
  bar.querySelector('button').addEventListener('click', async () => {
    bar.disabled = true
    try {
      const saved = await write(path, select.value ? 'PUT' : 'DELETE', { expectRevision: revision,
        instanceId: select.value, enabled: enabled.checked })
      revision = saved.revision
      announce('vegetation', revision)
      if (signal.aborted) return
      notifyChanged?.()
      revision = await refresh()
      if (!signal.aborted) status.textContent = '绑定已保存。'
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error.message
      try {
        revision = await refresh()
      } catch (recoveryError) {
        if (!signal.aborted) status.textContent = error.message + ' 刷新失败：' + recoveryError.message
      }
    } finally { if (!signal.aborted) bar.disabled = editable === false }
  }, { signal })
  return () => controller.abort()
}

export { mountContainerConfigPanel as mountContainerPanel }
