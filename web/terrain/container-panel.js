import { terrainApi, broadcastTerrain } from './panel-api.js'

async function request(path, signal, options = {}) {
  const response = await fetch(path, {
    ...options, signal,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
  })
  const body = await response.json()
  if (!response.ok || body.code !== 0) {
    throw Object.assign(new Error(body.message || `请求失败 (${response.status})`), { status: response.status })
  }
  return body.data
}

export async function mountContainerConfigPanel(host, { containerId, containerEnabled, editable, signal: parentSignal, notifyChanged }) {
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  const path = terrainApi + '/containers/' + encodeURIComponent(containerId)
  const form = document.createElement('form')
  form.innerHTML = `<fieldset>
    <p data-container-disabled hidden>当前容器已停用，保存的绑定将在重新启用容器后生效</p>
    <label><input type="checkbox" name="enabled">启用地形</label>
    <label>地形实例<select name="instanceId"><option value="">未绑定</option></select></label>
    <p data-summary></p>
    <div><button type="submit" data-save>保存地形绑定</button>
    <button type="button" data-reload hidden>重新加载服务器绑定</button></div>
    </fieldset><p role="status"></p>
    <a>管理地形实例</a>`
  const { enabled, instanceId } = form.elements
  const fieldset = form.querySelector('fieldset')
  const status = form.querySelector('[role=status]')
  const save = form.querySelector('[data-save]')
  const reload = form.querySelector('[data-reload]')
  const link = form.querySelector('a')
  form.querySelector('[data-container-disabled]').hidden = containerEnabled !== false
  link.href = '/twin/plugins?' + new URLSearchParams({
    plugin: 'terrain', tab: 'config', fromContainer: containerId, fromTab: 'plugin/terrain',
  })
  let snapshot
  let binding
  let conflict = false
  let previous = ''
  let saving = false
  function summarize(autoEnable = false) {
    const item = snapshot.instances.find(row => row.id === instanceId.value)
    const model = item && snapshot.models.find(row => row.id === item.modelId)
    form.querySelector('[data-summary]').textContent = item ? [
      '模型 ' + (model?.name || '未选择'), '网格前缀 ' + (item.meshPattern || '全部'),
      '位置 ' + item.position.join(', '), '旋转 ' + item.rotation.join(', '),
      item.bend.enabled ? `弯曲起点 ${item.bend.bendStart} m，半径 ${item.bend.radius} m，淡出 ${item.bend.fadeStart}–${item.bend.fadeEnd} m` : '弯曲已关闭',
    ].join(' · ') : '未绑定地形实例。'
    enabled.disabled = !item
    if (!item) enabled.checked = false
    // 从未绑定状态首次选定实例时直接启用，避免「配了不生效」。
    else if (autoEnable && !binding) enabled.checked = true
  }
  async function refresh() {
    snapshot = await request(terrainApi, signal)
    binding = snapshot.bindings.find(row => row.containerId === containerId)
    instanceId.replaceChildren(new Option('未绑定', ''), ...snapshot.instances.map(row => new Option(row.name, row.id)))
    instanceId.value = binding?.instanceId || ''
    enabled.checked = Boolean(binding?.enabled)
    previous = instanceId.value
    conflict = false
    reload.hidden = true
    save.disabled = false
    summarize()
  }
  await refresh()
  signal?.throwIfAborted()
  fieldset.disabled = !editable
  host.replaceChildren(form)
  instanceId.addEventListener('change', () => {
    const wasEmpty = previous === ''
    previous = instanceId.value
    summarize(wasEmpty && Boolean(instanceId.value))
  }, { signal })
  reload.addEventListener('click', async () => {
    reload.disabled = true
    try {
      await refresh()
      if (!signal.aborted) status.textContent = '已加载服务器绑定。'
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message
    } finally {
      reload.disabled = false
    }
  }, { signal })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (fieldset.disabled || conflict) return
    saving = true
    fieldset.disabled = true
    try {
      if (instanceId.value || binding) {
        await request(path, signal, {
          method: instanceId.value ? 'PUT' : 'DELETE',
          body: JSON.stringify({ instanceId: instanceId.value, enabled: enabled.checked, expectRevision: binding?.revision || 0 }),
        })
        broadcastTerrain()
        notifyChanged?.()
      }
      status.textContent = '地形绑定已保存。'
      await refresh()
    } catch (error) {
      if (!signal?.aborted) {
        if (error.status === 409) {
          // 冲突时保留用户刚选的实例与启停草稿，等用户显式重新加载。
          conflict = true
          save.disabled = true
          reload.hidden = false
          status.textContent = '绑定已变化，当前草稿已保留。' + error.message
        } else {
          status.textContent = error.message
          await refresh().catch(() => {})
        }
      }
    } finally { saving = false; fieldset.disabled = !editable }
  }, { signal })
  return {
    // 草稿与服务器绑定不一致即视为未保存；保存在途时不算草稿。
    isDirty: () => !saving && (instanceId.value !== (binding?.instanceId || '') || enabled.checked !== Boolean(binding?.enabled)),
  }
}
