import { client, announce } from '../plugin-instance-panels.js'

export async function mountContainerConfigPanel(host, { containerId, containerEnabled, editable, signal: parentSignal, notifyChanged }) {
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
    .vegetation-slot .binding-warning {
      margin:0; padding:8px 12px; border:1px solid #e6b4b9; border-radius:8px; background:#fce7e9; color:#972b37
    }
    @media (max-width:680px) { .vegetation-slot .slot-fields { display:grid; grid-template-columns:minmax(0,1fr) } }
  </style><fieldset class="vegetation-slot"><legend>植被绑定</legend>
    <p class="binding-warning" data-container-disabled hidden>当前容器已停用，保存的绑定将在重新启用容器后生效</p>
    <div class="slot-fields"><label><input type="checkbox"> 启用植被</label>
    <label>植被实例 <select></select></label><button type="button" data-save>保存</button>
    <button type="button" data-reload hidden>重新加载服务器绑定</button></div>
    <p data-summary></p><output role="status"></output>
  </fieldset><a>前往实例与容器 Mesh 绑定</a>`
  // 首次 paint 会创建下面的按钮；测试桩只提供既有字段，缺失时跳过新增提示的重置。
  if (host.querySelector('[data-container-disabled]')) host.querySelector('[data-container-disabled]').hidden = containerEnabled !== false
  const bar = host.querySelector('fieldset'), select = bar.querySelector('select'), enabled = bar.querySelector('input')
  const status = bar.querySelector('output')
  const save = bar.querySelector('[data-save]')
  const reload = bar.querySelector('[data-reload]')
  let currentBinding
  let conflict = false
  let saving = false
  async function refresh() {
    const state = await request('/overview')
    signal.throwIfAborted()
    const binding = state.containerBindings.find(b => b.containerId === containerId && !b.orphan)
    currentBinding = binding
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
      instance: instance?.id ?? 'default', container: containerId, fromContainer: containerId, fromTab: 'plugin/vegetation' })
    host.querySelector('a').href = '/twin/plugins?' + params
    conflict = false
    if (reload) reload.hidden = true
    if (save) save.disabled = false
    return state.revision
  }
  bar.disabled = true
  let revision = await refresh()
  signal.throwIfAborted()
  bar.disabled = editable === false
  const reloadHandler = async () => {
    reload.disabled = true
    try {
      revision = await refresh()
      if (!signal.aborted) status.textContent = '已加载服务器绑定。'
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      if (reload) reload.disabled = false
    }
  }
  if (reload) reload.addEventListener('click', reloadHandler, { signal })
  const saveHandler = async () => {
    if (conflict) return
    saving = true
    bar.disabled = true
    try {
      const saved = await write(path, select.value ? 'PUT' : 'DELETE', { expectRevision: revision,
        instanceId: select.value, enabled: enabled.checked })
      revision = saved.revision
      signal.throwIfAborted()
      announce('vegetation', revision)
      notifyChanged?.()
      revision = await refresh()
      signal.throwIfAborted()
      status.textContent = '绑定已保存。'
    } catch (error) {
      signal.throwIfAborted()
      if (error.status === 409) {
        // 冲突时保留用户刚选的实例与启停草稿，等用户显式重新加载。
        const draft = { instanceId: select.value, enabled: enabled.checked }
        conflict = true
        if (save) save.disabled = true
        if (reload) reload.hidden = false
        status.textContent = error.message
        try {
          revision = await refresh()
          // refresh 会按服务器绑定复位表单，这里把冲突草稿放回去。
          select.value = draft.instanceId
          enabled.checked = draft.enabled
          conflict = true
          if (save) save.disabled = true
          if (reload) reload.hidden = false
        } catch {
          // 卸载或再次冲突时静默结束，提示信息保持可见。
        }
      } else {
        status.textContent = error.message
        try {
          revision = await refresh()
        } catch (recoveryError) {
          signal.throwIfAborted()
          status.textContent = error.message + ' 刷新失败：' + recoveryError.message
        }
      }
    } finally { saving = false; if (!signal.aborted) bar.disabled = editable === false }
  }
  if (save) save.addEventListener('click', saveHandler, { signal })
  else bar.addEventListener('click', saveHandler, { signal })
  return {
    dispose: () => controller.abort(),
    // 草稿与服务器绑定不一致即视为未保存；保存在途时不算草稿。
    isDirty: () => !saving && (select.value !== (currentBinding?.instanceId ?? '') || enabled.checked !== (currentBinding?.enabled ?? true)),
  }
}

export { mountContainerConfigPanel as mountContainerPanel }
