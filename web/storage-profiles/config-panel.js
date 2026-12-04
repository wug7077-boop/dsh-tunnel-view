import './config-panel.css'

const apiBase = '/twin/api/storage-profiles'

const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch])

function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(2)} MB`
  return `${(n / 1073741824).toFixed(2)} GB`
}

function broadcastChange(reloaded) {
  if (typeof BroadcastChannel === 'undefined') return
  const channels = reloaded
    ? ['tunnel-storage-profile', 'tunnel-workspace-navigation', 'tunnel-scene-contributors']
    : ['tunnel-storage-profile']
  for (const name of channels) {
    try {
      const ch = new BroadcastChannel(name)
      ch.postMessage({ at: Date.now() })
      ch.close()
    } catch { /* ignore */ }
  }
}

export function mountPluginConfigPanel(container, { signal } = {}) {
  if (signal?.aborted) return
  const lifetime = new AbortController()
  const activeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal

  let overview = { activeProfileId: null, badge: null, profiles: [], operation: null }
  let busy = false
  let editingId = null
  let editingRevision = null
  const healthByProfile = new Map()
  let diffReport = null
  let syncReport = null
  let syncSourceId = ''
  let syncTargetId = ''
  let syncScope = 'all'
  let verifySha256 = false
  let deleteExtraObjects = false

  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL('./config-panel.css', import.meta.url).href

  const root = document.createElement('div')
  root.className = 'sp-panel'
  root.innerHTML = `
    <header class="sp-head">
      <div>
        <h2>数据源管理与双向同步</h2>
        <p class="sp-muted">统一管理本地与远程 PostgreSQL + MinIO 数据源；凭据保存在仓库外 storage-config.*.json，不经前端。</p>
      </div>
      <div class="sp-actions" style="margin:0;padding:0">
        <button type="button" class="sp-secondary" data-refresh>刷新状态</button>
      </div>
    </header>
    <div class="sp-status" role="status" aria-live="polite" data-status></div>
    <div data-body></div>
  `
  container.replaceChildren(style, root)

  const statusNode = root.querySelector('[data-status]')
  const bodyNode = root.querySelector('[data-body]')
  const refreshBtn = root.querySelector('[data-refresh]')

  function announce(message, tone = '') {
    statusNode.textContent = message
    statusNode.dataset.tone = tone
  }

  async function request(path = '', method = 'GET', body) {
    const response = await fetch(apiBase + path, {
      method,
      signal: activeSignal,
      cache: 'no-store',
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const envelope = await response.json()
    if (!response.ok) throw new Error(`${response.status} · ${envelope.message || '请求失败'}`)
    return envelope
  }

  function pgProfiles() {
    return (overview.profiles || []).filter(p => p.mode === 'postgres-minio')
  }

  function ensureSyncSelection() {
    const candidates = pgProfiles()
    if (candidates.length < 2) {
      syncSourceId = candidates[0]?.id ?? ''
      syncTargetId = ''
      return
    }
    const ids = new Set(candidates.map(p => p.id))
    if (!ids.has(syncSourceId) || !ids.has(syncTargetId) || syncSourceId === syncTargetId) {
      const remote = candidates.find(p => p.role === 'remote')
      const local = candidates.find(p => p.role === 'local')
      if (remote && local) {
        syncSourceId = remote.id
        syncTargetId = local.id
      } else {
        syncSourceId = candidates[0].id
        syncTargetId = candidates[1].id
      }
    }
  }

  function renderHealthBox(report) {
    if (!report) return ''
    const pgRows = report.postgres.tables.reduce((sum, t) => sum + t.rows, 0)
    const tableList = report.postgres.tables.length
      ? `<details style="margin-top:6px"><summary>查看 ${report.postgres.tables.length} 张表（共 ${pgRows} 行）</summary>
          <div class="sp-table-wrap"><table class="sp-table">
            <thead><tr><th>表名</th><th>行数</th><th>最大修订</th><th>摘要</th></tr></thead>
            <tbody>${report.postgres.tables.map(t => `<tr>
              <td><code>${esc(t.name)}</code></td>
              <td>${t.rows}</td>
              <td>${t.maxRevision ?? '—'}</td>
              <td><code>${esc(t.digest ?? '—')}</code></td>
            </tr>`).join('')}</tbody>
          </table></div>
        </details>`
      : ''
    return `<div class="sp-result-box">
      <div class="sp-tags" style="margin-bottom:6px">
        <span class="sp-pill" data-tone="${report.ok ? 'ok' : 'danger'}">${report.ok ? '校验通过' : '存在异常'}</span>
        <span class="sp-muted">校验时间：${esc(report.checkedAt)}</span>
      </div>
      <dl class="sp-kv">
        <dt>PostgreSQL</dt>
        <dd>${report.postgres.ok
          ? `连通 (${report.postgres.latencyMs} ms) · tunnel_view ${report.postgres.schemaExists ? `已就绪（${report.postgres.tables.length} 表 / ${pgRows} 行）` : '尚未建表'}`
          : `<span style="color:#b91c1c">${esc(report.postgres.error)}</span>`}</dd>
        <dt>对象库</dt>
        <dd>${report.objectStore.ok
          ? `连通 (${report.objectStore.latencyMs} ms) · ${report.objectStore.objectCount} 个对象（${formatBytes(report.objectStore.totalBytes)}）`
          : `<span style="color:#b91c1c">${esc(report.objectStore.error)}</span>`}</dd>
      </dl>
      ${tableList}
    </div>`
  }

  function renderDiffBox() {
    if (!diffReport) return ''
    const { database: db, objectStore: obj } = diffReport
    const statusText = { matched: '一致', 'source-only': '仅源端有', 'target-only': '仅目标有', differs: '内容有差异' }
    const statusTone = { matched: 'ok', 'source-only': 'warn', 'target-only': 'warn', differs: 'danger' }
    const objLines = [
      ...obj.sourceOnly.map(item => `<tr><td><span class="sp-pill" data-tone="warn">新增上传</span></td><td><code>${esc(item.key)}</code></td><td>${formatBytes(item.sourceSize)}</td><td>—</td></tr>`),
      ...obj.differing.map(item => `<tr><td><span class="sp-pill" data-tone="danger">内容变更</span></td><td><code>${esc(item.key)}</code></td><td>${formatBytes(item.sourceSize)}</td><td>${formatBytes(item.targetSize)}</td></tr>`),
      ...obj.targetOnly.map(item => `<tr><td><span class="sp-pill">目标多余</span></td><td><code>${esc(item.key)}</code></td><td>—</td><td>${formatBytes(item.targetSize)}</td></tr>`),
    ]
    return `<div class="sp-result-box">
      <div class="sp-tags" style="margin-bottom:8px">
        <span class="sp-pill" data-tone="${diffReport.inSync ? 'ok' : 'warn'}">${diffReport.inSync ? '双库完全一致' : '发现差异'}</span>
        <strong>${esc(diffReport.direction)}</strong>
        <span class="sp-muted">${esc(diffReport.comparedAt)}</span>
      </div>
      <p>数据库：一致 ${db.matchedTables.length} 表 · 差异 ${db.differingTables.length} 表 · 仅源端 ${db.sourceOnlyTables.length} 表 · 仅目标 ${db.targetOnlyTables.length} 表</p>
      <p>对象库${obj.verifySha256 ? '（SHA-256 严格核对）' : ''}：源 ${obj.sourceCount} 对象（${formatBytes(obj.sourceBytes)}） / 目标 ${obj.targetCount} 对象（${formatBytes(obj.targetBytes)}） · 一致 ${obj.matchedCount} · 待新增 ${obj.sourceOnly.length} · 待更新 ${obj.differing.length} · 目标多余 ${obj.targetOnly.length}</p>
      ${db.tables.length ? `<div class="sp-table-wrap"><table class="sp-table">
        <thead><tr><th>表名</th><th>状态</th><th>源行数 / 修订</th><th>目标行数 / 修订</th></tr></thead>
        <tbody>${db.tables.map(row => `<tr>
          <td><code>${esc(row.name)}</code></td>
          <td><span class="sp-pill" data-tone="${statusTone[row.status]}">${statusText[row.status]}</span></td>
          <td>${row.sourceRows === null ? '—' : `${row.sourceRows} 行 (rev ${row.sourceMaxRevision ?? '—'})`}</td>
          <td>${row.targetRows === null ? '—' : `${row.targetRows} 行 (rev ${row.targetMaxRevision ?? '—'})`}</td>
        </tr>`).join('')}</tbody>
      </table></div>` : ''}
      ${objLines.length ? `<details style="margin-top:8px"><summary>展开差异对象清单（${objLines.length} 项）</summary>
        <div class="sp-table-wrap"><table class="sp-table">
          <thead><tr><th>变更</th><th>对象键</th><th>源大小</th><th>目标大小</th></tr></thead>
          <tbody>${objLines.join('')}</tbody>
        </table></div>
      </details>` : ''}
    </div>`
  }

  function renderSyncReportBox() {
    if (!syncReport) return ''
    return `<div class="sp-result-box">
      <div class="sp-tags" style="margin-bottom:6px">
        <span class="sp-pill" data-tone="ok">同步已完成</span>
        <strong>${esc(syncReport.direction)}</strong>
        <span class="sp-muted">${esc(syncReport.finishedAt)}</span>
      </div>
      <dl class="sp-kv">
        ${syncReport.database ? `<dt>数据库</dt><dd>新建表 ${syncReport.database.tablesCreated.length} 张 · 同步 ${syncReport.database.tablesSynced.length} 表 / ${syncReport.database.rowsSynced} 行</dd>` : ''}
        ${syncReport.objectStore ? `<dt>对象库</dt><dd>复制 ${syncReport.objectStore.copied} 项（${formatBytes(syncReport.objectStore.bytesCopied)}） · 跳过一致 ${syncReport.objectStore.skipped} 项 · 删除多余 ${syncReport.objectStore.deleted} 项${syncReport.objectStore.verifiedSha256 ? ' · SHA-256 已核对' : ''}</dd>` : ''}
        <dt>业务热重载</dt>
        <dd>${syncReport.reloadedPlugins.length ? `目标为当前激活库，已自动重载：${esc(syncReport.reloadedPlugins.join('、'))}` : '目标非当前激活库，无需重载当前实例'}</dd>
      </dl>
    </div>`
  }

  function render() {
    ensureSyncSelection()
    const profiles = overview.profiles || []
    const activeBadge = overview.badge
    const editing = editingId ? profiles.find(p => p.id === editingId) : null
    const pgList = pgProfiles()
    const remoteCandidate = pgList.find(p => p.role === 'remote')
    const localCandidate = pgList.find(p => p.role === 'local')
    const selectedTarget = pgList.find(p => p.id === syncTargetId)
    const isPushingRemote = selectedTarget?.role === 'remote'

    const activeHtml = activeBadge
      ? `<div class="sp-active-banner" data-role="${esc(activeBadge.role)}">
          <div>
            <div class="sp-tags">
              <span class="sp-pill" data-tone="${esc(activeBadge.role)}">${activeBadge.role === 'remote' ? '远程库' : '本地库'}</span>
              <strong>${esc(activeBadge.name)}</strong>
              <code>${esc(activeBadge.profileId)}</code>
            </div>
            <p class="sp-muted" style="margin-top:4px">${esc([activeBadge.databaseSummary, activeBadge.objectStoreSummary].filter(Boolean).join(' · ') || '本地回退模式')}</p>
          </div>
          <button type="button" class="sp-secondary" data-reset-active ${busy ? 'disabled' : ''}>恢复 Profile 默认</button>
        </div>`
      : `<div class="sp-active-banner" data-role="neutral">
          <div>
            <strong>当前跟随 Profile / 环境变量默认存储配置</strong>
            <p class="sp-muted">选择下方任一数据源点击「切换为此库」，即可统一接管本实例所有业务插件并在顶栏显示环境徽章。</p>
          </div>
        </div>`

    const cardsHtml = profiles.map(profile => {
      const isActive = overview.activeProfileId === profile.id
      const health = healthByProfile.get(profile.id)
      return `<article class="sp-card" data-active="${isActive}" data-profile="${esc(profile.id)}">
        <div class="sp-card-top">
          <div>
            <h4>${esc(profile.name)}</h4>
            <code>${esc(profile.id)}</code>
          </div>
          <div class="sp-tags">
            ${isActive ? '<span class="sp-pill" data-tone="active">当前激活</span>' : ''}
            <span class="sp-pill" data-tone="${esc(profile.role)}">${profile.role === 'remote' ? '远程库' : '本地库'}</span>
            <span class="sp-pill">${profile.mode === 'postgres-minio' ? 'PG + 对象库' : 'SQLite/文件'}</span>
          </div>
        </div>
        ${profile.description ? `<p class="sp-muted">${esc(profile.description)}</p>` : ''}
        <dl class="sp-kv">
          <dt>数据库</dt><dd>${profile.databaseSummary ? `<code>${esc(profile.databaseSummary)}</code>` : '—'}</dd>
          <dt>对象库</dt><dd>${profile.objectStoreSummary ? `<code>${esc(profile.objectStoreSummary)}</code>` : '—'}</dd>
          ${profile.storageConfigFile ? `<dt>配置文件</dt><dd><code>${esc(profile.storageConfigFile)}</code></dd>` : ''}
          <dt>配置状态</dt><dd>${profile.configValid ? '<span style="color:#166534">可读且格式有效</span>' : `<span style="color:#b91c1c">${esc(profile.configError)}</span>`}</dd>
        </dl>
        ${renderHealthBox(health)}
        <div class="sp-actions">
          <button type="button" class="sp-secondary" data-verify="${esc(profile.id)}" ${busy ? 'disabled' : ''}>校验连通</button>
          <button type="button" class="${profile.role === 'remote' ? 'sp-warn' : ''}" data-switch="${esc(profile.id)}" ${busy || isActive ? 'disabled' : ''}>${isActive ? '已激活' : '切换为此库'}</button>
          <button type="button" class="sp-secondary" data-edit="${esc(profile.id)}" ${busy ? 'disabled' : ''}>编辑</button>
          <button type="button" class="sp-danger" data-delete="${esc(profile.id)}" ${busy || isActive ? 'disabled' : ''}>删除</button>
        </div>
      </article>`
    }).join('')

    const sourceOptions = pgList.map(p => `<option value="${esc(p.id)}" ${p.id === syncSourceId ? 'selected' : ''}>${esc(p.name)} (${esc(p.id)} · ${p.role === 'remote' ? '远程' : '本地'})</option>`).join('')
    const targetOptions = pgList.map(p => `<option value="${esc(p.id)}" ${p.id === syncTargetId ? 'selected' : ''}>${esc(p.name)} (${esc(p.id)} · ${p.role === 'remote' ? '远程' : '本地'})</option>`).join('')

    bodyNode.innerHTML = `
      <section class="sp-section">
        <div class="sp-section-head"><h3>当前激活数据源</h3></div>
        ${activeHtml}
      </section>

      <section class="sp-section">
        <div class="sp-section-head">
          <h3>已登记数据源（${profiles.length}）</h3>
        </div>
        <div class="sp-cards">${cardsHtml || '<p class="sp-muted">尚未登记数据源，请在下方表单新增。</p>'}</div>
      </section>

      <section class="sp-section">
        <div class="sp-section-head">
          <h3>${editing ? `编辑数据源：${esc(editing.name)}` : '新增数据源'}</h3>
          ${editing ? '<button type="button" class="sp-secondary" data-cancel-edit>取消编辑</button>' : ''}
        </div>
        <form data-profile-form>
          <div class="sp-form-grid">
            <label>数据源 ID（如 local-pg、ecs-remote）
              <input name="id" required maxlength="64" pattern="^[a-z0-9][a-z0-9_-]{0,63}$" value="${esc(editing?.id ?? '')}" ${editing ? 'readonly' : ''} placeholder="ecs-remote">
            </label>
            <label>显示名称
              <input name="name" required maxlength="100" value="${esc(editing?.name ?? '')}" placeholder="阿里云 ECS 远程库">
            </label>
            <label>角色
              <select name="role">
                <option value="local" ${(editing?.role ?? 'local') === 'local' ? 'selected' : ''}>本地库（local）</option>
                <option value="remote" ${editing?.role === 'remote' ? 'selected' : ''}>远程库（remote）</option>
              </select>
            </label>
            <label>存储模式
              <select name="mode" data-mode-select>
                <option value="postgres-minio" ${(editing?.mode ?? 'postgres-minio') === 'postgres-minio' ? 'selected' : ''}>PostgreSQL + 对象库</option>
                <option value="local-fallback" ${editing?.mode === 'local-fallback' ? 'selected' : ''}>本地 SQLite / JSON 回退</option>
              </select>
            </label>
            <label style="grid-column:1/-1" data-config-file-wrap ${(editing?.mode ?? 'postgres-minio') === 'local-fallback' ? 'hidden' : ''}>仓库外存储配置绝对路径（storage-config.*.json）
              <input name="storageConfigFile" value="${esc(editing?.storageConfigFile ?? '')}" placeholder="/home/user/dsh-tunnel-view-data/storage-config.ecs.json">
            </label>
            <label style="grid-column:1/-1">备注（可选）
              <input name="description" maxlength="300" value="${esc(editing?.description ?? '')}" placeholder="例如：阿里云 ECS 主库，日常拉取与上传同步">
            </label>
          </div>
          <div class="sp-actions" style="margin-top:12px">
            <button type="submit" ${busy ? 'disabled' : ''}>${editing ? '保存修改' : '新增数据源'}</button>
          </div>
        </form>
      </section>

      <section class="sp-section">
        <div class="sp-section-head">
          <h3>双库对账与双向同步（拉取 / 上传）</h3>
          <span class="sp-muted">支持远程 → 本地拉取同步，也支持本地 → 远程上传同步；均按事务全量对齐 tunnel_view 表并增量复制对象。</span>
        </div>
        ${pgList.length < 2
          ? '<p class="sp-muted">至少登记两个「PostgreSQL + 对象库」模式的数据源（例如一个本地库、一个 ECS 远程库）后即可执行对账与双向同步。</p>'
          : `<div class="sp-presets">
              ${remoteCandidate && localCandidate ? `
                <button type="button" class="sp-secondary" data-preset="pull" ${busy ? 'disabled' : ''}>远程 → 本地（拉取同步）</button>
                <button type="button" class="sp-secondary" data-preset="push" ${busy ? 'disabled' : ''}>本地 → 远程（上传同步）</button>
              ` : ''}
              <button type="button" class="sp-secondary" data-swap ${busy ? 'disabled' : ''}>互换源与目标</button>
            </div>
            <div class="sp-form-grid">
              <label>源数据源（读取方）
                <select data-sync-source>${sourceOptions}</select>
              </label>
              <label>目标数据源（写入覆盖方）
                <select data-sync-target>${targetOptions}</select>
              </label>
              <label>同步范围
                <select data-sync-scope>
                  <option value="all" ${syncScope === 'all' ? 'selected' : ''}>全部（PostgreSQL + 对象库）</option>
                  <option value="database" ${syncScope === 'database' ? 'selected' : ''}>仅数据库（tunnel_view 表）</option>
                  <option value="objects" ${syncScope === 'objects' ? 'selected' : ''}>仅对象库（GLB 等对象）</option>
                </select>
              </label>
            </div>
            <div class="sp-sync-opts">
              <label class="sp-check"><input type="checkbox" data-opt-sha ${verifySha256 ? 'checked' : ''}>逐对象校验 SHA-256</label>
              <label class="sp-check"><input type="checkbox" data-opt-delete ${deleteExtraObjects ? 'checked' : ''}>清理目标端多余对象（删除源端不存在的键）</label>
            </div>
            <div class="sp-actions">
              <button type="button" class="sp-secondary" data-compare ${busy ? 'disabled' : ''}>对账预览（Diff）</button>
              <button type="button" class="${isPushingRemote ? 'sp-warn' : ''}" data-sync ${busy ? 'disabled' : ''}>${isPushingRemote ? '执行上传同步（写入远程库）' : '执行同步（覆盖目标库）'}</button>
            </div>
            ${renderDiffBox()}
            ${renderSyncReportBox()}`}
      </section>
    `
  }

  async function refresh() {
    try {
      const { data } = await request('')
      if (activeSignal.aborted) return
      overview = data
      render()
    } catch (error) {
      if (!activeSignal.aborted) announce(error.message, 'error')
    }
  }

  async function run(task) {
    if (busy || activeSignal.aborted) return
    busy = true
    refreshBtn.disabled = true
    render()
    try {
      await task()
    } catch (error) {
      if (!activeSignal.aborted) announce(error.message, 'error')
    } finally {
      busy = false
      refreshBtn.disabled = false
      if (!activeSignal.aborted) render()
    }
  }

  refreshBtn.addEventListener('click', () => void run(async () => {
    await refresh()
    announce('数据源状态已刷新。')
  }))

  bodyNode.addEventListener('change', event => {
    const target = event.target
    if (target.matches('[data-mode-select]')) {
      const wrap = bodyNode.querySelector('[data-config-file-wrap]')
      if (wrap) wrap.hidden = target.value === 'local-fallback'
      return
    }
    if (target.matches('[data-sync-source]')) { syncSourceId = target.value; render() }
    else if (target.matches('[data-sync-target]')) { syncTargetId = target.value; render() }
    else if (target.matches('[data-sync-scope]')) { syncScope = target.value }
    else if (target.matches('[data-opt-sha]')) { verifySha256 = target.checked }
    else if (target.matches('[data-opt-delete]')) { deleteExtraObjects = target.checked }
  })

  bodyNode.addEventListener('submit', event => {
    if (!event.target.matches('[data-profile-form]')) return
    event.preventDefault()
    const form = new FormData(event.target)
    const mode = String(form.get('mode') || 'postgres-minio')
    const payload = {
      id: String(form.get('id') || '').trim(),
      name: String(form.get('name') || '').trim(),
      role: String(form.get('role') || 'local'),
      mode,
      storageConfigFile: mode === 'local-fallback' ? null : String(form.get('storageConfigFile') || '').trim(),
      description: String(form.get('description') || '').trim(),
    }
    void run(async () => {
      if (editingId) {
        await request(`/profiles/${encodeURIComponent(editingId)}`, 'PUT', { ...payload, expectRevision: editingRevision })
        announce(`已更新数据源「${payload.name}」。`)
      } else {
        await request('/profiles', 'POST', payload)
        announce(`已新增数据源「${payload.name}」。`)
      }
      editingId = null
      editingRevision = null
      await refresh()
      broadcastChange(false)
    })
  })

  bodyNode.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button || busy) return

    if (button.hasAttribute('data-cancel-edit')) {
      editingId = null
      editingRevision = null
      render()
      return
    }

    if (button.hasAttribute('data-reset-active')) {
      if (!confirm('确认解除切库覆盖并恢复 Profile / 环境变量默认存储配置吗？业务插件将自动热重载。')) return
      void run(async () => {
        const res = await request('/reset-active', 'POST', {})
        await refresh()
        broadcastChange(true)
        announce(`${res.message}（已重载 ${res.data.reloadedPlugins.length} 个业务插件）`)
      })
      return
    }

    const editId = button.dataset.edit
    if (editId) {
      const target = overview.profiles.find(p => p.id === editId)
      if (!target) return
      editingId = target.id
      editingRevision = target.revision
      render()
      return
    }

    const deleteId = button.dataset.delete
    if (deleteId) {
      const target = overview.profiles.find(p => p.id === deleteId)
      if (!target) return
      if (!confirm(`确认从清单中删除数据源「${target.name} (${target.id})」吗？（仅移除清单条目，不会删除外部配置文件或数据库数据）`)) return
      void run(async () => {
        await request(`/profiles/${encodeURIComponent(target.id)}`, 'DELETE', { expectRevision: target.revision })
        if (editingId === target.id) { editingId = null; editingRevision = null }
        healthByProfile.delete(target.id)
        await refresh()
        announce(`已删除数据源「${target.name}」。`)
      })
      return
    }

    const verifyId = button.dataset.verify
    if (verifyId) {
      void run(async () => {
        const res = await request(`/profiles/${encodeURIComponent(verifyId)}/verify`, 'POST', {})
        healthByProfile.set(verifyId, res.data)
        announce(res.message, res.data.ok ? '' : 'warn')
      })
      return
    }

    const switchId = button.dataset.switch
    if (switchId) {
      const target = overview.profiles.find(p => p.id === switchId)
      if (!target) return
      let confirmRemote = false
      if (target.role === 'remote') {
        const ok = confirm(`确认切换到远程数据源「${target.name} (${target.id})」吗？\n切换通过连通预检后将热重载全部业务插件，后续操作将直接读写远程库。`)
        if (!ok) return
        confirmRemote = true
      }
      void run(async () => {
        const res = await request('/switch', 'POST', { profileId: target.id, confirmRemote })
        healthByProfile.set(target.id, res.data.health)
        await refresh()
        broadcastChange(true)
        announce(`已切换至「${res.data.badge.name}」，已热重载 ${res.data.reloadedPlugins.length} 个业务插件。`, target.role === 'remote' ? 'warn' : '')
      })
      return
    }

    const preset = button.dataset.preset
    if (preset === 'pull' || preset === 'push') {
      const list = pgProfiles()
      const remote = list.find(p => p.role === 'remote')
      const local = list.find(p => p.role === 'local')
      if (remote && local) {
        syncSourceId = preset === 'pull' ? remote.id : local.id
        syncTargetId = preset === 'pull' ? local.id : remote.id
        diffReport = null
        render()
      }
      return
    }

    if (button.hasAttribute('data-swap')) {
      ;[syncSourceId, syncTargetId] = [syncTargetId, syncSourceId]
      diffReport = null
      render()
      return
    }

    if (button.hasAttribute('data-compare')) {
      if (!syncSourceId || !syncTargetId || syncSourceId === syncTargetId) {
        announce('请选择两个不同的数据源进行对账。', 'warn')
        return
      }
      void run(async () => {
        const res = await request('/compare', 'POST', { sourceId: syncSourceId, targetId: syncTargetId, verifySha256 })
        diffReport = res.data
        announce(res.message, res.data.inSync ? '' : 'warn')
      })
      return
    }

    if (button.hasAttribute('data-sync')) {
      if (!syncSourceId || !syncTargetId || syncSourceId === syncTargetId) {
        announce('请选择两个不同的数据源执行同步。', 'warn')
        return
      }
      const source = overview.profiles.find(p => p.id === syncSourceId)
      const target = overview.profiles.find(p => p.id === syncTargetId)
      if (!source || !target) return
      let confirmTargetId
      if (target.role === 'remote') {
        const typed = prompt(
          `即将执行【上传同步】将「${source.name} (${source.id})」覆盖写入远程库「${target.name} (${target.id})」。\n` +
          `请输入目标数据源 ID「${target.id}」以确认：`,
        )
        if (typed !== target.id) {
          if (typed !== null) announce(`输入与目标 ID「${target.id}」不匹配，已取消同步。`, 'warn')
          return
        }
        confirmTargetId = typed
      } else {
        const ok = confirm(
          `确认将「${source.name} (${source.id})」同步覆盖到「${target.name} (${target.id})」吗？\n` +
          `范围：${syncScope}${deleteExtraObjects ? '（并清理目标端多余对象）' : ''}`,
        )
        if (!ok) return
      }
      void run(async () => {
        const res = await request('/sync', 'POST', {
          sourceId: syncSourceId,
          targetId: syncTargetId,
          scope: syncScope,
          deleteExtraObjects,
          verifySha256,
          confirmTargetId,
        })
        syncReport = res.data
        diffReport = null
        await refresh()
        broadcastChange(res.data.reloadedPlugins.length > 0)
        announce(`同步完成（${res.data.direction}）。`, target.role === 'remote' ? 'warn' : '')
      })
    }
  })

  void refresh()

  return () => {
    lifetime.abort()
  }
}
