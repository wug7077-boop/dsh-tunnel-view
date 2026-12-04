const menu = document.getElementById('admin-menu')
const toggle = document.getElementById('admin-menu-toggle')
const layout = document.body
let currentPage = menu.querySelector('[aria-current="page"]')

const lineEngineeringPaths = new Set([
  '/twin/line-query',
  '/twin/segment-layout',
  '/twin/mileage-calibration',
  '/twin/line-diagnostics',
])

function syncLineLinks() {
  const lineTagId = new URLSearchParams(location.search).get('lineTagId')
  if (!lineTagId) return
  for (const link of menu.querySelectorAll('.admin-menu-link')) {
    const url = new URL(link.href, location.origin)
    if (!lineEngineeringPaths.has(url.pathname)) continue
    url.searchParams.set('lineTagId', lineTagId)
    link.href = `${url.pathname}${url.search}${url.hash}`
  }
}

const hashRouteToHref = [
  ['#/mesh-manager', '/twin/models#/mesh-manager'],
  ['#/meta-models', '/twin/meta-models'],
  ['#/models', '/twin/models'],
  ['#/tags', '/twin/tags'],
  ['#/assembly-management', '/twin/assembly-management'],
]

function resolveSelectedLink() {
  const hashRoute = location.hash.split('?')[0]
  if (hashRoute) {
    const matched = hashRouteToHref.find(([prefix]) => hashRoute === prefix || hashRoute.startsWith(prefix + '/'))
    if (matched) {
      const target = [...menu.querySelectorAll('.admin-menu-link')].find(link => {
        const url = new URL(link.href, location.origin)
        return `${url.pathname}${url.hash}` === matched[1]
      })
      if (target) return target
    }
  }
  return currentPage
}

function markCurrent() {
  const selected = resolveSelectedLink()
  for (const link of menu.querySelectorAll('.admin-menu-link')) {
    if (link === selected) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  if (selected && location.hash) {
    const titleText = selected.textContent?.trim()
    if (titleText) document.title = `${titleText} · DSH 隧道孪生`
  }
}

function showMenu(open) {
  toggle.setAttribute('aria-expanded', String(open))
  layout.toggleAttribute('data-menu-open', open)
}

toggle.addEventListener('click', () => showMenu(!layout.hasAttribute('data-menu-open')))
menu.addEventListener('click', event => {
  if (!event.target.closest('a') || !layout.hasAttribute('data-menu-open')) return
  showMenu(false)
  toggle.focus()
})
layout.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !layout.hasAttribute('data-menu-open')) return
  showMenu(false)
  toggle.focus()
})
window.addEventListener('hashchange', markCurrent)
layout.setAttribute('data-menu-ready', '')
markCurrent()

// Refresh navigation independently of open editors and their unsaved form state.
if (typeof BroadcastChannel !== 'undefined') {
  const channel = new BroadcastChannel('tunnel-workspace-navigation')
  let generation = 0
  channel.onmessage = async () => {
    const request = ++generation
    try {
      const response = await fetch('/twin/api/workspace-navigation?' + new URLSearchParams({path: location.pathname}))
      if (!response.ok) return
      const { data } = await response.json()
      const fresh = new DOMParser().parseFromString(data, 'text/html').querySelector('#admin-menu')
      if (request !== generation || !fresh) return
      menu.replaceChildren(...fresh.childNodes)
      currentPage = menu.querySelector('[aria-current="page"]')
      markCurrent()
      syncLineLinks()
    } catch { /* Keep the current navigation during reconnection. */ }
  }
  const storageChannel = new BroadcastChannel('tunnel-storage-profile')
  let badgeGeneration = 0
  storageChannel.onmessage = async () => {
    const request = ++badgeGeneration
    const topbar = document.querySelector('.admin-topbar')
    if (!topbar) return
    try {
      const response = await fetch('/twin/api/storage-profiles/active', { cache: 'no-store' })
      if (request !== badgeGeneration) return
      if (response.status === 404) {
        topbar.querySelector('#admin-storage-badge')?.remove()
        return
      }
      if (!response.ok) return
      const { data } = await response.json()
      const existing = topbar.querySelector('#admin-storage-badge')
      if (!data) {
        existing?.remove()
        return
      }
      const badge = existing ?? document.createElement('a')
      badge.id = 'admin-storage-badge'
      const role = data.role === 'remote' ? 'remote' : 'local'
      badge.className = 'admin-storage-badge badge ' + (role === 'remote' ? 'warn' : 'ok')
      badge.dataset.storageRole = role
      badge.href = '/twin/plugins?plugin=storage-profiles&tab=config'
      const prefix = role === 'remote' ? '远程库' : '本地库'
      badge.textContent = `${prefix} · ${data.name}`
      badge.title = [data.databaseSummary, data.objectStoreSummary].filter(Boolean).join(' | ') || '本地文件/SQLite 回退模式'
      if (!existing) topbar.insertBefore(badge, toggle)
    } catch { /* Keep the current storage badge during reconnection. */ }
  }
  addEventListener('pagehide', event => {
    if (!event.persisted) {
      channel.close()
      storageChannel.close()
    }
  }, { once: true })
}
