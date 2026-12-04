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

// 轻量白瓷样式：只作用于多实例壳与容器插槽，沿用 open-design.css 的变量与 .btn。
const panelStyles = `<style>
  .instance-shell, .instance-binding {
    min-width: 0; display: grid; gap: var(--s3, 12px); padding: var(--s4, 16px);
    background: var(--raised, #fff); border: 1px solid var(--line, #d6e0eb); border-radius: var(--radius, 12px);
  }
  .instance-shell legend, .instance-binding legend { padding-inline: var(--s2, 8px); font-weight: 650; color: var(--ink, #182c40); }
  .instance-bar { display: flex; flex-wrap: wrap; gap: var(--s3, 12px); align-items: end; }
  .instance-bar label { display: grid; gap: var(--s1, 4px); color: var(--muted, #4d6175); font-size: .85rem; }
  .instance-bar select, .instance-bar input {
    min-height: 36px; padding: 0 var(--s2, 8px); border: 1px solid var(--line, #d6e0eb);
    border-radius: 8px; background: var(--raised, #fff); color: var(--ink, #182c40);
  }
  .instance-bar select:focus, .instance-bar input:focus { outline: 2px solid var(--accent, #1759a7); outline-offset: 1px; }
  .instance-select-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2, 8px); }
  .instance-revision { color: var(--muted, #4d6175); font-variant-numeric: tabular-nums; }
  .instance-actions { display: contents; }
  .instance-notes { display: grid; gap: var(--s1, 4px); }
  .instance-references, .instance-orphans, .instance-back { margin: 0; color: var(--muted, #4d6175); overflow-wrap: anywhere; }
  /* 窄屏把实例栏压成两列字段 + 两行按钮，避免多实例壳把下方配置表单挤出首屏。 */
  @media (max-width: 767px) {
    .instance-shell { gap: 8px; }
    .instance-shell > legend {
      position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
      overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
    }
    .instance-bar { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 8px; align-items: end; }
    .instance-bar label { gap: 2px; font-size: 12px; }
    .instance-bar select, .instance-bar input { min-height: 34px; }
    .instance-select-row { gap: 4px; }
    .instance-select-row select { flex: 1 1 auto; min-width: 0; }
    .instance-bar label > input { width: 100%; min-width: 0; }
    .instance-revision { font-size: 12px; }
    .instance-actions { display: grid; grid-column: 1 / -1; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
    .instance-actions .btn { min-height: 34px; padding: 4px 6px; font-size: 12px; white-space: normal; }
    .instance-notes { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; }
  }
  .instance-references a, .instance-back a { color: var(--accent, #1759a7); }
  .binding-warning {
    margin: 0; padding: var(--s2, 8px) var(--s3, 12px); border: 1px solid #e6b4b9;
    border-radius: 8px; background: #fce7e9; color: #972b37;
  }
  .instance-binding { gap: var(--s2, 8px); }
</style>`

// 回跳参数只接受本应用生成的安全字符，避免把任意地址带进链接。
function returnLink(search) {
  const params = new URLSearchParams(search)
  const container = params.get('fromContainer') ?? ''
  const tab = params.get('fromTab') ?? ''
  if (!/^[\w-]{1,128}$/.test(container)) return null
  const query = new URLSearchParams({ container })
  if (/^plugin\/[\w-]{1,128}$/.test(tab)) query.set('tab', tab)
  return { container, href: '/twin/scene-containers?' + query }
}

function containerLinks(row) {
  const ids = Array.isArray(row?.containerIds) ? row.containerIds : null
  if (!ids) return null
  if (!ids.length) return '无容器引用。'
  const fragment = document.createDocumentFragment()
  fragment.append('被容器引用：')
  ids.forEach((id, index) => {
    if (index) fragment.append('、')
    const link = document.createElement('a')
    link.href = '/twin/scene-containers?' + new URLSearchParams({ container: id })
    link.textContent = id
    fragment.append(link)
  })
  fragment.append('。')
  return fragment
}

