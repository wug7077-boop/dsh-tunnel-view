import { notifyEnvironment } from './notify.js'

export async function mountContainerConfigPanel(host, { containerId, editable, signal }) {
  const api = '/twin/api/environment-presets'
  host.innerHTML = `<label><input type="checkbox"> 启用环境</label>
    <label>环境实例 <select class="select"></select></label>
    <button type="button" class="btn">保存绑定</button>
    <p role="status"></p><a>编辑环境实例</a>`
  const [toggle, select, save, summary, link] = host.querySelectorAll('input,select,button,p,a')
  async function request(path, options) {
    const response = await fetch(path, { signal, cache: 'no-store', ...options })
    const data = await response.json()
    if (!response.ok) throw Error(data.error)
    return data
  }
  const [{ presets }, { containers }] = await Promise.all([request(api), request(api + '?bindings=1')])
  let row = containers.find(row => row.kind === 'formal' && row.id === containerId)
  select.add(new Option('未绑定', ''))
  for (const p of presets) select.add(new Option(p.name, p.id))
  const render = () => {
    select.value = row?.presetId ?? ''
    toggle.checked = Boolean(row?.enabled && row?.presetId)
    const preset = presets.find(p => p.id === row?.presetId)
    summary.textContent = preset ? preset.name + ' · r' + preset.revision + (row.enabled ? ' · 已启用' : ' · 已停用') : '未绑定环境实例'
    link.hidden = !preset
    if (preset) link.href = '/twin/plugins?' + new URLSearchParams({ plugin: 'environment', tab: 'config', id: preset.id })
    select.disabled = toggle.disabled = save.disabled = !editable || !row
  }
  render()
  select.onchange = () => { toggle.checked = Boolean(select.value) }
  save.onclick = async () => {
    save.disabled = true
    try {
      await request(api + '/save', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'bind', kind: 'formal', containerId, presetId: select.value || null,
          enabled: toggle.checked, expectRevision: row.revision }) })
      notifyEnvironment({ containerId })
      row = (await request(api + '?bindings=1')).containers.find(row => row.kind === 'formal' && row.id === containerId)
      render()
    } catch (error) { summary.textContent = error.message; save.disabled = false }
  }
}
