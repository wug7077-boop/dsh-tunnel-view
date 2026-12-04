import { createPluginDetail, pluginUrl } from './plugin-manager-detail.js'

const api = '/twin/api/plugins'
const grid = document.getElementById('plugin-grid')
const cardTemplate = document.getElementById('plugin-card')
const search = document.getElementById('plugin-search')
const filter = document.getElementById('plugin-status-filter')
const refreshButton = document.getElementById('plugin-refresh')
const feedback = document.getElementById('plugin-feedback')
const empty = document.getElementById('plugin-empty')
const nav = document.getElementById('admin-menu')
const listView = document.getElementById('plugin-list-view')
const listTitle = document.title

const labels = {
  running: '运行中', disabled: '已停用', pending: '等待依赖', failed: '启动失败',
  unassembled: '未装配', exclusive: '互斥不可用', starting: '正在启用', stopping: '正在停用',
}
const impactLabels = { unload: '随组合卸载', pending: '进入等待依赖', optional: '失去可选能力' }
const impactText = impacts => impacts.map(impact => `${impact.name}（${impactLabels[impact.kind]}）`).join('、')
let snapshot
let revision = 0
let reading = false
let pending = null
let cardError = null
let menuSource
let route

const actionBusy = () => Boolean(pending || (!route && snapshot?.operation))
const detailView = createPluginDetail({ request, api, labels, impactText, change, busy: actionBusy, navigate })

function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

function addDetail(list, label, values, renderValue = value => element('code', value)) {
  const definition = element('dd', values.length ? '' : '无')
  if (values.length) {
    const items = document.createElement('ul')
    for (const value of values) {
      const row = document.createElement('li')
      row.append(renderValue(value))
      items.append(row)
    }
    definition.append(items)
  }
  list.append(element('dt', label), definition)
}

function cardFor(plugin) {
  const card = cardTemplate.content.firstElementChild.cloneNode(true)
  const find = selector => card.querySelector(selector)
  const title = find('h3')
  title.id = `plugin-${plugin.id}`
  const link = find('.plugin-card-link')
  link.textContent = plugin.name
  link.href = pluginUrl(plugin.id)
  card.dataset.plugin = plugin.id
  card.setAttribute('aria-labelledby', title.id)
  find('.plugin-entry').textContent = plugin.entry
  find('.plugin-layer').textContent = plugin.layer
  find('.plugin-package').textContent = `包 ${plugin.package}`
  find('.plugin-summary').textContent = plugin.summary
  const badge = find('.plugin-badge')
  badge.dataset.state = plugin.status
  badge.textContent = labels[plugin.status]
  find('.plugin-ephemeral').hidden = !plugin.ephemeralChange

  const details = find('.plugin-details')
  addDetail(details, '提供服务', plugin.services)
  addDetail(details, '必需依赖', plugin.required)
  addDetail(details, '可选依赖', plugin.optional)
  addDetail(details, '页面路由', plugin.pages, page => {
    const item = document.createElement('span')
    const title = element(page.online ? 'a' : 'span', page.title)
    if (page.online) title.href = page.path
    item.append(title, ' ', element('code', page.path))
    return item
  })
  addDetail(details, 'API 前缀', plugin.api)
  details.append(element('dt', '关键配置'), element('dd', plugin.configuration))
  const note = find('.plugin-action-note')
  note.id = `${title.id}-note`
  const error = cardError?.id === plugin.id ? cardError.message : null
  const missing = plugin.missing.length ? `缺少 ${plugin.missing.join('、')}` : ''
  const impact = plugin.impacts.length ? `停用影响 ${impactText(plugin.impacts)}` : ''
  note.textContent = error || plugin.blockedBy || plugin.statusMessage || missing || impact
  if (error || plugin.status === 'failed') note.dataset.tone = 'danger'
  else if (missing || impact) note.dataset.tone = 'warning'
  const button = find('.plugin-action')
  if (note.textContent) button.setAttribute('aria-describedby', note.id)
  button.addEventListener('click', () => void change(plugin, button))
  return card
}

function updateButtons() {
  detailView.updateActions()
  refreshButton.disabled = reading || Boolean(pending)
  const operation = pending ?? snapshot?.operation
  const plugins = new Map(snapshot?.plugins.map(plugin => [plugin.id, plugin]))
  for (const card of grid.children) {
    const plugin = plugins.get(card.dataset.plugin)
    const button = card.querySelector('.plugin-action')
    const enabling = (operation?.id === plugin.id ? operation.action : plugin.action) === 'enable'
    const action = enabling ? '启用' : '停用'
    button.textContent = operation?.id === plugin.id ? `${action}中…` : action
    button.dataset.variant = enabling ? 'primary' : 'secondary'
    button.setAttribute('aria-label', `${button.textContent} ${plugin.name}`)
    button.disabled = Boolean(operation || plugin.blockedBy)
  }
}