export async function mountInstances(host, { signal }, id, mountEditor) {
  const request = client(id, signal)
  host.innerHTML = `${panelStyles}<fieldset class="instance-shell"><legend>逻辑实例</legend>
    <p class="instance-back" data-back hidden><a></a></p>
    <div class="instance-bar">
      <label>选择实例 <span class="instance-select-row"><select data-control-kind="input"></select><span class="instance-revision" data-revision>修订 —</span></span></label>
      <label>实例名称 <input maxlength="128" data-control-kind="input"></label>
      <div class="instance-actions">
        <button type="button" class="btn" data-control-kind="button" data-action="create">新建</button>
        <button type="button" class="btn" data-control-kind="button" data-action="copy">复制</button>
        <button type="button" class="btn" data-control-kind="button" data-action="rename">重命名</button>
        <button type="button" class="btn" data-control-kind="button" data-action="delete">删除实例</button>
        <button type="button" class="btn" data-control-kind="button" data-action="cleanup">清理孤儿绑定</button>
        <button type="button" class="btn" data-control-kind="button" data-action="refresh">刷新列表</button>
      </div>
    </div>
    <div class="instance-notes"><p class="instance-references" data-references></p>
    <p class="instance-orphans" data-orphans hidden></p></div>
    <output role="status"></output></fieldset><section></section>`
  const bar = host.querySelector('.instance-shell')
  const select = bar.querySelector('select')
  const name = bar.querySelector('input')
  const feedback = bar.querySelector('output')
  const editor = host.querySelector('section')
  const revisionLabel = bar.querySelector('[data-revision]')
  const references = bar.querySelector('[data-references]')
  const orphansNote = bar.querySelector('[data-orphans]')
  const cleanup = bar.querySelector('[data-action="cleanup"]')
  const back = bar.querySelector('[data-back]')
  const backLink = returnLink(location.search)
  if (backLink) {
    back.hidden = false
    const link = back.querySelector('a')
    link.textContent = '← 返回场景容器（' + backLink.container + '）'
    link.href = backLink.href
  }
  let rows = []
  let session
  let updateEditorRevision
  let editorDirty
  let orphans
  let lastSelected = ''

  function renderOrphans() {
    if (!Array.isArray(orphans)) {
      orphansNote.hidden = true
      cleanup.disabled = false
      return
    }
    orphansNote.hidden = false
    orphansNote.textContent = orphans.length
      ? `孤儿绑定 ${orphans.length} 条：${orphans.map(item => item.containerId ?? item.id ?? String(item)).join('、')}`
      : '当前没有孤儿绑定。'
    cleanup.disabled = orphans.length === 0
  }

  async function loadOrphans() {
    try {
      const result = await request('/orphans')
      orphans = Array.isArray(result) ? result : null
    } catch {
      // 离线或旧版本没有 /orphans 时静默降级，不打断实例管理。
      orphans = null
    }
    if (!signal.aborted) renderOrphans()
  }

  const isDirty = () => Boolean(editorDirty?.())

  function selectRow() {
    session?.abort()
    editor.replaceChildren()
    session = new AbortController()
    const row = rows.find(item => item.id === select.value)
    name.value = row?.name ?? ''
    revisionLabel.textContent = '修订 ' + (row ? 'r' + row.revision : '—')
    const links = containerLinks(row)
    if (links === null) references.replaceChildren()
    else references.replaceChildren(links)
    const delBtn = bar.querySelector('[data-action="delete"]')
    if (delBtn) {
      delBtn.disabled = !row || row.id === 'default' || (row.containerIds?.length ?? 0) > 0
      delBtn.title = row?.id === 'default' ? '默认实例受保护，不可删除'
        : row?.containerIds?.length ? '实例仍被容器引用，请先解除这些容器的绑定' : ''
    }
    updateEditorRevision = undefined
    editorDirty = undefined
    if (!row) return
    const result = mountEditor(editor, row, AbortSignal.any([signal, session.signal]), saved => {
      Object.assign(row, saved)
      if (Number.isSafeInteger(saved?.revision)) revisionLabel.textContent = '修订 r' + saved.revision
    })
    // 兼容旧的 setRevision 函数返回与新的 { setRevision, isDirty } 对象返回。
    if (typeof result === 'function') updateEditorRevision = result
    else {
      updateEditorRevision = result?.setRevision
      editorDirty = result?.isDirty
    }
  }

  async function load(selected) {
    rows = await request('/instances')
    select.replaceChildren(...rows.map(row => new Option(row.name, row.id)))
    select.value = rows.some(row => row.id === selected) ? selected : (rows.find(row => row.id === 'default') ?? rows[0])?.id ?? ''
    lastSelected = select.value
    selectRow()
  }

  select.addEventListener('change', () => {
    if (isDirty() && !confirm('当前实例有未保存的修改，切换实例将放弃这些草稿。确认切换吗？')) {
      select.value = lastSelected
      return
    }
    lastSelected = select.value
    selectRow()
  }, { signal })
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
        const found = await request('/orphans')
        if (!Array.isArray(found) || found.length === 0) {
          feedback.textContent = '当前没有需要清理的孤儿绑定。'
          return
        }
        const ids = found.map(item => item.containerId ?? item.id ?? String(item)).join('、')
        if (!confirm(`发现 ${found.length} 条孤儿容器绑定（${ids}），确认清理吗？`)) return
        const cleaned = await request('/orphans/cleanup', 'POST', {})
        feedback.textContent = '已清理孤儿绑定 ' + cleaned.length + ' 条。'
      } else {
        if (action === 'rename') {
          if (!row) throw new Error('请先选择实例。')
          const saved = await request(path, 'PATCH', body)
          Object.assign(row, saved)
          name.value = saved.name
          select.selectedOptions[0].text = saved.name
          revisionLabel.textContent = '修订 r' + saved.revision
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
    finally {
      bar.disabled = false
      if (!signal.aborted) void loadOrphans()
    }
  }, { signal })
  await load()
  void loadOrphans()

  return {
    dispose() { session?.abort() },
    hasUnsavedChanges: isDirty,
  }
}

