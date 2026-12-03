import { client, announce } from '../plugin-instance-panels.js'

export async function mountContainerConfigPanel(host, { containerId, editable, signal }) {
  const request = client('vegetation', signal)
  const path = '/containers/' + encodeURIComponent(containerId)
  host.innerHTML = '<fieldset><legend>植被绑定</legend><label>方案 <select></select></label> <label><input type="checkbox"> 启用</label> <button type="button">保存</button><output role="status"></output></fieldset>'
  const bar = host.querySelector('fieldset'), select = bar.querySelector('select'), enabled = bar.querySelector('input')
  const status = bar.querySelector('output')
  async function refresh() {
    const state = await request('/overview')
    const binding = state.containerBindings.find(b => b.containerId === containerId && !b.orphan)
    select.replaceChildren(new Option('未绑定', ''), ...state.instances.map(i => new Option(i.name, i.id)))
    select.value = binding?.instanceId ?? ''
    enabled.checked = binding?.enabled ?? true
    return state.revision
  }
  let revision = await refresh()
  bar.disabled = editable === false
  bar.querySelector('button').addEventListener('click', async () => {
    bar.disabled = true
    try {
      const saved = await request(path, select.value ? 'PUT' : 'DELETE', { expectRevision: revision,
        instanceId: select.value, enabled: enabled.checked })
      revision = saved.revision
      announce('vegetation', revision)
      status.textContent = '绑定已保存。'
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error.message
      try {
        revision = await refresh()
      } catch (recoveryError) {
        if (!signal.aborted) status.textContent = error.message + ' 刷新失败：' + recoveryError.message
      }
    } finally { bar.disabled = editable === false }
  }, { signal })
}

export { mountContainerConfigPanel as mountContainerPanel }
