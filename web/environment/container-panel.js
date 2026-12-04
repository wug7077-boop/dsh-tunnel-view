import { notifyEnvironment } from './notify.js'

export async function mountContainerConfigPanel(host, { containerId, containerEnabled, editable, signal, notifyChanged }) {
  const api = '/twin/api/environment-presets'
  host.innerHTML = `<p data-container-disabled hidden>当前容器已停用，保存的绑定将在重新启用容器后生效</p>
    <label><input type="checkbox"> 启用环境</label>
    <label>环境实例 <select class="select"></select></label>
    <button type="button" class="btn" data-save>保存绑定</button>
    <button type="button" class="btn" data-reload hidden>重新加载绑定</button>
    <p role="status"></p><p aria-label="环境参数"></p><a>编辑环境实例</a>`
  const toggle = host.querySelector('input')
  const select = host.querySelector('select')
  const save = host.querySelector('[data-save]')
  const reload = host.querySelector('[data-reload]')
  const [status, detail] = host.querySelectorAll('p:not([data-container-disabled])')
  const link = host.querySelector('a')
  host.querySelector('[data-container-disabled]').hidden = containerEnabled !== false
  async function request(path, options = {}) {
    const response = await fetch(path, { cache: 'no-store', ...options })
    const data = await response.json()
    if (!response.ok) throw Object.assign(Error(data.error || data.message || `HTTP ${response.status}`), { status: response.status })
    return data
  }
  const read = path => request(path, { signal })
  const [{ presets }, { containers }] = await Promise.all([read(api), read(api + '?bindings=1')])
  let row = containers.find(row => row.kind === 'formal' && row.id === containerId)
  let pending
  let saving = false
  select.add(new Option('未绑定', ''))
  for (const p of presets) select.add(new Option(p.name, p.id))
  async function showParameters() {
    pending?.abort()
    const id = select.value
    link.hidden = !id
    detail.textContent = ''
    if (!id) return
    const params = new URLSearchParams({ plugin: 'environment', tab: 'config', id, fromContainer: containerId, fromTab: 'plugin/environment' })
    link.href = '/twin/plugins?' + params
    pending = new AbortController()
    const selection = AbortSignal.any([signal, pending.signal])
    try {
      const { resolved } = await request(api + '?' + new URLSearchParams({ id, zone: row.zone }), { signal: selection })
      if (selection.aborted) return
      const { lighting, background, fog, sky, cloud, ambience } = resolved
      const backgroundLabel = background?.mode === 'gradient' ? (background.gradientType === 'linear' ? '线性渐变' : '径向渐变')
        : background?.mode === 'color' ? background.color : '透明'
      const fogLabel = fog?.mode === 'mountain' ? '山地雾' : fog?.mode === 'linear' ? '线性雾' : '关闭'
      detail.textContent = [
        '太阳光强度 ' + (lighting?.directional?.intensity ?? 0), '背景 ' + backgroundLabel,
        '雾 ' + fogLabel, '天空 ' + (sky ? '开启' : '关闭'),
        '云量 ' + (cloud?.count ?? 0), '环境声 ' + (ambience?.biome ?? '关闭'),
      ].join(' · ')
    } catch (error) { if (!selection.aborted) detail.textContent = error.message }
  }
  const render = () => {
    select.value = row?.presetId ?? ''
    toggle.checked = Boolean(row?.enabled && row?.presetId)
    const preset = presets.find(p => p.id === row?.presetId)
    status.textContent = preset ? preset.name + ' · r' + preset.revision + (row.enabled ? ' · 已启用' : ' · 已停用') : '未绑定环境实例'
    select.disabled = toggle.disabled = save.disabled = !editable || !row
    reload.hidden = true
    void showParameters()
  }
  render()
  select.onchange = () => { toggle.checked = Boolean(select.value); void showParameters() }
  reload.onclick = async () => {
    reload.disabled = true
    try {
      row = (await read(api + '?bindings=1')).containers.find(row => row.kind === 'formal' && row.id === containerId)
      if (!signal.aborted) render()
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      reload.disabled = false
    }
  }
  save.onclick = async () => {
    saving = true
    save.disabled = true
    try {
      await request(api + '/save', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'bind', kind: 'formal', containerId, presetId: select.value || null,
          enabled: toggle.checked, expectRevision: row.revision }) })
      notifyEnvironment({ containerId })
      notifyChanged?.()
      if (signal.aborted) return
      row = (await read(api + '?bindings=1')).containers.find(row => row.kind === 'formal' && row.id === containerId)
      if (!signal.aborted) render()
    } catch (error) {
      if (!signal.aborted) {
        status.textContent = error.message
        save.disabled = false
        if (error.status === 409) reload.hidden = false
      }
    } finally {
      saving = false
    }
  }
  return {
    // 草稿与服务器绑定不一致即视为未保存；保存在途时不算草稿。
    isDirty: () => !saving && (select.value !== (row?.presetId ?? '') || toggle.checked !== Boolean(row?.enabled && row?.presetId)),
  }
}