export async function mountBinding(host, { containerId, containerEnabled, editable, signal, notifyChanged }, id, summarize) {
  const request = client(id, signal)
  const path = '/bindings/' + encodeURIComponent(containerId)
  host.innerHTML = `${panelStyles}<fieldset class="instance-binding"><legend>容器绑定</legend>
    <p class="binding-warning" data-container-disabled hidden>当前容器已停用，保存的绑定将在重新启用容器后生效</p>
    <label><input type="checkbox"> 启用</label>
    <label>逻辑实例 <select data-control-kind="input"></select></label><p data-summary></p>
    <div><button type="button" class="btn" data-control-kind="button">保存绑定</button>
    <button type="button" class="btn" data-control-kind="button">解除绑定</button></div></fieldset>
    <a>配置插件实例</a><p role="status"></p>
    <button type="button" class="btn" data-control-kind="button" data-reload hidden>重新加载服务器绑定</button>`
  const returnParams = new URLSearchParams({ plugin: id, tab: 'config', fromContainer: containerId, fromTab: 'plugin/' + id })
  host.querySelector('a').href = '/twin/plugins?' + returnParams
  host.querySelector('[data-container-disabled]').hidden = containerEnabled !== false
  const form = host.querySelector('fieldset')
  const select = form.querySelector('select')
  const enabled = form.querySelector('input')
  const status = host.querySelector('[role=status]')
  const [save, unbind] = form.querySelectorAll('button')
  const reload = host.querySelector('[data-reload]')
  let revision
  let binding
  let conflict = false
  async function load() {
    const { instances, binding: current } = await request(path)
    binding = current
    select.replaceChildren(new Option('请选择', ''), ...instances.map(row => new Option(row.name, row.id)))
    select.value = binding?.instanceId ?? ''
    enabled.checked = binding?.enabled ?? false
    enabled.disabled = !select.value
    revision = binding?.revision ?? 0
    conflict = false
    reload.hidden = true
    unbind.disabled = !binding
    const summary = () => {
      const row = instances.find(row => row.id === select.value)
      form.querySelector('[data-summary]').textContent = row ? summarize(row) : '尚未选择实例。'
      save.disabled = conflict || !row
    }
    select.onchange = () => {
      // 首次从未绑定状态选定具体实例时直接启用，避免「配了不生效」。
      if (!binding && select.value) enabled.checked = true
      if (!select.value) enabled.checked = false
      enabled.disabled = !select.value
      summary()
    }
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
  return {
    // 草稿与服务器绑定不一致即视为未保存。
    isDirty: () => select.value !== (binding?.instanceId ?? '') || enabled.checked !== Boolean(binding?.enabled),
  }
}
