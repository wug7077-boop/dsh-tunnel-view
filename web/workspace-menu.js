const menu = document.getElementById('admin-menu')
const toggle = document.getElementById('admin-menu-toggle')
const layout = document.body
let currentPage = menu.querySelector('[aria-current="page"]')
let meshDirectory = menu.querySelector('a[href$="#/mesh-manager"]')

function markCurrent() {
  const selected = location.hash.split('?')[0] === '#/mesh-manager' ? meshDirectory : currentPage
  for (const link of [currentPage, meshDirectory]) {
    if (link === selected) link?.setAttribute('aria-current', 'page')
    else link?.removeAttribute('aria-current')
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
      meshDirectory = menu.querySelector('a[href$="#/mesh-manager"]')
      markCurrent()
    } catch { /* Keep the current navigation during reconnection. */ }
  }
  addEventListener('pagehide', event => { if (!event.persisted) channel.close() }, { once: true })
}
