import './config-panel.css'

const api = '/twin/api/terrain'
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
  let snapshot = { models: [], versions: [], containers: [], bindings: [] }
  let busy = false
  let upload = null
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
  const request = async (path, options = {}) => {
    const response = await fetch(path, {
      ...options,
      signal: active,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    })
    const body = await response.json()
    if (!response.ok || body.code !== 0) throw new Error(body.message || `请求失败 (${response.status})`)
    return body.data
  }
  const broadcast = () => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('tunnel-terrain')
    channel.postMessage({ type: 'changed' })
    channel.close()
  }
  const render = () => {
    const models = snapshot.models || []
    const versions = snapshot.versions || []
    const bindings = snapshot.bindings || []
    const modelCards = models.map(model => {
      const current = versions.find(version => version.id === model.currentVersionId)
      const rows = versions.filter(version => version.modelId === model.id).map(version => {
        const meshCount = Array.isArray(version.meshes) ? version.meshes.length : 0
        const switchButton = version.sha256 && version.id !== model.currentVersionId
          ? `<button type="button" class="terrain-secondary" data-switch="${escape(version.id)}"
               data-model="${escape(model.id)}">设为当前版本</button>`
          : ''
        return `<div class="terrain-version">
          <span>${escape(version.version)} · ${bytes(version.fileSize)} · ${meshCount} 个网格 · ${escape(version.sha256 || '待上传')}</span>
          ${switchButton}
        </div>`
      }).join('')
      return `<article class="terrain-card">
        <div class="terrain-section-heading">
          <div><h4>${escape(model.name)}</h4>
            <span class="terrain-muted">当前版本 ${escape(current?.version || '未发布')}</span>
          </div>
          <button type="button" class="terrain-danger" data-delete="${escape(model.id)}">删除模型</button>
        </div>
        <form class="terrain-inline" data-upload="${escape(model.id)}">
          <label>版本号<input name="version" required></label>
          <label>GLB 文件<input type="file" name="file" accept=".glb" required></label>
          <button>上传版本</button>
        </form>
        <progress aria-label="GLB 上传进度" hidden max="100" value="0"></progress>
        <div class="terrain-versions">${rows}</div>
      </article>`
    }).join('')
    const containerCards = (snapshot.containers || []).map(item => {
      const binding = bindings.find(row => row.containerId === item.id) || {}
      const bend = { ...defaultBend, ...binding.bend }
      const options = models.map(model => `<option value="${escape(model.id)}"
        ${model.id === binding.modelId ? 'selected' : ''}>${escape(model.name)}</option>`).join('')
      const bendFields = [
        ['bendStart', '起始距离'], ['radius', '曲率半径'],
        ['fadeStart', '淡出起始'], ['fadeEnd', '淡出结束'],
      ].map(([key, label]) => `<label>${label}（m）
        <input type="number" step="any" name="${key}" value="${escape(bend[key])}" required>
      </label>`).join('')
      return `<form class="terrain-card" data-container="${escape(item.id)}">
        <div class="terrain-section-heading">
          <h4>${escape(item.name || item.id)}</h4>
          <label class="terrain-check"><input type="checkbox" name="enabled" ${binding.enabled ? 'checked' : ''}>启用地形</label>
        </div>
        <div class="terrain-grid">
          <label>地形模型<select name="modelId"><option value="">未选择</option>${options}</select></label>
          <label>网格名前缀（可选）<input name="meshPattern" value="${escape(binding.meshPattern || '')}" placeholder="全部网格"></label>
          <label>位置 X, Y, Z<input name="position" value="${escape(vector(binding.position))}"></label>
          <label>旋转 X, Y, Z<input name="rotation" value="${escape(vector(binding.rotation))}"></label>
        </div>
        <h4>远距弯曲</h4>
        <label class="terrain-check"><input type="checkbox" name="bendEnabled" ${bend.enabled ? 'checked' : ''}>启用弯曲</label>
        <div class="terrain-grid terrain-bend">${bendFields}</div>
        <div class="terrain-actions"><button>保存容器配置</button></div>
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
      <div class="terrain-section-heading"><h3>容器绑定与远距弯曲</h3></div>
      ${containerCards || '<p class="terrain-muted">没有可用的正式容器。</p>'}
    </section>`
  }
  const refresh = async () => { snapshot = await request(api); render() }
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
        announce('正在上传地形文件…')
        await uploadFile(reservation.uploadUrl, file, form.parentElement.querySelector('progress'))
        announce('地形版本已上传。')
        broadcast()
      } else if (form.hasAttribute('data-container')) {
        const old = (snapshot.bindings || []).find(row => row.containerId === form.dataset.container)
        const bend = { enabled: fields.has('bendEnabled') }
        for (const key of ['bendStart', 'radius', 'fadeStart', 'fadeEnd']) {
          bend[key] = Number(fields.get(key))
        }
        await send(`${api}/containers/${encodeURIComponent(form.dataset.container)}`, 'PUT', {
          expectRevision: old?.revision || 0,
          enabled: fields.has('enabled'),
          modelId: fields.get('modelId') ? Number(fields.get('modelId')) : null,
          meshPattern: fields.get('meshPattern'),
          position: parseVector(fields.get('position')),
          rotation: parseVector(fields.get('rotation')),
          bend,
        })
        announce('容器地形配置已保存。')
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
  container.addEventListener('click', async event => {
    const button = event.target.closest('button[data-delete], button[data-switch], button[data-refresh]')
    if (!button || busy) return
    if (button.hasAttribute('data-refresh')) {
      busy = true
      try {
        await refresh()
      } catch (error) {
        if (!active.aborted) announce(`刷新失败。${error.message}`, true)
      } finally {
        busy = false
      }
      return
    }
    const model = snapshot.models.find(row => String(row.id) === (button.dataset.delete || button.dataset.model))
    if (!model || (button.dataset.delete && !confirm(`删除地形模型「${model.name}」及其版本？`))) return
    busy = true
    try {
      if (button.dataset.delete) {
        await send(`${api}/models/${model.id}`, 'DELETE', { expectRevision: model.revision })
      } else {
        await send(`${api}/models/${model.id}/current-version`, 'PUT', {
          versionId: Number(button.dataset.switch), expectRevision: model.revision,
        })
      }
      announce(button.dataset.delete ? '地形模型已删除。' : '当前版本已切换。')
      broadcast()
      await refresh()
    } catch (error) {
      if (!active.aborted) announce(`${error.message} 请刷新配置后重试。`, true)
    } finally {
      busy = false
    }
  }, { signal: active })
  active.addEventListener('abort', () => { upload?.abort(); style.remove(); panel.remove() }, { once: true })
  announce('正在加载地形配置…')
  refresh().then(() => announce('')).catch(error => { if (!active.aborted) announce(`加载失败。${error.message} 请刷新配置重试。`, true) })
  return () => lifetime.abort()
}
