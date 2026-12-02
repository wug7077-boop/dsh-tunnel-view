const menu = document.getElementById('admin-menu')
const toggle = document.getElementById('admin-menu-toggle')
const layout = document.body
const currentPage = menu.querySelector('[aria-current="page"]')
const meshDirectory = menu.querySelector('a[href$="#/mesh-manager"]')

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
