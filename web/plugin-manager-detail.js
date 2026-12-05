const page = '/twin/plugins'
const byId = id => document.getElementById(id)
const newElement = (tag, text = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

export function pluginUrl(id, tab = 'topology', large = false) {
  if (!id) return page
  const params = new URLSearchParams({ plugin: id, tab })
  const current = new URLSearchParams(location.search)
  if (id === 'vegetation' && tab === 'config' && current.get('plugin') === id) {
    for (const [key, value] of (current.get('tab') === 'config' ? current : new URLSearchParams(history.state?.vegetationConfig))) {
      if (!['plugin', 'tab', 'diagram'].includes(key)) params.append(key, value)
    }
  }
  if (large) params.set('diagram', 'large')
  return `${page}?${params}`
}

function setBadge(badge, status, labels) {
  badge.dataset.state = status ?? ''
  badge.textContent = labels[status] ?? status ?? '未声明'
}

function profileType(value) {
  if (value === undefined || value === '[已脱敏]') return '未声明'
  if (value === null) return '空值'
  if (Array.isArray(value)) return '数组'
  return { boolean: '布尔', number: '数值', string: '字符串', object: '对象' }[typeof value]
}

function renderProfile({ profileConfigSpecs, runtimeConfig }) {
  const { fields = [], description } = profileConfigSpecs
  const { profileSource, profileValues } = runtimeConfig
  byId('plugin-profile-description').textContent = description
  byId('plugin-profile-source').textContent = ({
    fiber: '来源为当前 Fiber。默认值由插件定义，详情接口未声明时显示「未声明」。',
    suspended: '来源为停用前保留的 Profile 配置，当前未生效。',
  })[profileSource] ?? '当前无 Profile 配置来源。'

  const values = new Map(profileValues === null ? [] :
    profileType(profileValues) === '对象' ? Object.entries(profileValues) : [['Profile', profileValues]])
  const specs = new Map(fields.map(field => [field.key, field]))
  const rows = [...new Set([...specs.keys(), ...values.keys()])].map(key => {
    const field = specs.get(key)
    const value = values.has(key) ? values.get(key) : key.split('.').reduce(
      (parent, part) => parent && typeof parent === 'object' && Object.hasOwn(parent, part) ? parent[part] : undefined, profileValues)
    const explanation = [field?.required ? '必填' : '', field?.description].filter(Boolean).join(' · ')
    const row = newElement('tr')
    for (const child of [newElement('code', key), profileType(value), '未声明',
      value === undefined ? '未提供' : newElement('code', typeof value === 'string' ? value : JSON.stringify(value)), explanation || '—']) {
      const cell = newElement('td')
      cell.append(child)
      row.append(cell)
    }
    return row
  })
  byId('plugin-profile-rows').replaceChildren(...rows)
  byId('plugin-profile-scroll').hidden = rows.length === 0
  byId('plugin-profile-empty').hidden = rows.length !== 0
}

function graphNode(element) {
  const title = element.querySelector(':scope > title')?.textContent.trim()
  const [label, ...description] = title?.split(' · ') ?? []
  const source = element.getAttribute('data-source')
  return {
    element,
    label: element.getAttribute('aria-label') || label || element.textContent.trim() || element.dataset.nodeId,
    description: description.join(' · '),
    status: element.dataset.status,
    source,
  }
}

function dispose(cleanup) {
  try {
    if (typeof cleanup === 'function') cleanup()
    else cleanup?.dispose?.()
  } catch (error) { console.warn('卸载业务配置面板失败', error) }
}

export function createPluginDetail({ request, api, labels, impactText, change, busy, navigate }) {
  const root = byId('plugin-detail-view')
  const heading = byId('plugin-detail-heading')
  const back = byId('plugin-detail-back')
  const badge = byId('plugin-detail-state')
  const ephemeral = byId('plugin-detail-ephemeral')
  const toggle = byId('plugin-detail-toggle')
  const entry = byId('plugin-detail-entry')
  const summary = byId('plugin-detail-summary')
  const tabList = byId('plugin-detail-tabs')
  const tabs = [...tabList.querySelectorAll('[role="tab"]')]
  const panels = new Map(tabs.map(tab => [tab.dataset.tab, byId(tab.getAttribute('aria-controls'))]))
  const feedback = byId('plugin-detail-feedback')
  const retry = byId('plugin-detail-retry')
  const graph = byId('plugin-graph-template').content.firstElementChild.cloneNode(true)
  const graphTitle = graph.querySelector('.plugin-graph-title')
  const canvas = graph.querySelector('.plugin-graph-canvas')
  const largeLink = graph.querySelector('.plugin-graph-large')
  const nodeDetails = graph.querySelector('.plugin-node-inspector')
  const nodeSource = nodeDetails.querySelector('.plugin-node-source')
  const graphLabels = { ...labels, online: '在线', offline: '未就绪' }
  const profileDisclosure = byId('plugin-profile-disclosure')
  const configCard = byId('plugin-config-card')
  const configHeading = byId('plugin-config-heading')
  const configNote = byId('plugin-config-note')
  const configFeedback = byId('plugin-config-feedback')
  const configHost = byId('plugin-config-panel')
  const enable = byId('plugin-config-enable')
  const level = byId('plugin-event-level')
  const events = byId('plugin-events')
  const eventNote = byId('plugin-events-note')
  const eventFeedback = byId('plugin-events-feedback')
  const reload = byId('plugin-diagnostic-refresh')
  const clear = byId('plugin-diagnostic-clear')

  let route
  let session
  let configPanel
  let graphMarkup
  let nodes = new Map()
  let edges = []
  // 停用后暂留草稿的横幅正在显示：轮询重复渲染时不重建，插件恢复运行后撤下。
  let draftRetained = false

  function readLocation() {
    const params = new URLSearchParams(location.search)
    const id = params.get('plugin')
    const requestedTab = params.get('tab')
    const tab = panels.has(requestedTab) ? requestedTab : 'topology'
    const large = params.get('diagram') === 'large' && (tab === 'topology' || tab === 'architecture')
    return id ? { id, tab, large, search: location.search } : null
  }

  function updateActions() {
    const plugin = session?.detail
    if (!plugin) return
    enable.disabled = busy() || plugin.action !== 'enable' || Boolean(plugin.blockedBy)
    toggle.disabled = busy() || Boolean(plugin.blockedBy)
    clear.disabled = session.clearing || !plugin.diagnostics.canClear
    reload.disabled = session.clearing || Boolean(session.read)
  }

  function announceAction(text, tone = '') {
    configFeedback.textContent = text
    configFeedback.dataset.tone = tone
  }

  function selectNode(id) {
    const selected = nodes.get(id)
    session.selections.set(route.tab, id)
    for (const [key, node] of nodes) node.element.setAttribute('aria-pressed', key === id)
    const upstream = new Set()
    const downstream = new Set()
    for (const edge of edges) {
      const { from, to } = edge.dataset
      edge.toggleAttribute('data-connected', to === id || from === id)
      if (to === id) upstream.add(nodes.get(from)?.label ?? from)
      if (from === id) downstream.add(nodes.get(to)?.label ?? to)
    }
    nodeDetails.querySelector('.plugin-node-name').textContent = selected?.label ?? '无可选节点'
    setBadge(nodeDetails.querySelector('.plugin-node-state'), selected?.status, graphLabels)
    nodeDetails.querySelector('.plugin-node-upstream').textContent = [...upstream].join('、') || '无'
    nodeDetails.querySelector('.plugin-node-downstream').textContent = [...downstream].join('、') || '无'
    nodeDetails.querySelector('.plugin-node-description').textContent = selected?.description || '—'
    nodeSource.textContent = selected?.source || '通用图节点'
    nodeSource.title = selected?.source || ''
  }

  function renderGraph(plugin) {
    const panel = panels.get(route.tab)
    const title = tabs.find(tab => tab.dataset.tab === route.tab).textContent
    graphTitle.textContent = title
    canvas.setAttribute('aria-label', `${title}画布`)
    largeLink.href = pluginUrl(plugin.id, route.tab, true)
    const samePanel = graph.parentElement === panel
    if (samePanel && graphMarkup === plugin[route.tab]) return

    const focused = samePanel && canvas.contains(document.activeElement) ? document.activeElement.dataset.nodeId : null
    const scrollLeft = samePanel ? canvas.scrollLeft : 0
    const scrollTop = samePanel ? canvas.scrollTop : 0
    if (!samePanel) panel.replaceChildren(graph)
    graphMarkup = plugin[route.tab]
    // A1 的图形片段由本机已安装的受信任插件提供。
    canvas.innerHTML = graphMarkup
    const caption = canvas.querySelector('figcaption')
    if (caption?.textContent.trim() === title) caption.hidden = true
    nodes = new Map([...canvas.querySelectorAll('[data-node-id]')].map(node => [node.dataset.nodeId, graphNode(node)]))
    edges = [...canvas.querySelectorAll('[data-from][data-to]')]
    for (const node of nodes.values()) {
      node.element.closest('svg')?.setAttribute('role', 'group')
      node.element.setAttribute('role', 'button')
      node.element.setAttribute('tabindex', '0')
      node.element.setAttribute('aria-label', [node.label, graphLabels[node.status] ?? node.status].filter(Boolean).join('，'))
    }
    const previous = session.selections.get(route.tab)
    const initial = nodes.has(previous) ? previous : nodes.has(plugin.id) ? plugin.id : nodes.keys().next().value
    selectNode(initial)
    if (samePanel) canvas.scrollTo(scrollLeft, scrollTop)
    else {
      const selected = nodes.get(initial)?.element.getBoundingClientRect()
      if (selected) {
        const frame = canvas.getBoundingClientRect()
        canvas.scrollBy(selected.x + selected.width / 2 - frame.x - frame.width / 2,
          selected.y + selected.height / 2 - frame.y - frame.height / 2)
      }
    }
    nodes.get(focused)?.element.focus({ preventScroll: true })
  }

  function unmountConfig() {
    if (!configPanel) return
    const previous = configPanel
    configPanel = null
    previous.controller.abort()
    previous.host.remove()
    dispose(previous.cleanup)
  }

  function setConfigNote(text) {
    draftRetained = false
    configNote.textContent = text
  }

  async function mountConfig(plugin, path) {
    const panel = { path, host: newElement('div'), controller: new AbortController() }
    configPanel = panel
    configHost.replaceChildren(panel.host)
    setConfigNote('正在加载业务配置…')
    try {
      const url = new URL(path, location.origin)
      if (url.origin !== location.origin || url.pathname + url.search !== path) throw new Error('配置模块须使用同源路径。')
      const { mountPluginConfigPanel } = await import(url.href)
      if (configPanel !== panel) return
      if (typeof mountPluginConfigPanel !== 'function') throw new Error('配置模块缺少 mountPluginConfigPanel 导出。')
      const cleanup = await mountPluginConfigPanel(panel.host, {
        pluginId: plugin.id, values: plugin.runtimeConfig.values, signal: panel.controller.signal,
      })
      if (configPanel !== panel) {
        dispose(cleanup)
        return
      }
      panel.cleanup = cleanup
      setConfigNote('')
    } catch (error) {
      if (configPanel === panel) {
        panel.host.replaceChildren()
        setConfigNote(`业务配置加载失败。${error.message}`)
      }
    }
  }

  // 停用时面板里还有未保存草稿：保留表单供复制/备份，并给出放弃入口，不再立即卸载。
  function retainDraft(plugin) {
    if (draftRetained) return
    draftRetained = true
    const discard = newElement('button', '放弃草稿并收起面板')
    discard.type = 'button'
    discard.className = 'btn'
    discard.dataset.discardDraft = ''
    discard.addEventListener('click', () => {
      unmountConfig()
      if (session.detail) renderConfig(session.detail)
    })
    configNote.replaceChildren(
      `插件${labels[plugin.status]}，当前表单存在未保存草稿已暂留，请复制/备份参数后点击「放弃草稿并收起面板」。`, discard)
  }

  function renderConfig(plugin) {
    const profile = JSON.stringify([plugin.profileConfigSpecs, plugin.runtimeConfig.profileSource, plugin.runtimeConfig.profileValues])
    if (session.profile !== profile) {
      renderProfile(plugin)
      session.profile = profile
    }
    const running = plugin.status === 'running'
    enable.hidden = running
    const path = running && plugin.runtimeConfig.panelModuleUrl
    const retained = !running && hasUnsavedConfig()
    const hasModule = Boolean(path || retained)
    if (session.hasConfigModule !== hasModule) {
      session.hasConfigModule = hasModule
      profileDisclosure.open = !hasModule
    }
    configHeading.hidden = hasModule
    configCard.toggleAttribute('data-module', hasModule)
    if (path && configPanel?.path === path) {
      if (draftRetained) setConfigNote('')
      return
    }
    if (retained) {
      retainDraft(plugin)
      return
    }
    unmountConfig()
    if (path) {
      void mountConfig(plugin, path)
    } else if (running) {
      setConfigNote('当前未注册业务配置面板。')
    } else {
      const reason = plugin.blockedBy || (plugin.action === 'enable'
        ? '启用后可加载插件提供的业务配置面板。'
        : '该插件已经装配，请在调试与故障诊断中查看原因。')
      setConfigNote(`插件${labels[plugin.status]}，业务配置面板不可用。${reason}`)
    }
  }

  function renderEvents() {
    const diagnostics = session.detail.diagnostics
    const visible = diagnostics.events.filter(event => !level.value || event.level === level.value)
    const signature = JSON.stringify(visible)
    if (session.events !== signature) {
      events.replaceChildren(...visible.map(event => {
        const row = newElement('li')
        row.dataset.level = event.level
        const time = newElement('time', event.timestamp)
        time.dateTime = event.timestamp
        const badge = newElement('span', { debug: '调试', info: '信息', warn: '告警', error: '故障' }[event.level] ?? event.level)
        badge.className = 'plugin-badge'
        badge.dataset.state = { info: 'starting', warn: 'pending', error: 'failed' }[event.level] ?? ''
        row.append(time, badge)
        const { containerId, slotId, event: eventType } = event
        if (containerId || slotId || eventType) {
          const context = newElement('span')
          context.className = 'plugin-event-context'
          if (containerId) row.dataset.containerId = containerId
          if (slotId) row.dataset.slotId = slotId
          if (eventType) row.dataset.event = eventType
          const location = [containerId, slotId].filter(Boolean).join(' / ')
          if (location) context.append(newElement('span', location))
          if (eventType) context.append(newElement('code', eventType))
          row.append(context)
        }
        row.append(newElement('p', event.message))
        return row
      }))
      session.events = signature
    }
    events.hidden = !visible.length
    eventNote.textContent = [
      visible.length ? '' : diagnostics.events.length ? '没有符合当前级别的事件。' : '暂无调试事件。',
      diagnostics.canClear ? '' : '当前诊断不支持清空。',
    ].filter(Boolean).join('')
  }

  function renderDiagnostics({ diagnostics }) {
    const { status, missing, statusMessage, impacts, summary } = diagnostics
    setBadge(byId('plugin-diagnostic-state'), status, labels)
    byId('plugin-diagnostic-missing').textContent = missing.join('、') || '无'
    byId('plugin-diagnostic-error').textContent = status === 'failed' ? statusMessage || '请查看 DSH 日志。' : '无'
    byId('plugin-diagnostic-impact').textContent = impacts.length ? impactText(impacts) : '无'
    byId('plugin-diagnostic-summary').textContent = [status === 'failed' ? '' : statusMessage, summary].filter(Boolean).join(' ')
    renderEvents()
  }

  function render() {
    const plugin = session.detail
    heading.textContent = plugin.name
    document.title = `${plugin.name} · 插件管理 · DSH 隧道孪生`
    badge.hidden = false
    setBadge(badge, plugin.status, labels)
    ephemeral.hidden = !plugin.ephemeralChange
    const running = plugin.status === 'running'
    const canDisable = running && !plugin.blockedBy
    const canEnable = !running && plugin.action === 'enable' && !plugin.blockedBy
    toggle.hidden = !canDisable && !canEnable
    if (!toggle.hidden) {
      toggle.textContent = canDisable ? `停用 ${plugin.name}` : `启用 ${plugin.name}`
      toggle.setAttribute('aria-label', toggle.textContent)
      toggle.dataset.variant = canDisable ? 'secondary' : 'primary'
    }
    entry.textContent = plugin.entry
    summary.textContent = plugin.summary
    tabList.hidden = route.large
    for (const [tab, panel] of panels) panel.hidden = route.tab !== tab
    if (route.tab === 'config') renderConfig(plugin)
    else if (route.tab === 'diagnostics') renderDiagnostics(plugin)
    else renderGraph(plugin)
    updateActions()
  }

  async function refresh({ supersede = false, manual = false } = {}) {
    const target = session
    if (!target || target.clearing || (target.read && !supersede) || (target.failed && !target.detail && !supersede)) return
    target.read?.abort()
    const controller = new AbortController()
    target.read = controller
    updateActions()
    retry.hidden = true
    if (!target.detail) feedback.textContent = '正在读取插件详情…'
    if (manual) eventFeedback.textContent = '正在刷新调试事件…'
    try {
      const detail = await request(`${api}/${encodeURIComponent(target.id)}/detail`, { signal: controller.signal })
      if (session !== target || controller.signal.aborted) return
      target.detail = detail
      target.failed = false
      feedback.textContent = ''
      feedback.dataset.tone = ''
      render()
      if (manual) eventFeedback.textContent = '诊断已刷新。'
    } catch (error) {
      if (session !== target || controller.signal.aborted) return
      target.failed = true
      feedback.textContent = `读取插件详情失败。${error.message}`
      feedback.dataset.tone = 'danger'
      retry.hidden = false
      if (manual) eventFeedback.textContent = ''
    } finally {
      if (session === target && target.read === controller) {
        target.read = null
        updateActions()
      }
    }
  }

  async function clearEvents() {
    const target = session
    if (!target?.detail?.diagnostics.canClear || target.clearing) return
    target.read?.abort()
    target.read = null
    target.clearing = true
    eventFeedback.textContent = '正在清空调试事件…'
    updateActions()
    try {
      const diagnostics = await request(`${api}/${encodeURIComponent(target.id)}/diagnostics/clear`, { method: 'POST' })
      if (session !== target) return
      target.detail = { ...target.detail, diagnostics }
      render()
      eventFeedback.textContent = '调试事件已清空。'
    } catch (error) {
      if (session === target) eventFeedback.textContent = `清空调试事件失败。${error.message}`
    } finally {
      target.clearing = false
      if (session === target) updateActions()
    }
  }

  function show(next, focus) {
    const idChanged = session?.id !== next?.id
    if (idChanged || next?.tab !== 'config' || next.search !== route?.search) unmountConfig()
    route = next
    root.hidden = !next
    document.body.classList.toggle('plugin-diagram-page', Boolean(next?.large))
    if (idChanged) {
      session?.read?.abort()
      session = next ? { id: next.id, selections: new Map() } : null
      graph.remove()
      graphMarkup = undefined
      canvas.replaceChildren()
      nodes.clear()
      edges = []
      heading.textContent = '插件详情'
      if (next) document.title = '插件详情 · DSH 隧道孪生'
      badge.hidden = true
      ephemeral.hidden = true
      toggle.hidden = true
      entry.textContent = ''
      summary.textContent = ''
      feedback.textContent = ''
      feedback.dataset.tone = ''
      retry.hidden = true
      tabList.hidden = true
      for (const panel of panels.values()) panel.hidden = true
      level.value = ''
      announceAction('')
      eventFeedback.textContent = ''
    }
    if (!next) return
    back.href = next.large ? pluginUrl(next.id, next.tab) : pluginUrl()
    back.textContent = next.large ? '← 返回插件详情' : '← 返回插件列表'
    for (const tab of tabs) {
      const selected = tab.dataset.tab === next.tab
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    if (session.detail) render()
    else void refresh()
    if (idChanged && focus) heading.focus({ preventScroll: true })
  }

  tabList.addEventListener('click', event => {
    const tab = event.target.closest('[data-tab]')
    if (tab && route) navigate(pluginUrl(route.id, tab.dataset.tab))
  })
  tabList.addEventListener('keydown', event => {
    const current = tabs.indexOf(event.target)
    const last = tabs.length - 1
    const next = { ArrowLeft: (current + last) % tabs.length, ArrowRight: (current + 1) % tabs.length, Home: 0, End: last }[event.key]
    if (current < 0 || next === undefined) return
    event.preventDefault()
    tabs[next].focus()
    tabs[next].click()
  })
  canvas.addEventListener('click', event => {
    const node = event.target.closest('[data-node-id]')
    if (node) selectNode(node.dataset.nodeId)
  })
  canvas.addEventListener('keydown', event => {
    const node = event.target.closest('[data-node-id]')
    if (node && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      selectNode(node.dataset.nodeId)
    }
  })
  enable.addEventListener('click', () => { if (session?.detail) void change(session.detail, enable) })
  toggle.addEventListener('click', () => { if (session?.detail) void change(session.detail, toggle) })
  retry.addEventListener('click', () => void refresh({ supersede: true }))
  reload.addEventListener('click', () => void refresh({ supersede: true, manual: true }))
  clear.addEventListener('click', () => void clearEvents())
  level.addEventListener('change', renderEvents)
  function hasUnsavedConfig() {
    try {
      return Boolean(configPanel?.cleanup?.hasUnsavedChanges?.())
    } catch {
      return false
    }
  }

  return { readLocation, show, refresh, announceAction, updateActions, hasUnsavedConfig }
}
