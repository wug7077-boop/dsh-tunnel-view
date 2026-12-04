export function client(id, signal) {
  const root = '/twin/api/' + id
  return async (path, method = 'GET', body) => {
    const response = await fetch(root + path, {
      method, signal, cache: 'no-store',
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    })
    let result = null
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      try { result = await response.json() } catch { result = null }
    }
    if (!response.ok || result === null) {
      throw Object.assign(new Error(result?.message || `请求失败（HTTP ${response.status}）`), { status: response.status })
    }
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
    <button type="button" data-action="refresh">刷新列表</button>
    <output role="status"></output></fieldset><section></section>`
  const bar = host.querySelector('fieldset')
  const select = bar.querySelector('select')
  const name = bar.querySelector('input')
  const feedback = bar.querySelector('output')
  const editor = host.querySelector('section')
  let rows = []
  let session
  let updateEditorRevision
  const selectRow = () => {
    session?.abort()
    editor.replaceChildren()
    session = new AbortController()
    const row = rows.find(item => item.id === select.value)
    name.value = row?.name ?? ''
    const delBtn = bar.querySelector('[data-action="delete"]')
    if (delBtn) {
      delBtn.disabled = !row || row.id === 'default'
      delBtn.title = row?.id === 'default' ? '默认实例受保护，不可删除' : ''
    }
    updateEditorRevision = row && mountEditor(editor, row, AbortSignal.any([signal, session.signal]), saved => Object.assign(row, saved))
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
      if (action === 'refresh') {
        await load(selected)
        feedback.textContent = '已刷新实例列表。'
      } else if (action === 'cleanup') {
        const orphans = await request('/orphans')
        if (!Array.isArray(orphans) || orphans.length === 0) {
          feedback.textContent = '当前没有需要清理的孤儿绑定。'
          return
        }
        const ids = orphans.map(item => item.containerId ?? item.id ?? String(item)).join('、')
        if (!confirm(`发现 ${orphans.length} 条孤儿容器绑定（${ids}），确认清理吗？`)) return
        const cleaned = await request('/orphans/cleanup', 'POST', {})
        feedback.textContent = '已清理孤儿绑定 ' + cleaned.length + ' 条。'
      } else {
        if (action === 'rename') {
          if (!row) throw new Error('请先选择实例。')
          const saved = await request(path, 'PATCH', body)
          Object.assign(row, saved)
          name.value = saved.name
          select.selectedOptions[0].text = saved.name
          updateEditorRevision?.(saved.revision)
        } else if (action === 'delete') {
          if (!row) return
          if (row.id === 'default') throw new Error('默认实例受保护，不可删除。')
          if (!confirm('删除实例「' + row.name + '」？')) return
          await request(path, 'DELETE', body)
        } else {
          if (action !== 'create' && !row) throw new Error('请先选择实例。')
          let nextName = name.value.trim()
          if (action === 'create') {
            if (!nextName || (row && nextName === row.name)) {
              throw new Error('请先在「实例名称」输入新的名称后再新建。')
            }
          } else if (action === 'copy' && (!nextName || nextName === row.name)) {
            nextName = `${row.name} 副本`
          }
          const route = action === 'create' ? '/instances' : path + '/copy'
          selected = (await request(route, 'POST', { ...body, name: nextName })).id
        }
        if (action !== 'rename') await load(selected)
        feedback.textContent = '已保存。'
      }
      announce(id)
    } catch (error) {
      if (!signal.aborted) {
        feedback.textContent = error.status === 409 ? `${error.message}（可点击「刷新列表」同步最新修订）` : error.message
      }
    }
    finally { bar.disabled = false }
  }, { signal })
  await load()
}

export async function mountBinding(host, { containerId, editable, signal, notifyChanged }, id, summarize) {
  const request = client(id, signal)
  const path = '/bindings/' + encodeURIComponent(containerId)
  host.innerHTML = `<fieldset><legend>容器绑定</legend><label><input type="checkbox"> 启用</label>
    <label>逻辑实例 <select></select></label><p data-summary></p>
    <button type="button">保存绑定</button> <button type="button">解除绑定</button></fieldset>
    <a>配置插件实例</a><p role="status"></p>
    <button type="button" data-reload hidden>重新加载服务器绑定</button>`
  host.querySelector('a').href = '/twin/plugins?plugin=' + id + '&tab=config'
  const form = host.querySelector('fieldset')
  const select = form.querySelector('select')
  const enabled = form.querySelector('input')
  const status = host.querySelector('[role=status]')
  const [save, unbind] = form.querySelectorAll('button')
  const reload = host.querySelector('[data-reload]')
  let revision
  let conflict = false
  async function load() {
    const { instances, binding } = await request(path)
    select.replaceChildren(new Option('请选择', ''), ...instances.map(row => new Option(row.name, row.id)))
    select.value = binding?.instanceId ?? ''
    enabled.checked = binding?.enabled ?? false
    revision = binding?.revision ?? 0
    conflict = false
    reload.hidden = true
    unbind.disabled = !binding
    const summary = () => {
      const row = instances.find(row => row.id === select.value)
      form.querySelector('[data-summary]').textContent = row ? summarize(row) : '尚未选择实例。'
      save.disabled = conflict || !row
    }
    select.onchange = summary
    summary()
  }
  reload.addEventListener('click', async () => {
    reload.disabled = true
    try {
      await load()
      status.textContent = '已加载服务器绑定。'
    } catch (error) { if (!signal.aborted) status.textContent = error.message }
    finally { reload.disabled = false }
  }, { signal })
  form.disabled = true
  await load()
  form.disabled = !editable
  form.addEventListener('click', async event => {
    if (![save, unbind].includes(event.target) || !editable || conflict) return
    form.disabled = true
    try {
      const row = await request(path, event.target === save ? 'PUT' : 'DELETE',
        { expectRevision: revision, instanceId: select.value, enabled: enabled.checked })
      announce(id, row?.revision)
      notifyChanged?.()
      await load()
      status.textContent = '已保存。'
    } catch (error) {
      if (!signal.aborted) {
        status.textContent = error.message
        if (error.status === 409) {
          conflict = true
          save.disabled = unbind.disabled = true
          const message = '绑定已变化，当前草稿已保留。'
          status.textContent = message
          try {
            const { instances, binding } = await request(path)
            const name = instances.find(row => row.id === binding?.instanceId)?.name
            status.textContent = binding
              ? `${message}服务器绑定「${name ?? binding.instanceId}」，${binding.enabled ? '已启用' : '已停用'}，修订 ${binding.revision}。`
              : message + '服务器当前未绑定。'
          } catch (readError) { if (!signal.aborted) status.textContent = message + readError.message }
          reload.hidden = false
        }
      }
    } finally { form.disabled = !editable }
  }, { signal })
}
