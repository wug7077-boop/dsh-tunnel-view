import './config-panel.css'

import { terrainApi as api, requestTerrain, broadcastTerrain as broadcast } from './panel-api.js'
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character])
const bytes = value => `${(Number(value || 0) / 1048576).toFixed(2)} MB`
const vector = value => (Array.isArray(value) ? value : [0, 0, 0]).join(', ')
const defaultBend = { enabled: false, bendStart: 500, radius: 10000, fadeStart: 20000, fadeEnd: 30000 }

export function mountPluginConfigPanel(container, { signal } = {}) {
  if (signal?.aborted) return
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  let snapshot = { models: [], versions: [], instances: [], bindings: [], containers: [], orphans: [] }
  let busy = false
  let upload = null
  // 脏实例的未保存草稿：baseRevision 记录入稿时的服务器修订，values 在重绘前从表单快照。
  const dirtyInstances = new Map()
  const meshName = entry => typeof entry === 'string' ? entry : String(entry?.name ?? '')
  const modelMeshes = modelId => {
    const model = (snapshot.models || []).find(row => String(row.id) === String(modelId))
    if (!model?.currentVersionId) return []
    const version = (snapshot.versions || []).find(row => row.id === model.currentVersionId)
    if (!Array.isArray(version?.meshes)) return []
    return [...new Set(version.meshes.map(meshName).filter(Boolean))]
  }
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL('./config-panel.css', import.meta.url).href
  const panel = document.createElement('div')
  panel.className = 'terrain-config'
  panel.innerHTML = `
    <header class="terrain-heading">
      <h2>地形配置</h2>
      <button type="button" class="terrain-secondary" data-refresh>刷新配置</button>
    </header>
    <div role="status" aria-live="polite" data-status></div>
    <div data-content></div>`
  container.replaceChildren(style, panel)
  const content = container.querySelector('[data-content]')
  const status = container.querySelector('[data-status]')
  const announce = (message, error = false) => {
    status.textContent = message
    status.classList.toggle('terrain-error', error)
  }
  const request = (path, options) => requestTerrain(path, active, options)
  const render = () => {
    const models = snapshot.models || []
    const versions = snapshot.versions || []
    const bindings = snapshot.bindings || []
    const containerNames = new Map((snapshot.containers || []).map(c => [c.id, c.name || c.id]))
    const modelCards = models.map(model => {
      const current = versions.find(version => version.id === model.currentVersionId)
      const currentMeshes = Array.isArray(current?.meshes) ? [...new Set(current.meshes.map(meshName).filter(Boolean))] : []
      const refInstances = (snapshot.instances || []).filter(item => item.modelId === model.id)
      const rows = versions.filter(version => version.modelId === model.id).map(version => {
        const meshCount = Array.isArray(version.meshes) ? version.meshes.length : 0
        const published = Boolean(version.sha256) && version.id !== model.currentVersionId
        const actions = published ? `<div class="terrain-version-actions">
          <button type="button" class="terrain-secondary" data-switch="${escape(version.id)}"
            data-model="${escape(model.id)}">设为当前版本</button>
          <button type="button" class="terrain-danger" data-remove-version="${escape(version.id)}"
            data-model="${escape(model.id)}">删除版本</button>
        </div>` : ''
        return `<div class="terrain-version">
          <span>${escape(version.version)} · ${bytes(version.fileSize)} · ${meshCount} 个网格 · ${escape(version.sha256 || '待上传')}</span>
          ${actions}
        </div>`
      }).join('')
      const meshPreview = currentMeshes.length
        ? `<p class="terrain-muted terrain-meshes-hint">当前版本网格（${currentMeshes.length}）：${escape(currentMeshes.slice(0, 8).join('、'))}${currentMeshes.length > 8 ? ` 等 ${currentMeshes.length} 个` : ''}</p>`
        : ''
      const instanceHint = refInstances.length
        ? `引用实例：${escape(refInstances.map(item => item.name).join('、'))}`
        : '暂无地形实例引用'
      return `<article class="terrain-card">
        <div class="terrain-section-heading">
          <div><h4>${escape(model.name)}</h4>
            <span class="terrain-muted">当前版本 ${escape(current?.version || '未发布')} · ${instanceHint}</span>
          </div>
          <button type="button" class="terrain-danger" data-delete="${escape(model.id)}">删除模型</button>
        </div>
        ${meshPreview}
        <form class="terrain-inline" data-upload="${escape(model.id)}">
          <label>版本号<input name="version" required></label>
          <label>GLB 文件<input type="file" name="file" accept=".glb" required></label>
          <button>上传版本</button>
          <button type="button" class="terrain-secondary" data-cancel-upload hidden>取消上传</button>
        </form>
        <progress aria-label="GLB 上传进度" hidden max="100" value="0"></progress>
        <div class="terrain-versions">${rows}</div>
      </article>`
    }).join('')
    const instanceCards = snapshot.instances.map(item => {
      const bend = { ...defaultBend, ...item.bend }
      const options = models.map(model => `<option value="${escape(model.id)}"
        ${model.id === item.modelId ? 'selected' : ''}>${escape(model.name)}</option>`).join('')
      const meshes = modelMeshes(item.modelId)
      const listId = `terrain-meshes-${escape(item.id)}`
      const datalist = `<datalist id="${listId}">${meshes.map(name => `<option value="${escape(name)}"></option>`).join('')}</datalist>`
      const refContainers = bindings.filter(row => row.instanceId === item.id)
      const refHtml = refContainers.length
        ? `<div class="terrain-refs"><span class="terrain-muted">引用容器：</span>${refContainers.map(row => {
            const name = containerNames.get(row.containerId) ?? row.containerId
            const href = `/twin/scene-containers?container=${encodeURIComponent(row.containerId)}&tab=terrain`
            return `<a class="terrain-ref-link" href="${escape(href)}">${escape(name)}${row.enabled ? '' : '（已停用）'}</a>`
          }).join('')}</div>`
        : '<div class="terrain-refs"><span class="terrain-muted">暂无场景容器绑定此实例</span></div>'
      const bendFields = [
        ['bendStart', '起始距离'], ['radius', '曲率半径'],
        ['fadeStart', '淡出起始'], ['fadeEnd', '淡出结束'],
      ].map(([key, label]) => `<label>${label}（m）
        <input type="number" step="any" name="${key}" value="${escape(bend[key])}" required>
      </label>`).join('')
      const draft = dirtyInstances.get(item.id)
      const conflict = draft && draft.baseRevision !== item.revision
        ? `<div class="terrain-conflict" role="status">
          <span>服务器上的此实例已更新（当前修订 ${escape(item.revision)}，草稿基于修订 ${escape(draft.baseRevision)}），直接保存会被拒绝。</span>
          <button type="button" class="terrain-secondary" data-discard-draft="${escape(item.id)}">放弃草稿载入服务端最新</button>
        </div>`
        : ''
      return `<form class="terrain-card" data-instance="${escape(item.id)}">
        <div class="terrain-section-heading terrain-instance-heading">
          <label>实例名称<input name="name" required maxlength="255" value="${escape(item.name)}"></label>
          <span class="terrain-draft-note" data-draft-note${draft ? '' : ' hidden'}>有未保存修改</span>
        </div>
        ${conflict}
        ${refHtml}
        <div class="terrain-grid">
          <label>地形模型<select name="modelId"><option value="">未选择</option>${options}</select></label>
          <label>网格名前缀（可选）<input name="meshPattern" list="${listId}" value="${escape(item.meshPattern || '')}" placeholder="全部网格">${datalist}</label>
          <label>位置 X, Y, Z（m）<input name="position" value="${escape(vector(item.position))}"></label>
          <label>旋转 X, Y, Z（弧度 rad）<input name="rotation" value="${escape(vector(item.rotation))}"></label>
        </div>
        <h4>远距弯曲</h4>
        <div class="terrain-bend-head">
          <label class="terrain-check"><input type="checkbox" name="bendEnabled" ${bend.enabled ? 'checked' : ''}>启用弯曲</label>
          <span class="terrain-muted" data-bend-note ${bend.enabled ? 'hidden' : ''}>未启用弯曲，以下参数暂不生效</span>
        </div>
        <div class="terrain-grid terrain-bend${bend.enabled ? '' : ' is-inactive'}">${bendFields}</div>
        <div class="terrain-actions"><button type="button" data-copy="${escape(item.id)}">复制实例</button> <button type="button" class="terrain-danger" data-remove="${escape(item.id)}">删除实例</button> <button>保存实例</button></div>
      </form>`
    }).join('')
    content.innerHTML = `<section class="terrain-section">
      <div class="terrain-section-heading"><h3>地形模型</h3></div>
      <form class="terrain-inline" data-create>
        <label>模型名称<input name="name" required maxlength="200"></label>
        <button>新建模型</button>
      </form>
      ${modelCards || '<p class="terrain-muted">还没有地形模型。输入名称并新建模型以开始上传。</p>'}
    </section>
    <section class="terrain-section">
      <h3>地形逻辑实例</h3>
      <form class="terrain-inline" data-new-instance><label>新实例名称<input name="name" maxlength="255" required></label><button>新建实例</button></form>
      ${instanceCards}
    </section>
    <section class="terrain-section">
      <h3>孤儿绑定</h3>
      <p>${snapshot.directoryOnline ? snapshot.orphans.map(row => escape(row.containerId)).join('、') || '没有孤儿绑定。' : '正式容器目录离线。'}</p>
      <button type="button" data-clean ${snapshot.orphans.length ? '' : 'disabled'}>清理孤儿绑定</button>
    </section>`
  }
  let generation = 0
  const instanceForms = () => [...content.querySelectorAll('form[data-instance]')]
  const formValues = form => Object.fromEntries([...form.querySelectorAll('[name]')].map(field =>
    [field.name, field.type === 'checkbox' ? field.checked : field.value]))
  const applyFormValues = (form, values) => {
    for (const field of form.querySelectorAll('[name]')) {
      if (!Object.hasOwn(values, field.name)) continue
      if (field.type === 'checkbox') field.checked = values[field.name]
      else field.value = values[field.name]
    }
  }
  // 重绘只写入服务器值；草稿输入、网格候选与弯曲态在此回填，其余实例的草稿不因重绘丢失。
  const restoreDrafts = () => {
    for (const form of instanceForms()) {
      const draft = dirtyInstances.get(form.dataset.instance)
      if (!draft?.values) continue
      applyFormValues(form, draft.values)
      syncInstanceForm(form)
    }
  }
  const refresh = async () => {
    const current = ++generation
    try {
      const data = await request(api)
      if (current !== generation || active.aborted) return false
      if (dirtyInstances.size) {
        for (const form of instanceForms()) {
          const draft = dirtyInstances.get(form.dataset.instance)
          if (draft) draft.values = formValues(form)
        }
      }
      snapshot = data
      render()
      if (dirtyInstances.size) restoreDrafts()
      const dropped = []
      for (const [id, draft] of dirtyInstances) {
        if (!(snapshot.instances || []).some(row => row.id === id)) {
          dirtyInstances.delete(id)
          dropped.push(draft.values?.name || id)
        }
      }
      return { dropped }
    } catch (error) {
      if (current !== generation || active.aborted) return false
      throw error
    }
  }
  const send = (path, method, data) => request(path, { method, body: JSON.stringify(data) })
  const parseVector = text => {
    const parts = text.split(/[,，\s]+/).filter(Boolean).map(Number)
    if (parts.length !== 3 || parts.some(value => !Number.isFinite(value))) throw new Error('位置和旋转需要三个数字，以逗号分隔。')
    return parts
  }
  const uploadFile = (url, file, progress) => new Promise((resolve, reject) => {
    active.throwIfAborted()
    progress.hidden = false
    progress.removeAttribute('value')
    const xhr = new XMLHttpRequest()
    upload = xhr
    xhr.open('PUT', url)
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) {
        progress.value = 100 * event.loaded / event.total
      }
    }
    xhr.onerror = () => reject(new Error('上传连接失败，请重试。'))
    xhr.onabort = () => reject(new Error('上传已中止。'))
    xhr.onload = () => {
      try {
        const result = JSON.parse(xhr.responseText)
        if (xhr.status < 200 || xhr.status >= 300 || result.code !== 0) {
          throw new Error(result.message || '上传失败。')
        }
        resolve(result.data)
      } catch (error) {
        reject(error)
      }
    }
    xhr.send(file)
  })
  container.addEventListener('submit', async event => {
    const form = event.target
    event.preventDefault()
    if (busy) return
    busy = true
    try {
      const fields = new FormData(form)
      if (form.hasAttribute('data-create')) {
        await send(`${api}/models`, 'POST', { name: fields.get('name') })
        announce('地形模型已创建。')
        broadcast()
      } else if (form.hasAttribute('data-upload')) {
        const model = snapshot.models.find(row => String(row.id) === form.dataset.upload)
        const file = fields.get('file')
        const reservation = await send(`${api}/models/${model.id}/versions`, 'POST', {
          fileName: file.name,
          fileSize: file.size,
          version: fields.get('version'),
          expectRevision: model.revision,
        })
        const cancelButton = form.querySelector('[data-cancel-upload]')
        if (cancelButton) cancelButton.hidden = false
        announce('正在上传地形文件…')
        try {
          await uploadFile(reservation.uploadUrl, file, form.parentElement.querySelector('progress'))
        } finally {
          if (cancelButton) cancelButton.hidden = true
        }
        announce('地形版本已上传。')
        broadcast()
      } else if (form.hasAttribute('data-new-instance')) {
        await send(api + '/instances', 'POST', { name: fields.get('name') })
        announce('地形实例已创建。')
      } else if (form.hasAttribute('data-instance')) {
        // 草稿基于入稿时的修订保存：服务器上已有更新时由修订校验拒绝，不覆盖别人的修改。
        const old = snapshot.instances.find(row => row.id === form.dataset.instance)
        const expectRevision = dirtyInstances.get(old.id)?.baseRevision ?? old.revision
        const bend = { enabled: fields.has('bendEnabled') }
        for (const key of ['bendStart', 'radius', 'fadeStart', 'fadeEnd']) {
          bend[key] = Number(fields.get(key))
        }
        await send(`${api}/instances/${old.id}`, 'PUT', {
          expectRevision, name: fields.get('name'),
          modelId: fields.get('modelId') ? Number(fields.get('modelId')) : null,
          meshPattern: fields.get('meshPattern'),
          position: parseVector(fields.get('position')),
          rotation: parseVector(fields.get('rotation')),
          bend,
        })
        dirtyInstances.delete(old.id)
        announce('地形实例已保存。')
        broadcast()
      }
      await refresh()
    } catch (error) {
      if (!active.aborted) announce(`${error.message} 请刷新配置后重试。`, true)
    } finally {
      busy = false
      upload = null
    }
  }, { signal: active })
  const syncInstanceForm = form => {
    const list = form.querySelector('datalist')
    if (list) {
      const meshes = modelMeshes(form.querySelector('[name="modelId"]')?.value)
      list.innerHTML = meshes.map(name => `<option value="${escape(name)}"></option>`).join('')
    }
    const enabled = form.querySelector('[name="bendEnabled"]')?.checked
    form.querySelector('.terrain-bend')?.classList.toggle('is-inactive', !enabled)
    const note = form.querySelector('[data-bend-note]')
    if (note) note.hidden = enabled
  }
  const markInstanceDirty = event => {
    const form = event.target.closest('form[data-instance]')
    if (!form) return
    if (!dirtyInstances.has(form.dataset.instance)) {
      dirtyInstances.set(form.dataset.instance, {
        baseRevision: snapshot.instances.find(row => row.id === form.dataset.instance)?.revision,
      })
    }
    const note = form.querySelector('[data-draft-note]')
    if (note) note.hidden = false
    if (event.target.name === 'modelId' || event.target.name === 'bendEnabled') syncInstanceForm(form)
  }
  container.addEventListener('input', markInstanceDirty, { signal: active })
  container.addEventListener('change', markInstanceDirty, { signal: active })
  container.addEventListener('click', async event => {
    const button = event.target.closest('button[data-cancel-upload], button[data-delete], button[data-switch], button[data-refresh], button[data-copy], button[data-remove], button[data-clean], button[data-remove-version], button[data-discard-draft]')
    if (!button) return
    if (button.hasAttribute('data-cancel-upload')) {
      upload?.abort()
      return
    }
    if (busy) return
    if (button.hasAttribute('data-discard-draft')) {
      dirtyInstances.delete(button.dataset.discardDraft)
      render()
      restoreDrafts()
      announce('已放弃草稿，已载入服务器当前内容。')
      return
    }
    if (button.hasAttribute('data-refresh')) {
      busy = true
      try {
        const result = await refresh()
        if (result) announce(result.dropped.length
          ? `实例「${result.dropped.join('、')}」已在服务器上删除，其未保存修改已丢弃。` : '')
      } catch (error) {
        if (!active.aborted) announce(`刷新失败。${error.message}`, true)
      } finally {
        busy = false
      }
      return
    }
    const instance = snapshot.instances.find(row => row.id === (button.dataset.copy || button.dataset.remove))
    const model = snapshot.models.find(row => String(row.id) === (button.dataset.delete || button.dataset.model))
    const version = snapshot.versions.find(row => String(row.id) === button.dataset.removeVersion)
    if (button.dataset.delete && !confirm(`删除地形模型「${model.name}」及其版本？`)) return
    if (button.dataset.remove && !confirm(`删除实例「${instance.name}」？`)) return
    if (button.dataset.removeVersion && !confirm(`删除地形模型「${model.name}」的历史版本「${version.version}」？删除后不可恢复。`)) return
    if (button.dataset.switch && model) {
      const refs = (snapshot.instances || []).filter(row => row.modelId === model.id)
      if (refs.length && !confirm(`切换模型「${model.name}」的当前版本会影响以下地形实例及关联植被绑定：${refs.map(row => row.name).join('、')}。确认切换？`)) {
        return
      }
    }
    busy = true
    try {
      if (button.dataset.copy) {
        const name = prompt('副本名称', instance.name + ' 副本')
        if (!name) return
        await send(`${api}/instances/${instance.id}/copy`, 'POST', { name })
        announce('地形实例已复制。')
      } else if (button.dataset.remove) {
        await send(`${api}/instances/${instance.id}`, 'DELETE', { expectRevision: instance.revision })
        announce('地形实例已删除。')
      } else if (button.hasAttribute('data-clean')) {
        const { removed } = await send(api + '/orphans/cleanup', 'POST', {})
        announce(`已清理 ${removed.length} 个孤儿绑定。`)
      } else if (button.dataset.delete) {
        await send(`${api}/models/${model.id}`, 'DELETE', { expectRevision: model.revision })
        announce('地形模型已删除。')
      } else if (button.dataset.removeVersion) {
        await send(`${api}/models/${model.id}/versions/${version.id}`, 'DELETE', { expectRevision: model.revision })
        announce('地形版本已删除。')
      } else {
        await send(`${api}/models/${model.id}/current-version`, 'PUT', {
          versionId: Number(button.dataset.switch), expectRevision: model.revision,
        })
        announce('当前版本已切换。')
      }
      broadcast()
      await refresh()
    } catch (error) {
      if (!active.aborted) announce(`${error.message} 请刷新配置后重试。`, true)
    } finally {
      busy = false
    }
  }, { signal: active })
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', event => {
      if (dirtyInstances.size) { event.preventDefault(); event.returnValue = '' }
    }, { signal: active })
  }
  active.addEventListener('abort', () => { upload?.abort(); style.remove(); panel.remove() }, { once: true })
  announce('正在加载地形配置…')
  refresh().then(applied => { if (applied) announce('') }).catch(error => { if (!active.aborted) announce(`加载失败。${error.message} 请刷新配置重试。`, true) })
  const dispose = () => lifetime.abort()
  dispose.hasUnsavedChanges = () => dirtyInstances.size > 0
  return dispose
}
