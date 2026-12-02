import { requestTerrain, terrainApi, broadcastTerrain } from './panel-api.js'

export async function mountContainerConfigPanel(host, { containerId, editable, signal, notifyChanged }) {
  const path = terrainApi + '/containers/' + encodeURIComponent(containerId)
  const form = document.createElement('form')
  form.innerHTML = `<fieldset>
    <label><input type="checkbox" name="enabled">启用地形</label>
    <label>地形实例<select name="instanceId"><option value="">未绑定</option></select></label>
    <p data-summary></p><button>保存地形绑定</button>
    </fieldset><p role="status"></p>
    <a href="/twin/plugins?plugin=terrain&amp;tab=config">管理地形实例</a>`
  const { enabled, instanceId } = form.elements
  const fieldset = form.querySelector('fieldset')
  const status = form.querySelector('[role=status]')
  let snapshot
  let binding
  function summarize() {
    const item = snapshot.instances.find(row => row.id === instanceId.value)
    const model = item && snapshot.models.find(row => row.id === item.modelId)
    form.querySelector('[data-summary]').textContent = item ? [
      '模型 ' + (model?.name || '未选择'), '网格前缀 ' + (item.meshPattern || '全部'),
      '位置 ' + item.position.join(', '), '旋转 ' + item.rotation.join(', '),
      item.bend.enabled ? `弯曲起点 ${item.bend.bendStart} m，半径 ${item.bend.radius} m，淡出 ${item.bend.fadeStart}–${item.bend.fadeEnd} m` : '弯曲已关闭',
    ].join(' · ') : '未绑定地形实例。'
    enabled.disabled = !item
    if (!item) enabled.checked = false
  }
  async function refresh() {
    snapshot = await requestTerrain(terrainApi, signal)
    binding = snapshot.bindings.find(row => row.containerId === containerId)
    instanceId.replaceChildren(new Option('未绑定', ''), ...snapshot.instances.map(row => new Option(row.name, row.id)))
    instanceId.value = binding?.instanceId || ''
    enabled.checked = Boolean(binding?.enabled)
    summarize()
  }
  await refresh()
  signal?.throwIfAborted()
  fieldset.disabled = !editable
  host.replaceChildren(form)
  instanceId.addEventListener('change', summarize, { signal })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (fieldset.disabled) return
    fieldset.disabled = true
    try {
      if (instanceId.value || binding) {
        await requestTerrain(path, signal, {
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
        status.textContent = error.message
        await refresh().catch(() => {})
      }
    } finally { fieldset.disabled = !editable }
  }, { signal })
}
