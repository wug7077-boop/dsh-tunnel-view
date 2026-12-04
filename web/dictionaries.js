const api = '/twin/api/dictionaries'
const categoryList = document.getElementById('category-list')
const categorySummary = document.getElementById('category-summary')
const categoryEmpty = document.getElementById('category-empty')
const itemTitle = document.getElementById('item-title')
const itemMeta = document.getElementById('item-meta')
const itemRemark = document.getElementById('item-remark')
const itemRows = document.getElementById('item-rows')
const itemEmpty = document.getElementById('item-empty')
const itemFoot = document.getElementById('item-foot')
const notice = document.getElementById('dictionary-notice')
const editCategoryButton = document.getElementById('edit-category')
const deleteCategoryButton = document.getElementById('delete-category')
const addItemButton = document.getElementById('add-item')
const categoryDialog = document.getElementById('category-dialog')
const categoryForm = document.getElementById('category-form')
const categoryError = document.getElementById('category-error')
const categorySubmit = document.getElementById('category-submit')
const itemDialog = document.getElementById('item-dialog')
const itemForm = document.getElementById('item-form')
const itemError = document.getElementById('item-error')
const itemSubmit = document.getElementById('item-submit')
const confirmDialog = document.getElementById('confirm-dialog')
const confirmForm = document.getElementById('confirm-form')
const confirmTitle = document.getElementById('confirm-title')
const confirmMessage = document.getElementById('confirm-message')
const confirmError = document.getElementById('confirm-error')
const confirmSubmit = document.getElementById('confirm-submit')
const categoryTemplate = document.getElementById('category-row')
const itemTemplate = document.getElementById('item-row')

let categories = []
let current = null
let items = []
let editingCategory = null
let editingItem = null
let confirming = null
let busy = false

const headers = { 'content-type': 'application/json' }
const itemPath = code => '/' + encodeURIComponent(code) + '/items'
const message = error => error instanceof Error ? error.message : String(error)

function announce(text, tone = '') {
  notice.textContent = text
  notice.dataset.tone = tone
}

function field(form, name) {
  return String(new FormData(form).get(name) ?? '').trim()
}

async function request(path, options) {
  const response = await fetch(api + path, { ...options, cache: 'no-store' })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.code !== 0) throw new Error(payload?.message ?? `数据字典接口请求失败（HTTP ${response.status}）。`)
  return payload.data
}

function renderCategories() {
  const selected = current?.code
  categorySummary.textContent = `${categories.length} 个类别 · ${categories.reduce((sum, row) => sum + row.itemCount, 0)} 个条目`
  categoryEmpty.hidden = categories.length > 0
  categoryList.replaceChildren(...categories.map(category => {
    const node = categoryTemplate.content.firstElementChild.cloneNode(true)
    node.dataset.code = category.code
    const button = node.querySelector('.category-row')
    button.setAttribute('aria-selected', String(category.code === selected))
    button.querySelector('.category-name').textContent = category.name
    button.querySelector('.category-code').textContent = category.code
    button.querySelector('.builtin-mark').hidden = !category.isBuiltin
    button.querySelector('.count').textContent = category.itemCount + ' 个条目'
    button.addEventListener('click', () => {
      if (category.code !== current?.code) void selectCategory(category.code)
    })
    return node
  }))
}

function renderCategoryHeader() {
  const category = current
  itemTitle.replaceChildren(document.createTextNode(category?.name ?? '条目'))
  if (category?.isBuiltin) {
    const badge = document.createElement('span')
    badge.className = 'builtin-mark'
    badge.textContent = '内置'
    itemTitle.append(badge)
  }
  itemMeta.textContent = category
    ? `${category.code} · 共 ${category.itemCount} 个条目，启用 ${category.enabledItemCount} 个 · 修订 ${category.revision}`
    : '请选择一个字典类别。'
  itemRemark.textContent = category?.remark ?? ''
  editCategoryButton.hidden = !category
  deleteCategoryButton.hidden = !category
  addItemButton.hidden = !category
  deleteCategoryButton.disabled = Boolean(category?.isBuiltin)
  deleteCategoryButton.title = category?.isBuiltin ? '内置类别不可删除' : ''
  itemFoot.hidden = !category
}