const abnormalCount = () => snapshot.plugins.filter(plugin => plugin.status === 'failed' || plugin.status === 'pending').length
let abnormalCell

// 仅当存在启动失败或等待依赖的插件时补第 5 格；正常态保持原 4 格原型基线。
function renderAbnormal() {
  if (!abnormalCount()) {
    abnormalCell?.remove()
    abnormalCell = undefined
    return
  }
  if (!abnormalCell) {
    abnormalCell = document.createElement('div')
    abnormalCell.className = 'plugin-stat-abnormal'
    abnormalCell.tabIndex = 0
    abnormalCell.setAttribute('role', 'button')
    abnormalCell.setAttribute('aria-label', '筛选异常或阻塞的插件')
    const label = element('dt', '异常/阻塞')
    const value = document.createElement('dd')
    value.dataset.stat = 'abnormal'
    abnormalCell.append(label, value)
    const activate = () => {
      filter.value = filter.value === 'failed' ? 'pending' : 'failed'
      render()
    }
    abnormalCell.addEventListener('click', activate)
    abnormalCell.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        activate()
      }
    })
    document.querySelector('.plugin-stats').append(abnormalCell)
  }
  abnormalCell.setAttribute('aria-pressed', String(filter.value === 'failed' || filter.value === 'pending'))
}

function render() {
  if (!snapshot) return
  const query = search.value.trim().toLowerCase()
  const visible = snapshot.plugins.filter(plugin => (!filter.value || filter.value === plugin.status) &&
    [plugin.name, plugin.entry, plugin.layer].some(value => value.toLowerCase().includes(query)))
  const open = new Set([...grid.querySelectorAll('details[open]')].map(details => details.closest('.plugin-card').dataset.plugin))
  const focused = document.activeElement.closest('.plugin-card')
  const focusTarget = ['summary', '.plugin-card-link', '.plugin-action'].find(selector => document.activeElement.matches(selector))
  grid.replaceChildren(...visible.map(plugin => {
    const card = cardFor(plugin)
    card.querySelector('details').open = open.has(plugin.id)
    return card
  }))
  empty.hidden = visible.length !== 0
  renderAbnormal()
  for (const stat of document.querySelectorAll('[data-stat]')) {
    stat.textContent = stat.dataset.stat === 'total' ? snapshot.plugins.length :
      stat.dataset.stat === 'abnormal' ? abnormalCount() :
      snapshot.plugins.filter(plugin => plugin.status === stat.dataset.stat).length
  }
  updateButtons()
  if (focused && focusTarget) grid.querySelector(`[data-plugin="${focused.dataset.plugin}"] ${focusTarget}`)?.focus({ preventScroll: true })
}

function accept(data) {
  const changed = JSON.stringify(snapshot?.plugins) !== JSON.stringify(data.plugins)
  if (data.menu !== menuSource) {
    const next = new DOMParser().parseFromString(data.menu, 'text/html').getElementById('admin-menu')
    if (next && next.innerHTML !== nav.innerHTML) {
      const active = nav.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null
      nav.replaceChildren(...next.children)
      if (active) [...nav.querySelectorAll('a')].find(link => link.getAttribute('href') === active)?.focus()
    }
    menuSource = data.menu
  }
  snapshot = data
  if (changed) render()
  else updateButtons()
}

function announce(message, tone = '') {
  feedback.textContent = message
  feedback.dataset.tone = tone
}

async function request(path, options) {
  const response = await fetch(path, { ...options, cache: 'no-store' })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.code !== 0) throw new Error(payload?.message ?? `插件接口请求失败（HTTP ${response.status}）。`)
  return payload.data
}

async function refresh(manual = false) {
  if (reading || pending) return
  const previousRevision = revision
  reading = true
  updateButtons()
  if (manual) announce('正在刷新插件状态…')
  try {
    const data = await request(api)
    if (previousRevision !== revision) return
    accept(data)
    if (manual || !cardError) announce(manual ? '插件状态已刷新。' : '')
  } catch (error) {
    if (previousRevision === revision) announce(error.message, 'danger')
  } finally {
    reading = false
    updateButtons()
  }
}

