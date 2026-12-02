export function client(id, signal) {
  const root = '/twin/api/' + id
  return async (path, method = 'GET', body) => {
    const response = await fetch(root + path, {
      method, signal, cache: 'no-store',
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(result.message), { status: response.status })
    return id === 'viewport-interaction' ? result.data : result
  }
}

export function announce(id, revision) {
  if (typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel('tunnel-' + id)
  channel.postMessage({ revision })
  channel.close()
}

export async function mountInstances(host, { signal }, id, mountEditor) {
  const request = client(id, signal)
  host.innerHTML = `<fieldset><legend>逻辑实例</legend>
    <label>选择实例 <select></select></label> <label>实例名称 <input maxlength="128"></label>
    <button type="button" data-action="create">新建</button> <button type="button" data-action="copy">复制</button>
    <button type="button" data-action="rename">重命名</button> <button type="button" data-action="delete">删除实例</button>
    <button type="button" data-action="cleanup">清理孤儿绑定</button>
    <output role="status"></output></fieldset><section></section>`
  const bar = host.querySelector('fieldset')
  const select = bar.querySelector('select')
  const name = bar.querySelector('input')
  const feedback = bar.querySelector('output')
  const editor = host.querySelector('section')
  let rows = []
  let session
  const selectRow = () => {
    session?.abort()
    editor.replaceChildren()
    session = new AbortController()
    const row = rows.find(item => item.id === select.value)
    name.value = row?.name ?? ''
    if (row) mountEditor(editor, row, AbortSignal.any([signal, session.signal]), saved => Object.assign(row, saved))
  }
  async function load(selected) {
    rows = await request('/instances')
    select.replaceChildren(...rows.map(row => new Option(row.name, row.id)))
    select.value = rows.some(row => row.id === selected) ? selected : (rows.find(row => row.id === 'default') ?? rows[0])?.id ?? ''
    selectRow()
  }
  select.addEventListener('change', selectRow, { signal })
  bar.addEventListener('click', async event => {
    const action = event.target.closest('button')?.dataset.action
    if (!action) return
    const row = rows.find(item => item.id === select.value)
    const path = '/instances/' + encodeURIComponent(select.value)
    const body = { name: name.value, expectRevision: row?.revision }
    bar.disabled = true
    try {
      let selected = select.value
      if (action === 'cleanup') {
        const cleaned = await request('/orphans/cleanup', 'POST', {})
        feedback.textContent = '已清理孤儿绑定 ' + cleaned.length + ' 条。'
      } else {
        if (action === 'delete') {
          if (!row || !confirm('删除实例「' + row.name + '」？')) return
          await request(path, 'DELETE', body)
        } else {
          if (action !== 'create' && !row) throw new Error('请先选择实例。')
          const route = action === 'create' ? '/instances' : action === 'copy' ? path + '/copy' : path
          selected = (await request(route, action === 'rename' ? 'PATCH' : 'POST', body)).id
        }
        await load(selected)
        feedback.textContent = '已保存。'
      }
      announce(id)
    } catch (error) { if (!signal.aborted) feedback.textContent = error.message }
    finally { bar.disabled = false }
  }, { signal })
  await load()
}

export async function mountBinding(host, { containerId, editable, signal }, id, summarize) {
  const request = client(id, signal)
  const path = '/bindings/' + encodeURIComponent(containerId)
  host.innerHTML = `<fieldset><legend>容器绑定</legend><label><input type="checkbox"> 启用</label>
    <label>逻辑实例 <select></select></label><p data-summary></p>
    <button type="button">保存绑定</button> <button type="button">解除绑定</button></fieldset>
    <a>配置插件实例</a><p role="status"></p>`
  host.querySelector('a').href = '/twin/plugins?plugin=' + id + '&tab=config'
  const form = host.querySelector('fieldset')
  const select = form.querySelector('select')
  const enabled = form.querySelector('input')
  const status = host.querySelector('[role=status]')
  const [save, unbind] = form.querySelectorAll('button')
  let revision
  async function load() {
    const { instances, binding } = await request(path)
    select.replaceChildren(new Option('请选择', ''), ...instances.map(row => new Option(row.name, row.id)))
    select.value = binding?.instanceId ?? ''
    enabled.checked = binding?.enabled ?? false
    revision = binding?.revision ?? 0
    unbind.disabled = !binding
    const summary = () => {
      const row = instances.find(row => row.id === select.value)
      form.querySelector('[data-summary]').textContent = row ? summarize(row) : '尚未选择实例。'
      save.disabled = !row
    }
    select.onchange = summary
    summary()
  }
  form.disabled = true
  await load()
  form.disabled = !editable
  form.addEventListener('click', async event => {
    if (![save, unbind].includes(event.target) || !editable) return
    form.disabled = true
    try {
      const row = await request(path, event.target === save ? 'PUT' : 'DELETE',
        { expectRevision: revision, instanceId: select.value, enabled: enabled.checked })
      announce(id, row?.revision)
      await load()
      status.textContent = '已保存。'
    } catch (error) {
      if (!signal.aborted) {
        status.textContent = error.message
        if (error.status === 409) await load()
      }
    } finally { form.disabled = !editable }
  }, { signal })
}