function withActions(row, item) {
  const actions = row.querySelector('.row-actions')
  const [edit, toggle, remove] = actions.querySelectorAll('button')
  edit.addEventListener('click', () => openItemDialog(item))
  toggle.textContent = item.enabled ? '停用' : '启用'
  toggle.addEventListener('click', () => void saveItem(item, { enabled: !item.enabled }))
  remove.disabled = item.isBuiltin
  remove.title = item.isBuiltin ? '内置条目不可删除，可停用' : ''
  remove.addEventListener('click', () => openConfirm('item', item))
}

function renderItems() {
  itemRows.replaceChildren(...items.map(item => {
    const row = itemTemplate.content.firstElementChild.cloneNode(true)
    row.dataset.id = String(item.id)
    row.querySelector('code').textContent = item.key
    row.querySelector('.item-label').textContent = item.label
    row.querySelector('.item-sort').textContent = String(item.sortOrder)
    const state = row.querySelector('.state')
    state.dataset.enabled = String(item.enabled)
    state.textContent = item.enabled ? '启用' : '已停用'
    withActions(row, item)
    return row
  }))
  itemEmpty.hidden = items.length > 0 || !current
  itemEmpty.textContent = current ? '该类别还没有条目。' : '请选择一个字典类别。'
}

async function loadItems() {
  if (!current) return
  const code = current.code
  try {
    const rows = await request(itemPath(code))
    if (current?.code !== code) return
    items = rows
    renderItems()
  } catch (error) {
    if (current?.code !== code) return
    items = []
    renderItems()
    announce(message(error), 'danger')
  }
}

async function selectCategory(code) {
  current = categories.find(row => row.code === code) ?? null
  renderCategories()
  renderCategoryHeader()
  await loadItems()
}

async function refresh(preferredCode) {
  categories = await request('')
  current = categories.find(row => row.code === preferredCode) ?? categories[0] ?? null
  renderCategories()
  renderCategoryHeader()
  if (!current) {
    items = []
    renderItems()
    return
  }
  await loadItems()
}

function openCategoryDialog(category) {
  editingCategory = category ?? null
  categoryForm.reset()
  categoryError.textContent = ''
  categoryForm.elements.code.disabled = Boolean(category)
  document.getElementById('category-dialog-title').textContent = category ? '编辑字典类别' : '新增字典类别'
  categorySubmit.textContent = category ? '保存修改' : '新增类别'
  if (category) {
    categoryForm.elements.code.value = category.code
    categoryForm.elements.name.value = category.name
    categoryForm.elements.remark.value = category.remark
  }
  categoryDialog.showModal()
}

function openItemDialog(item) {
  if (!current) return
  editingItem = item ?? null
  itemForm.reset()
  itemError.textContent = ''
  itemForm.elements.key.disabled = Boolean(item)
  document.getElementById('item-dialog-title').textContent = item ? '编辑字典条目' : '新增字典条目'
  itemSubmit.textContent = item ? '保存修改' : '新增条目'
  document.getElementById('item-dialog-category').textContent = `类别：${current.name} ${current.code}`
  if (item) {
    itemForm.elements.key.value = item.key
    itemForm.elements.label.value = item.label
    itemForm.elements.sortOrder.value = String(item.sortOrder)
    itemForm.elements.enabled.checked = item.enabled
  } else {
    itemForm.elements.sortOrder.value = String(items.reduce((highest, row) => Math.max(highest, row.sortOrder), 0) + 10)
    itemForm.elements.enabled.checked = true
  }
  itemDialog.showModal()
}

function openConfirm(kind, target) {
  confirming = { kind, target }
  confirmError.textContent = ''
  confirmTitle.textContent = kind === 'category' ? '删除字典类别' : '删除字典条目'
  confirmMessage.textContent = kind === 'category'
    ? `删除类别「${target.name}」会一并移除它的 ${target.itemCount} 个条目，且不可恢复。`
    : `删除条目「${target.label}」后不可恢复；如只是暂时不用，建议改为停用。`
  confirmSubmit.textContent = '删除'
  confirmDialog.showModal()
}

async function saveItem(item, changes) {
  if (busy) return
  busy = true
  try {
    await request(itemPath(current.code) + '/' + item.id, {
      method: 'PUT', headers, body: JSON.stringify({
        label: item.label, sortOrder: item.sortOrder, enabled: item.enabled, expectRevision: item.revision, ...changes,
      }),
    })
    const code = current.code
    await refresh(code)
    announce(changes.enabled === undefined ? '字典条目已保存。' : `字典条目已${changes.enabled ? '启用' : '停用'}。`, 'success')
  } catch (error) {
    announce(message(error), 'danger')
    await refresh(current?.code)
  } finally {
    busy = false
  }
}