async function change(plugin, button) {
  if (actionBusy() || plugin.blockedBy) return
  if (plugin.action === 'disable') {
    const message = plugin.impacts.length
      ? `停用「${plugin.name}」将使${impactText(plugin.impacts)}。继续停用？`
      : `停用「${plugin.name}」将立即下线其页面与大屏能力。继续停用？`
    if (!confirm(message)) return
  }
  const focusOnReturn = document.activeElement === button
  const announceChange = (message, tone) => {
    if (route?.id === plugin.id) detailView.announceAction(message, tone)
    else announce(message, tone)
  }
  const params = new URLSearchParams()
  if (plugin.action === 'disable') {
    for (const impact of plugin.impacts) params.append('impact', `${impact.id}:${impact.kind}`)
  }
  revision++
  pending = { id: plugin.id, action: plugin.action }
  cardError = null
  updateButtons()
  const action = plugin.action === 'enable' ? '启用' : '停用'
  announceChange(`正在${action}「${plugin.name}」…`)
  try {
    const data = await request(`${api}/${plugin.id}/${plugin.action}?${params}`, { method: 'POST' })
    accept(data)
    const next = data.plugins.find(row => row.id === plugin.id)
    if (typeof BroadcastChannel !== 'undefined' &&
        ((plugin.action === 'enable' && next?.status === 'running') ||
         (plugin.action === 'disable' && next?.status === 'disabled'))) {
      const names = ['tunnel-scene-contributors', 'tunnel-workspace-navigation']
      if (plugin.id === 'terrain') names.push('tunnel-terrain')
      for (const name of names) {
        const channel = new BroadcastChannel(name)
        channel.postMessage({ type: 'plugin-state-changed', pluginId: plugin.id })
        channel.close()
      }
    }
    const ephemeral = next?.ephemeralChange ? '（临时生效 · 重启按 Profile 还原）' : ''
    announceChange(`「${plugin.name}」${next.status === 'running' ? '已启用' : labels[next.status]}。${ephemeral}`)
  } catch (error) {
    cardError = { id: plugin.id, message: error.message }
    try { accept(await request(api)) } catch { /* 保留操作错误，仍可手动刷新。 */ }
    render()
    announceChange(`「${plugin.name}」${action}失败。${error.message}`, 'danger')
  } finally {
    pending = null
    updateButtons()
    if (route) void detailView.refresh({ supersede: true })
    if (!route && focusOnReturn && document.activeElement === document.body) {
      grid.querySelector(`[data-plugin="${plugin.id}"] .plugin-action`)?.focus({ preventScroll: true })
    }
  }
}

function showLocation(focus = false) {
  const previous = route
  route = detailView.readLocation()
  listView.hidden = Boolean(route)
  detailView.show(route, focus)
  if (route) {
    if (focus && (previous?.id !== route.id || previous?.large !== route.large)) scrollTo(0, 0)
  } else {
    document.title = listTitle
    if (previous || !snapshot) void refresh()
    if (previous && focus) {
      const link = grid.querySelector(`[data-plugin="${CSS.escape(previous.id)}"] .plugin-card-link`)
      ;(link ?? document.getElementById('plugin-list-heading')).focus()
    }
  }
}

function navigate(url) {
  if (url === location.pathname + location.search + location.hash) return
  const next = new URL(url, location.origin).searchParams
  const current = new URLSearchParams(location.search)
  const leavingConfig = current.get('tab') === 'config' && (next.get('tab') !== 'config' || next.get('plugin') !== current.get('plugin'))
  if (leavingConfig && detailView.hasUnsavedConfig() && !confirm('当前插件配置存在未保存的修改，切换页面将放弃草稿。确认离开吗？')) {
    return
  }
  const vegetationConfig = current.get('tab') === 'config' ? location.search : history.state?.vegetationConfig
  const retainScope = current.get('plugin') === 'vegetation' && next.get('plugin') === 'vegetation' && next.get('tab') !== 'config'
  history.pushState(retainScope ? { vegetationConfig } : null, '', url)
  showLocation(true)
}

function refreshVisible() {
  if (document.hidden || pending) return
  if (route) void detailView.refresh()
  else void refresh()
}

search.addEventListener('input', render)
filter.addEventListener('change', render)
refreshButton.addEventListener('click', () => void refresh(true))
document.addEventListener('click', event => {
  const link = event.target.closest('a[data-plugin-location]')
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  navigate(link.getAttribute('href'))
})
addEventListener('popstate', () => showLocation(true))
document.addEventListener('visibilitychange', refreshVisible)
setInterval(refreshVisible, 5000)
showLocation()