categoryForm.addEventListener('submit', async event => {
  event.preventDefault()
  if (busy) return
  const body = { name: field(categoryForm, 'name'), remark: field(categoryForm, 'remark') }
  categoryError.textContent = ''
  busy = true
  categorySubmit.disabled = true
  try {
    let code
    if (editingCategory) {
      code = editingCategory.code
      await request('/' + editingCategory.id, {
        method: 'PUT', headers, body: JSON.stringify({ ...body, expectRevision: editingCategory.revision }),
      })
    } else {
      code = field(categoryForm, 'code')
      await request('', { method: 'POST', headers, body: JSON.stringify({ code, ...body }) })
    }
    categoryDialog.close()
    await refresh(code)
    announce(editingCategory ? '字典类别已保存。' : '字典类别已新增。', 'success')
  } catch (error) {
    categoryError.textContent = message(error)
    if (error.status === 409) {
      void refresh(editingCategory?.code)
      categoryError.textContent = `${message(error)}（已自动刷新列表，请关闭弹窗后以最新修订重试）`
    }
  } finally {
    busy = false
    categorySubmit.disabled = false
  }
})

itemForm.addEventListener('submit', async event => {
  event.preventDefault()
  if (busy || !current) return
  const body = {
    label: field(itemForm, 'label'), sortOrder: Number(field(itemForm, 'sortOrder')),
    enabled: itemForm.elements.enabled.checked,
  }
  itemError.textContent = ''
  busy = true
  itemSubmit.disabled = true
  const code = current.code
  try {
    if (editingItem) {
      await request(itemPath(code) + '/' + editingItem.id, {
        method: 'PUT', headers, body: JSON.stringify({ ...body, expectRevision: editingItem.revision }),
      })
    } else {
      await request(itemPath(code), { method: 'POST', headers, body: JSON.stringify({ key: field(itemForm, 'key'), ...body }) })
    }
    itemDialog.close()
    await refresh(code)
    announce(editingItem ? '字典条目已保存。' : '字典条目已新增。', 'success')
  } catch (error) {
    itemError.textContent = message(error)
    if (error.status === 409) {
      void refresh(code)
      itemError.textContent = `${message(error)}（已自动刷新列表，请关闭弹窗后以最新修订重试）`
    }
  } finally {
    busy = false
    itemSubmit.disabled = false
  }
})

confirmForm.addEventListener('submit', async event => {
  event.preventDefault()
  if (busy || !confirming) return
  const { kind, target } = confirming
  confirmError.textContent = ''
  busy = true
  confirmSubmit.disabled = true
  const nextCode = categories.find(row => row.code !== target.code)?.code
  try {
    if (kind === 'category') {
      await request('/' + target.id, { method: 'DELETE', headers, body: JSON.stringify({ expectRevision: target.revision }) })
    } else {
      await request(itemPath(current.code) + '/' + target.id, {
        method: 'DELETE', headers, body: JSON.stringify({ expectRevision: target.revision }),
      })
    }
    confirmDialog.close()
    await refresh(kind === 'category' ? nextCode : current?.code)
    announce(kind === 'category' ? '字典类别已删除。' : '字典条目已删除。', 'success')
  } catch (error) {
    confirmError.textContent = message(error)
    if (error.status === 409) {
      void refresh(current?.code)
      confirmError.textContent = `${message(error)}（已自动刷新列表，请关闭弹窗后以最新修订重试）`
    }
  } finally {
    busy = false
    confirmSubmit.disabled = false
  }
})

for (const button of document.querySelectorAll('dialog [data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close())
}
document.getElementById('refresh-dictionaries')?.addEventListener('click', () => {
  void refresh(current?.code).then(() => announce('已刷新数据字典。', 'success'))
})
document.getElementById('add-category').addEventListener('click', () => openCategoryDialog())
editCategoryButton.addEventListener('click', () => current && openCategoryDialog(current))
deleteCategoryButton.addEventListener('click', () => current && openConfirm('category', current))
addItemButton.addEventListener('click', () => openItemDialog())

void refresh().catch(error => {
  categorySummary.textContent = '无法读取字典类别。'
  announce(message(error), 'danger')
})
