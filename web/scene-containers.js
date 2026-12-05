import { formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'

const get = id => document.getElementById(id)
const state = get('container-status')
const list = get('container-list')
const formalForm = get('formal-container-form')
// 空间节点树；排除子空间由同一棵树维护，并与微调规则里的标签同步。
const spaceChoice = get('container-space')
const previewSlot = get('preview-slot')
const originalChoice = get('container-space-original')
const hit = get('container-hit')
const hitSummary = get('container-hit-summary')
const hitIssues = get('container-hit-issues')
const rules = {
  excludeModelIds: get('container-exclude-models'),
  excludePlacementIds: get('container-exclude-placements'), includeModelIds: get('container-include-models'),
  includePlacementIds: get('container-include-placements'),
}
const formalRoute = 'formal-scene/containers'
const initialParams = new URL(location.href).searchParams
let selectedId = initialParams.get('container')
// 从插件插槽回跳时恢复对应 Tab；等目录或插槽列表就绪后再应用。
let requestedTab = initialParams.get('tab')
let formal
// 版本跟随编辑器的基线。刷新目录时，仍在编辑的值可能来自较早的服务器状态。
let headerBase
let cameraBase
let layoutBase
let spaceBase
let spaceNodes = new Map()
let presets = []
let busy = false
let draftValid = true
let hitModelIds = new Set()
let preview
let previewTimer

async function request(path, options) {
  const response = await fetch('/twin/api/' + path, options)
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及场景服务。')
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || '场景配置操作失败。')
  return value
}

function feedback(text, tone = '') {
  state.textContent = text
  state.dataset.tone = tone
}

function fillOptions(node, items, selected) {
  node.replaceChildren(...items.map(item => new Option(item.name, item.id)))
  node.value = selected ?? items[0]?.id ?? ''
}

// 多选列表：选中的编号已不在目录里时补一项占位，便于看清并取消。
function fillMulti(node, items, selected) {
  const picked = new Set(selected.map(String))
  const known = new Set(items.map(item => String(item.id)))
  const stale = [...picked].filter(id => !known.has(id))
    .map(id => ({ id, name: node.dataset.missingLabel + ' #' + id + '（已不存在）' }))
  node.replaceChildren(...[...items, ...stale].map(item => {
    const option = new Option(item.name, String(item.id), false, picked.has(String(item.id)))
    option.title = item.title ?? item.name
    return option
  }))
}

const chosen = node => [...node.selectedOptions].map(option => Number(option.value))

function spacePath(id) {
  const names = []
  const seen = new Set()
  for (let node = spaceNodes.get(id); node && !seen.has(node.id); node = spaceNodes.get(node.parentId)) {
    seen.add(node.id)
    names.unshift(node.name)
  }
  return names.join(' / ') || ('空间 #' + id + '（已不存在）')
}

// 树上的勾选按目录顺序输出，与原多选列表的选中项一致；已不存在的编号排在末尾。
const treeIds = (ids, stale) => formal.spaces.filter(space => ids.has(space.id)).map(space => space.id).concat(stale)

// 表单里当前的选择；尚未保存，保存和预览都用它。
function draft() {
  return { id: selectedId, spaceIds: originalChoice.checked ? null : treeIds(tree.picked, staleSpaceIds),
    excludeSpaceIds: treeIds(tree.excluded, staleExcludedIds),
    ...Object.fromEntries(Object.entries(rules).map(([key, node]) => [key, chosen(node)])) }
}

// 未保存修改的判定：各表单在渲染时记录自己的快照，之后与当前控件对比。
const sortedIds = ids => [...ids].map(Number).sort((a, b) => a - b)
let spaceSnapshot = ''
let cameraSnapshot = ''
let layoutSnapshot = ''

function spaceDraftState() {
  return JSON.stringify({
    usesOriginal: originalChoice.checked,
    spaceIds: originalChoice.checked ? [] : sortedIds([...tree.picked, ...staleSpaceIds]),
    rules: { excludeSpaceIds: sortedIds([...tree.excluded, ...staleExcludedIds]),
      ...Object.fromEntries(Object.entries(rules).map(([key, node]) => [key, sortedIds(chosen(node))])) },
  })
}

function cameraDraftState() {
  try {
    return JSON.stringify([...get('cameras').children].map(row => row.readCamera()))
  } catch {
    // 坐标尚不完整也算有未保存输入。
    return 'invalid'
  }
}

function layoutDraftState() {
  return JSON.stringify({
    name: get('layout-name').value.trim(),
    gridTemplate: get('grid').value,
    slots: [...get('layout-slots').querySelectorAll('select')].map(select => select.value),
  })
}

function slotDirty() {
  try { return Boolean(mounted?.isDirty?.()) } catch { return false }
}

// 切容器会重填空间与镜头并重挂插槽，但布局表单与当前 Tab 表单保持不动。
function containerDraft() {
  return spaceDraftState() !== spaceSnapshot || cameraDraftState() !== cameraSnapshot || slotDirty()
}
function layoutDraft() {
  return layoutDraftState() !== layoutSnapshot
}
function hasUnsavedChanges() {
  return containerDraft() || layoutDraft()
}

function confirmDiscard(what) {
  return !slotDirty() || confirm(`当前插槽有未保存的修改，${what}将放弃这些修改。确认继续吗？`)
}
function confirmContainerDiscard() {
  return !containerDraft() || confirm('当前有未保存的修改，切换容器将放弃这些修改。确认继续吗？')
}
function confirmLayoutDiscard(what) {
  return !layoutDraft() || confirm(`当前有未保存的布局修改，${what}将放弃这些修改。确认继续吗？`)
}

// 没有任何摆放的模型只能经原场景的历史资产进入场景，所以只在已被规则引用或出现在命中清单里时列出。
function fillModels(row) {
  const placed = new Set(formal.placements.map(item => item.modelId))
  const listed = new Set([...placed, ...hitModelIds, ...row.excludeModelIds, ...row.includeModelIds])
  const models = formal.models.filter(model => listed.has(model.id)).map(model => ({ id: model.id, name: model.name + ' #' + model.id }))
  fillMulti(rules.excludeModelIds, models, row.excludeModelIds)
  fillMulti(rules.includeModelIds, models, row.includeModelIds)
}

function formalFields(row, keepTree) {
  spaceBase = { revision: formal.revision, selection: row.assetSelection }
  // 新建且无原场景范围的容器不再提供「沿用原场景范围」，直接开放空间树。
  const standalone = (row.sourceSpaceIds?.length ?? 0) === 0 && !row.assetSelection?.usesOriginal
  originalChoice.closest('label').hidden = standalone
  originalChoice.checked = row.usesOriginal
  renderTree(row.usesOriginal ? [] : row.spaceIds, row.excludeSpaceIds, keepTree)
  hitModelIds = new Set()
  fillModels(row)
  const names = new Map(formal.models.map(model => [model.id, model.name]))
  // 下拉列表不换行，摆放只列编号、名称和所在节点，悬停再看模型与完整路径。
  const placements = formal.placements.map(item => {
    const place = item.spaceId === null ? '未归属空间' : spaceNodes.get(item.spaceId)?.name ?? '空间 #' + item.spaceId
    return { id: item.id, name: '#' + item.id + ' ' + item.name + ' · ' + place + (item.placed ? '' : '（未摆放）'),
      title: item.name + ' · ' + (names.get(item.modelId) ?? '模型 #' + item.modelId) + ' · ' + (item.spaceId === null ? '未归属空间' : spacePath(item.spaceId)) }
  })
  fillMulti(rules.excludePlacementIds, placements, row.excludePlacementIds)
  fillMulti(rules.includePlacementIds, placements, row.includePlacementIds)
  for (const input of formalForm.querySelectorAll('input, select, button')) input.disabled = !formal.editable
  syncSpaceField()
  spaceSnapshot = spaceDraftState()
}

function syncSpaceField() {
  for (const node of [rules.excludePlacementIds, rules.includePlacementIds]) {
    const caption = get(node.id + '-caption')
    caption.textContent = [...node.selectedOptions].map(option => option.text).join('；')
    caption.hidden = !caption.textContent
  }
  syncTreeLock()
  updateSpaceSave()
}

function updateSpaceSave() {
  get('container-space-save').disabled = !formal?.editable || !draftValid
}

// ── 空间节点树 ──────────────────────────────────────────────────────────────
// 树只换选择方式：表单仍只保存显式勾选与排除的编号，下级由服务端继承。
const spaceSearch = get('container-space-search')
const spaceExpand = get('container-space-expand')
const spaceCollapse = get('container-space-collapse')
const spaceExclude = get('container-exclude-spaces')
const tree = { kids: new Map(), roots: [], path: new Map(), direct: new Map(), picked: new Set(), excluded: new Set(),
  expanded: new Set(), scope: new Set(), matches: null, query: '' }
let treeRows = []
// 已保存但目录里已不存在的编号留在草稿里，列在树下方供移除。
let staleSpaceIds = []
let staleExcludedIds = []
const caretSvg = '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1l5 4-5 4z" fill="currentColor"/></svg>'
const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const flatName = text => text.toLowerCase().replaceAll('_', '').replaceAll('-', '')

function renderTree(picked, excluded, keep) {
  const known = new Set(formal.spaces.map(space => space.id))
  tree.picked = new Set(picked.filter(id => known.has(id)))
  tree.excluded = new Set(excluded.filter(id => known.has(id)))
  staleSpaceIds = picked.filter(id => !known.has(id))
  staleExcludedIds = excluded.filter(id => !known.has(id))
  tree.kids = new Map(formal.spaces.map(space => [space.id, []]))
  tree.roots = []
  // 上级不在目录里的节点按根节点列出。
  for (const space of formal.spaces) (tree.kids.get(space.parentId) ?? tree.roots).push(space)
  tree.path = new Map()
  const ordered = []
  const walk = (space, path) => {
    tree.path.set(space.id, path)
    ordered.push(space)
    for (const kid of tree.kids.get(space.id)) if (!path.includes(kid.id)) walk(kid, [...path, kid.id])
  }
  for (const root of tree.roots) walk(root, [root.id])
  // 层级成环的节点到不了根，各自按根列出，页面不至于卡死。
  for (const space of formal.spaces) {
    if (tree.path.has(space.id)) continue
    tree.roots.push(space)
    walk(space, [space.id])
  }
  // 只统计已摆放的实例，与命中清单的口径一致。
  tree.direct = new Map()
  const loose = []
  for (const item of formal.placements) {
    if (!tree.path.has(item.spaceId)) loose.push(item)
    else if (item.placed) tree.direct.set(item.spaceId, (tree.direct.get(item.spaceId) ?? 0) + 1)
  }
  // 未归属到任何节点的摆放不随空间选择进入场景。
  const note = get('container-space-unbound')
  note.textContent = loose.length ? '另有 ' + loose.length + ' 个摆放未归属空间，不随空间选择进入场景（如 ' +
    loose.slice(0, 2).map(item => '#' + item.id + ' ' + item.name).join('、') + '）。' : ''
  note.hidden = !loose.length
  const top = keep ? spaceChoice.scrollTop : 0
  treeRows = ordered.map(space => {
    const path = tree.path.get(space.id)
    const row = document.createElement('div')
    row.className = 'space-row'
    row.dataset.id = space.id
    row.dataset.branch = String(tree.kids.get(space.id).length > 0)
    row.style.setProperty('--depth', path.length - 1)
    row.title = spacePath(space.id)
    const caret = document.createElement('button')
    caret.type = 'button'
    caret.className = 'space-caret'
    caret.setAttribute('aria-label', '展开或收起 ' + space.name)
    caret.innerHTML = caretSvg
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'space-box'
    const label = document.createElement('span')
    label.className = 'space-name'
    const badge = document.createElement('span')
    badge.className = 'space-badge'
    badge.hidden = true
    const count = document.createElement('span')
    count.className = 'space-count'
    row.append(caret, box, label, badge, count)
    return { id: space.id, name: space.name, path, ancestors: path.slice(0, -1), row, caret, box, label, badge, count }
  })
  spaceChoice.replaceChildren(...treeRows.map(item => item.row))
  if (!keep) {
    // 默认展开根节点和已选、已排除节点的上级，选中枝节点的下级一眼可见。
    tree.expanded = new Set(tree.roots.map(root => root.id))
    for (const id of [...tree.picked, ...tree.excluded, ...tree.scope]) {
      for (const node of tree.path.get(id) ?? []) tree.expanded.add(node)
    }
    spaceSearch.value = ''
    tree.matches = null
    tree.query = ''
  }
  syncTree()
  spaceChoice.scrollTop = top
  if (!keep) revealTree()
}

const spaceStateText = {
  on: '已选，含下级', 'on-inherit': '随上级进入，点击将排除该节点', mixed: '部分下级已选，点击将整枝选入',
  off: '未选，点击选入', excluded: '已排除，点击恢复', 'excluded-inherit': '上级已排除',
}
// 沿用原场景范围时的提示语：选入的是原范围，能做的只有排除和恢复。
const lockedStateText = {
  on: '原场景范围，点击将排除该节点', 'on-inherit': '随上级进入，点击将排除该节点', mixed: '部分下级在原场景范围内，点击将整枝排除',
  off: '不在原场景范围内',
}

// 沿用原场景范围时，树上按原范围显示选中态，草稿里的勾选暂不生效；排除子空间属于微调规则，照常生效。
function syncTree() {
  const locked = originalChoice.checked
  const picked = locked ? tree.scope : tree.picked
  const excluded = tree.excluded
  const within = id => {
    const path = tree.path.get(id)
    return path.some(node => picked.has(node)) && !path.some(node => excluded.has(node))
  }
  // 各节点子树里的摆放总数与进入场景的数量；下级任一层有勾选的节点算部分选中。
  const totals = new Map()
  const inside = new Map()
  const partial = new Set()
  let total = 0
  let scoped = 0
  for (const [id, count] of tree.direct) {
    const path = tree.path.get(id)
    total += count
    if (path.some(node => tree.scope.has(node))) scoped += count
    for (const node of path) totals.set(node, (totals.get(node) ?? 0) + count)
    if (!within(id)) continue
    for (const node of path) inside.set(node, (inside.get(node) ?? 0) + count)
  }
  for (const id of picked) for (const node of tree.path.get(id) ?? []) partial.add(node)
  // 搜索时只留命中节点及其上级。
  const shown = new Set()
  if (tree.matches) for (const id of tree.matches) for (const node of tree.path.get(id)) shown.add(node)
  const words = locked ? { ...spaceStateText, ...lockedStateText } : spaceStateText
  for (const item of treeRows) {
    const { id, path, row } = item
    const kind = excluded.has(id) ? 'excluded' : path.some(node => excluded.has(node)) ? 'excluded-inherit'
      : picked.has(id) ? 'on' : path.some(node => picked.has(node)) ? 'on-inherit' : partial.has(id) ? 'mixed' : 'off'
    const out = kind === 'excluded' || kind === 'excluded-inherit'
    const open = tree.expanded.has(id)
    const own = inside.get(id) ?? 0
    const all = totals.get(id) ?? 0
    row.dataset.state = kind
    row.dataset.in = String(own > 0)
    item.caret.dataset.open = String(open)
    item.caret.dataset.leaf = row.dataset.branch === 'false'
    item.caret.setAttribute('aria-expanded', row.dataset.branch === 'true' ? String(open) : 'false')
    item.box.checked = kind === 'on' || kind === 'on-inherit'
    item.box.indeterminate = kind === 'mixed'
    // 沿用原场景范围时，与原范围无关的节点不可点。
    item.box.disabled = !formal?.editable || kind === 'excluded-inherit' || (locked && kind === 'off')
    item.box.setAttribute('aria-label', spacePath(id) + '：' + words[kind])
    if (tree.matches?.has(id)) item.label.innerHTML = highlight(item.name, tree.query) ?? escapeHtml(item.name)
    else item.label.textContent = item.name
    item.badge.hidden = !out && !tree.scope.has(id)
    item.badge.dataset.kind = out ? 'excluded' : 'scope'
    item.badge.textContent = out ? '已排除' : '原场景范围'
    item.count.innerHTML = row.dataset.branch === 'false' ? String(all)
      : own > 0 && own < all ? '<b>' + own + '</b> / ' + all
        : own > 0 ? '<b>' + all + '</b>' : '共 ' + all
    row.hidden = tree.matches ? !shown.has(id) : !item.ancestors.every(node => tree.expanded.has(node))
  }
  const entered = tree.roots.reduce((sum, root) => sum + (inside.get(root.id) ?? 0), 0)
  const excludedNote = count => '<span class="ex">排除 ' + count + ' 个</span>'
  get('container-space-stat').innerHTML = tree.matches && !tree.matches.size ? '没有匹配的空间节点。' : locked
    ? '沿用原场景范围（树上以「原场景范围」标记，' + (excluded.size
      ? '进入场景 <b>' + entered + '</b> / ' + scoped + ' 个摆放 · ' + excludedNote(excluded.size) : '共 <b>' + entered + '</b> 个摆放') + '）'
    : '已选 <b>' + tree.picked.size + '</b> 个节点 · 进入场景 <b>' + entered + '</b> / ' + total + ' 个摆放 · ' + excludedNote(tree.excluded.size)
  renderSpaceChips()
  renderStaleSpaces()
}

// 搜索忽略名称里的下划线和连字符；纯数字的查询还按节点编号匹配。
function searchTree() {
  const query = flatName(spaceSearch.value.trim())
  tree.query = query
  tree.matches = query ? new Set(formal.spaces.filter(space => flatName(space.name).includes(query) ||
    (/^\d+$/.test(query) && String(space.id).includes(query))).map(space => space.id)) : null
  syncTree()
}

// 高亮命中的片段；名称里的下划线和连字符不参与匹配，夹在片段里时一并高亮。
function highlight(name, query) {
  const kept = []
  for (let index = 0; index < name.length; index++) if (!'_-'.includes(name[index])) kept.push([name[index].toLowerCase(), index])
  const at = kept.map(([char]) => char).join('').indexOf(query)
  if (at < 0) return null
  const from = kept[at][1]
  const to = kept[at + query.length - 1][1] + 1
  return escapeHtml(name.slice(0, from)) + '<mark>' + escapeHtml(name.slice(from, to)) + '</mark>' + escapeHtml(name.slice(to))
}

// 未进入场景的节点整枝选入，它下面原先单独勾选的节点并入其中。已进入场景的节点取消时：上级仍会把它带进来的转为排除，否则取消勾选。
// 沿用原场景范围时以原范围为准：原范围内的节点，或含原范围节点的枝，点了记入排除。
function toggleSpace(id) {
  if (tree.excluded.delete(id)) return
  const locked = originalChoice.checked
  const picked = locked ? tree.scope : tree.picked
  const within = node => {
    const path = tree.path.get(node)
    return path.some(item => picked.has(item)) && !path.some(item => tree.excluded.has(item))
  }
  if (locked) {
    if (within(id) || [...picked].some(scope => tree.path.get(scope)?.includes(id))) tree.excluded.add(id)
  } else if (!within(id)) {
    for (const node of tree.picked) if (node !== id && tree.path.get(node)?.includes(id)) tree.picked.delete(node)
    tree.picked.add(id)
  } else if (tree.path.get(id).slice(0, -1).some(within)) tree.excluded.add(id)
  else tree.picked.delete(id)
}

// 树上的改动冒泡成表单的 change：同步保存按钮并重新预览。
const treeChanged = () => spaceChoice.dispatchEvent(new Event('change', { bubbles: true }))

// 沿用原场景范围时不能选入范围外的节点；展开、收起和搜索不受影响。
function syncTreeLock() {
  spaceChoice.dataset.locked = String(originalChoice.checked)
  spaceSearch.disabled = spaceExpand.disabled = spaceCollapse.disabled = !formal?.editable
  syncTree()
}

function toggleBranch(id) {
  if (tree.expanded.has(id)) tree.expanded.delete(id)
  else tree.expanded.add(id)
  syncTree()
}

// 把首个选中或排除的节点滚到树的中部。
function revealTree() {
  const first = treeRows.find(item => !item.row.hidden && ['on', 'excluded'].includes(item.row.dataset.state))
  if (first) spaceChoice.scrollTop = first.row.offsetTop - spaceChoice.clientHeight / 2 + first.row.offsetHeight / 2
}

// 空间标签；目录不可写时不能移除。
function spaceChip(id, text, hint, remove) {
  const chip = document.createElement('span')
  chip.className = 'space-chip'
  chip.dataset.id = id
  chip.append(text)
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = '×'
  button.setAttribute('aria-label', hint + ' ' + text)
  button.disabled = !formal?.editable
  button.onclick = remove
  chip.append(button)
  return chip
}

// 排除的节点在微调规则里列成标签，点 × 恢复。
function renderSpaceChips() {
  const chips = formal.spaces.filter(space => tree.excluded.has(space.id)).map(space => spaceChip(space.id, '⊟ ' + spacePath(space.id), '恢复', () => {
    tree.excluded.delete(space.id)
    treeChanged()
  }))
  spaceExclude.replaceChildren(...(chips.length ? chips : ['无']))
}

function renderStaleSpaces() {
  const stale = [...staleSpaceIds.map(id => ['已选', id, staleSpaceIds]), ...staleExcludedIds.map(id => ['排除', id, staleExcludedIds])]
  const host = get('container-space-stale')
  host.replaceChildren(...(stale.length ? ['已保存的空间节点不在当前目录里：'] : []),
    ...stale.map(([kind, id, ids]) => spaceChip(id, kind + ' 空间 #' + id + '（已不存在）', '移除', () => {
      ids.splice(ids.indexOf(id), 1)
      treeChanged()
    })))
  host.hidden = !stale.length
}

function renderHit({ models, issues }) {
  const total = models.reduce((sum, row) => sum + row.placementCount + (row.legacyCount ?? 0), 0)
  hitSummary.textContent = models.length ? '共 ' + models.length + ' 个模型、' + total + ' 个摆放实例。' : '当前选择没有命中任何模型。'
  hitIssues.replaceChildren(...issues.map(item => {
    const li = document.createElement('li')
    li.textContent = [item.modelId ? '模型 ' + item.modelId : '', item.placementId ? '实例 ' + item.placementId : '', item.message]
      .filter(Boolean).join(' · ')
    return li
  }))
  hitIssues.hidden = !issues.length
}

// 命中的清单由服务端按正式场景同一段解析得出，每次改动后重新预览。
async function refreshPreview() {
  clearTimeout(previewTimer)
  preview?.abort()
  hitIssues.replaceChildren()
  hitIssues.hidden = true
  get('container-hit-retry').hidden = true
  if (!formal?.containers.some(item => item.id === selectedId)) return
  const selection = draft()
  if (selection.spaceIds?.length === 0) {
    hitSummary.textContent = '请选择空间节点。'
    draftValid = false
    updateSpaceSave()
    return
  }
  hitSummary.textContent = '正在解析命中的模型…'
  get('container-hit-retry').hidden = true
  preview = new AbortController()
  const { signal } = preview
  try {
    const result = await request(formalRoute + '/preview', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...selection, ...previewAddress() }), signal })
    if (signal.aborted) return
    draftValid = true
    renderHit(result)
    // 清单里出现的模型随后可以被排除，补进模型列表并保留已选的编号。
    hitModelIds = new Set(result.models.map(row => row.modelId))
    fillModels(draft())
  } catch (error) {
    if (signal.aborted) return
    draftValid = false
    hitSummary.textContent = error.message
    get('container-hit-retry').hidden = false
  }
  updateSpaceSave()
}

const layoutRoute = 'formal-scene/layouts'
const layoutChoice = get('formal-layout')
const grids = [
  ['single', '单格', 1], ['dual-h', '左右双格', 2], ['dual-v', '上下双格', 2],
  ['triple-work', '作业三格', 3], ['quad', '四格', 4],
]
let layouts = []
let slots = []
let tab = 'spaces'
let mounted
let slotRead = 0
const selected = () => formal.containers.find(row => row.id === selectedId)
const currentLayout = () => layouts.find(row => row.id === layoutChoice.value)

function button(text, action) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = 'btn'
  node.dataset.controlKind = 'button'
  node.dataset.variant = 'secondary'
  node.textContent = text
  node.addEventListener('click', action)
  return node
}

function updateLocation() {
  const id = selectedId
  const url = new URL(location.href)
  if (id) url.searchParams.set('container', id)
  else url.searchParams.delete('container')
  const activeTab = requestedTab ?? tab
  if (activeTab && activeTab !== 'spaces') url.searchParams.set('tab', activeTab)
  else url.searchParams.delete('tab')
  history.replaceState(null, '', url)
}

function selectContainer(id) {
  if (id === selectedId) return
  if (!confirmContainerDiscard()) return
  selectedId = id
  requestedTab = undefined
  tab = 'spaces'
  updateLocation()
  render()
}

function renderList() {
  const filter = get('container-filter').value.trim().toLowerCase()
  const rows = formal.containers.filter(row => (row.name + row.id).toLowerCase().includes(filter))
  list.replaceChildren(...rows.map(row => {
    const node = button(row.name, () => selectContainer(row.id))
    const status = document.createElement('small')
    status.textContent = row.enabled ? '启用' : '停用'
    node.append(status)
    node.setAttribute('aria-pressed', String(row.id === selectedId))
    return node
  }))
  if (!rows.length) list.textContent = '没有匹配的容器。'
}

async function dispose(panel) {
  try { await panel?.dispose?.() } catch (error) { feedback('面板清理失败：' + error.message, 'danger') }
}

function unmount() {
  const panel = mounted
  mounted = undefined
  panel?.controller.abort()
  dispose(panel)
  get('plugin-panel').replaceChildren()
}

async function mountSlot(slot, row) {
  const controller = new AbortController()
  const panel = { controller }
  mounted = panel
  // 每次挂载使用独立节点，已卸载插件即使忽略 signal 也无法覆盖新面板。
  const host = document.createElement('div')
  get('plugin-panel').replaceChildren(host)
  try {
    const url = new URL(slot.panelModuleUrl, location.origin)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || !url.pathname.startsWith('/twin/')) {
      throw Error('模块须位于同源 /twin/ 路径下。')
    }
    const module = await import(url.href)
    if (controller.signal.aborted) return
    const cleanup = await (module.mountContainerConfigPanel ?? module.mount)(host, {
      containerId: row.id, containerName: row.name, containerEnabled: row.enabled, editable: formal.editable,
      signal: controller.signal, notifyChanged: async () => {
        if (controller.signal.aborted) return
        feedback('插件绑定已更新。')
        try {
          const [presetResult] = await Promise.all([
            request('formal-scene/environment-presets').catch(() => null),
            loadCatalog('plugin'),
          ])
          if (presetResult?.data) {
            presets = new Map(presetResult.data.map(item => [item.id, item]))
            const current = selected()
            if (current) renderHeader(current)
          }
        } catch { /* 保持当前插槽视图 */ }
      },
    })
    panel.dispose = typeof cleanup === 'function' ? cleanup : cleanup?.dispose?.bind(cleanup)
    panel.isDirty = typeof cleanup === 'function' ? cleanup.isDirty?.bind(cleanup) : cleanup?.isDirty?.bind(cleanup)
    if (controller.signal.aborted) dispose(panel)
  } catch (error) {
    if (!controller.signal.aborted) host.textContent = '无法打开配置面板：' + error.message
  }
}

function renderTabs() {
  const items = [['spaces', '空间与模型'], ['base', '基础与镜头'], ...slots.map(slot => ['plugin/' + slot.id, slot.title])]
  get('tabs').replaceChildren(...items.map(([key, title]) => {
    const node = button(title, () => {
      if (tab === key) return
      if (!confirmDiscard('切换配置页')) return
      requestedTab = undefined
      tab = key
      showTab()
      updateLocation()
    })
    node.setAttribute('aria-pressed', String(tab === key))
    return node
  }))
}

// 目录与插槽列表就绪后，按 URL 的 ?tab= 恢复 Tab（插槽回跳闭环）。
function applyRequestedTab() {
  if (!requestedTab) return
  const known = requestedTab === 'spaces' || requestedTab === 'base' ||
    (requestedTab.startsWith('plugin/') && slots.some(slot => 'plugin/' + slot.id === requestedTab))
  if (!known) {
    if (slots.length) {
      requestedTab = undefined
      updateLocation()
    }
    return
  }
  const next = requestedTab
  requestedTab = undefined
  if (tab !== next) {
    tab = next
    showTab()
  }
  updateLocation()
}

function showTab() {
  unmount()
  const slot = slots.find(item => 'plugin/' + item.id === tab)
  if (!slot && tab.startsWith('plugin/')) {
    tab = 'spaces'
    updateLocation()
  }
  renderTabs()
  formalForm.hidden = hit.hidden = tab !== 'spaces' || !selected()
  get('base-panel').hidden = tab !== 'base'
  get('plugin-panel').hidden = !slot
  if (slot && selected()) void mountSlot(slot, selected())
}

async function refreshSlots() {
  const read = ++slotRead
  try {
    const result = await request('formal-scene/container-slots')
    if (read !== slotRead) return
    const prior = slots.find(item => 'plugin/' + item.id === tab)
    if (JSON.stringify(slots) === JSON.stringify(result.slots)) {
      applyRequestedTab()
      return
    }
    slots = result.slots
    if (prior && !slots.some(item => item.id === prior.id && item.panelModuleUrl === prior.panelModuleUrl)) showTab()
    else renderTabs()
    applyRequestedTab()
  } catch (error) { if (read === slotRead) feedback(error.message, 'danger') }
}

function inputField(host, title, value) {
  const label = document.createElement('label')
  label.className = 'query-field'
  label.textContent = title
  const input = document.createElement('input')
  input.className = 'input'
  input.dataset.controlKind = 'input'
  input.required = true
  input.value = value
  label.append(input)
  host.append(label)
  return input
}

function cameraRow(camera = { name: '', position: [0, 0, 1], target: [0, 0, 0] }) {
  const row = document.createElement('fieldset')
  row.className = 'camera-row'
  const title = inputField(row, '镜头名称', camera.name)
  const position = inputField(row, '位置 X, Y, Z', camera.position.join(', '))
  const target = inputField(row, '目标 X, Y, Z', camera.target.join(', '))
  const vector = input => {
    const parts = input.value.split(/[,，]/).map(s => s.trim())
    if (parts.length !== 3 || parts.some(s => !s || !Number.isFinite(Number(s)))) throw Error('请填写三个有效坐标。')
    return parts.map(Number)
  }
  row.readCamera = () => ({ ...camera, name: title.value.trim(), position: vector(position), target: vector(target) })
  row.append(button('移除镜头', () => row.remove()))
  get('cameras').append(row)
}

function layoutSlots() {
  const prior = layoutBase
  const current = [...get('layout-slots').querySelectorAll('select')].map(select => select.value)
  const custom = get('grid').value === 'custom'
  const count = custom ? (prior?.slots.length ?? 0) : grids.find(([key]) => key === get('grid').value)?.[2] ?? 0
  const choices = formal.containers.filter(row => row.enabled)
  get('layout-slots').replaceChildren(...Array.from({ length: count }, (_, index) => {
    const label = document.createElement('label')
    label.className = 'query-field'
    label.textContent = '第 ' + (index + 1) + ' 格'
    const select = document.createElement('select')
    select.className = 'select'
    select.dataset.controlKind = 'input'
    select.required = true
    // 切换栅格时尽量保留表单里已选的容器，没有时回落到已保存布局的槽位。
    const wanted = current[index] ?? prior?.slots[index]?.containerId
    fillOptions(select, choices, choices.some(item => item.id === wanted) ? wanted : undefined)
    label.append(select)
    return label
  }))
}

function gridChoices(layout) {
  const items = grids.map(([id, name]) => ({ id, name }))
  // 保存过的自定义栅格不能被下拉框回落成单格。
  if (layout?.gridTemplate === 'custom' && !grids.some(([id]) => id === 'custom')) {
    items.push({ id: 'custom', name: '自定义栅格（custom）' })
  }
  return items
}

function renderLayout() {
  const layout = currentLayout()
  layoutBase = layout
  get('layout-name').value = layout?.name ?? ''
  fillOptions(get('grid'), gridChoices(layout), layout?.gridTemplate)
  get('grid').disabled = Boolean(layout?.builtin && layout.gridTemplate !== 'custom')
  get('open-layout').hidden = !layout
  if (layout) get('open-layout').href = '/twin/scene?layout=' + encodeURIComponent(layout.id)
  get('remove-layout').hidden = !layout || layout.builtin
  layoutSlots()
  layoutSnapshot = layoutDraftState()
}

function previewAddress() {
  return previewSlot.value ? JSON.parse(previewSlot.value) : {}
}

function subjectLabel(subject) {
  if (!subject) return '无主题限定'
  return subject.kind === 'segment' ? '分段 #' + subject.id : '构件 #' + subject.id
}

function renderOriginalScope(row) {
  const address = previewAddress()
  const subject = layouts.find(layout => layout.id === address.layout)?.slots.find(slot => slot.id === address.slot)?.initial.subject
  const scopeIds = subject?.kind === 'segment' ? [Number(subject.id)] : row.sourceSpaceIds
  const scope = scopeIds.map(spacePath)
  if (subject?.kind === 'component') scope.push(subjectLabel(subject))
  get('container-space-current').textContent = scope.length ? '原场景范围：' + scope.join('；') : '原场景未配置可选空间节点。'
  tree.scope = new Set(scopeIds)
  syncTree()
}

function renderHeader(row) {
  headerBase = row
  const choices = layouts.flatMap(layout => layout.slots.filter(slot => slot.containerId === row.id)
    .map(slot => ({ id: JSON.stringify({ layout: layout.id, slot: slot.id }),
      name: [layout.name, slot.name, subjectLabel(slot.initial.subject)].join(' · ') })))
  const previous = previewSlot.value
  fillOptions(previewSlot, choices, choices.some(choice => choice.id === previous) ? previous : undefined)
  get('preview-slot-field').hidden = !choices.length
  renderOriginalScope(row)
  get('formal-container-name').textContent = row.name
  get('formal-container-open').hidden = !row.href
  if (row.href) get('formal-container-open').href = row.href
  get('formal-container-preset').textContent = presets.find(preset => preset.id === row.presetId)?.name
    ?? (row.presetId ? '已绑定预设' : '无预设')
  get('template-kind').textContent = row.templateKind
  get('base-status').textContent = row.enabled ? '启用' : '停用'
  get('toggle').textContent = row.enabled ? '停用' : '启用'
  const holders = layouts.filter(layout => layout.slots.some(slot => slot.containerId === row.id))
  const layoutList = get('formal-container-layouts')
  layoutList.replaceChildren()
  if (holders.length) {
    layoutList.append('引用此容器的布局：')
    holders.forEach((layout, index) => {
      if (index) layoutList.append('、')
      const link = button(layout.name, () => {
        if (!confirmLayoutDiscard('切换引用布局')) return
        layoutChoice.value = layout.id
        renderLayout()
      })
      link.dataset.layoutId = layout.id
      layoutList.append(link)
    })
  } else layoutList.textContent = '暂无布局引用此容器。'
}

function renderCameras(row) {
  cameraBase = row
  get('cameras').replaceChildren()
  row.cameras.forEach(cameraRow)
  cameraSnapshot = cameraDraftState()
}

function render() {
  const row = selected()
  get('details').hidden = !row
  renderList()
  if (row) {
    renderHeader(row)
    formalFields(row)
    renderCameras(row)
  }
  showTab()
  applyRequestedTab()
  void refreshPreview()
}

async function loadCatalog(section, savedId) {
  const previous = formal && selected()
  const layoutId = section === 'layout' ? savedId : layoutChoice.value
  const [containers, directory] = await Promise.all([request(formalRoute), request(layoutRoute)])
  formal = containers
  layouts = directory.layouts
  spaceNodes = new Map(formal.spaces.map(row => [row.id, row]))
  if (section === 'create') selectedId = savedId
  if (!selected()) selectedId = formal.containers[0]?.id
  const row = selected()
  // 空字符串是“新建布局”草稿；初始化或删除布局后才回落到第一个条目。
  const keepChoice = (section && layoutId === '') || layouts.some(layout => layout.id === layoutId)
  fillOptions(layoutChoice, [...layouts, { id: '', name: '＋ 新建布局' }], keepChoice ? layoutId : undefined)
  if (section !== 'layout' && keepChoice) {
    const enabled = formal.containers.filter(item => item.enabled)
    for (const select of get('layout-slots').querySelectorAll('select')) fillOptions(select, enabled, select.value)
  } else renderLayout()
  if (!previous || !row || previous.id !== row.id || previous.generation !== row.generation) {
    tab = 'spaces'
    updateLocation()
    render()
    return
  }
  updateLocation()
  renderHeader(row)
  renderList()
  if (section === 'camera') renderCameras(row)
  // 容器属性、镜头和空间写入均会推进容器修订。自己的写入后，先核对
  // 相邻表单所依据的字段；其他操作者改过这些字段时，保留原修订让服务器检测冲突。
  if (section === 'spaces') formalFields(row, true)
  if ((section === 'container' || section === 'spaces') && JSON.stringify(cameraBase.cameras) === JSON.stringify(row.cameras)) {
    cameraBase = row
  }
  if ((section === 'container' || section === 'camera') && JSON.stringify(spaceBase.selection) === JSON.stringify(row.assetSelection)) {
    spaceBase.revision = formal.revision
  }
  // 布局换绑会改变原场景范围。使用当前表单草稿重算命中清单。
  void refreshPreview()
  if (tab.startsWith('plugin/') && (previous.name !== row.name || previous.enabled !== row.enabled)) showTab()
}

const write = (path, method, value) => request(path, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
})
const byId = (path, id) => path + '?' + new URLSearchParams({ id })
async function save(action, message, section = 'container') {
  if (busy) return
  const workspace = document.querySelector('.settings')
  workspace.inert = busy = true
  try {
    const savedId = await action()
    // false 表示用户在二次确认里取消，静默返回。
    if (savedId === false) return
    await loadCatalog(section, savedId)
    feedback(message)
  } catch (error) { feedback(error.message, 'danger') }
  finally { workspace.inert = busy = false }
}

// 场景容器与会话大屏共用同一条广播频道；字符串载荷保持旧格式，对象载荷标明变更对象。
function broadcast(payload) {
  if (typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel(formalSpaceChannel)
  channel.postMessage(payload)
  channel.close()
}

function submit(id, action, message, section) {
  get(id).addEventListener('submit', event => {
    event.preventDefault()
    void save(action, message, section)
  })
}

function promptUser(title, message, initial) {
  const dialog = get('confirm-dialog')
  const input = get('prompt-name')
  get('prompt-title').textContent = title
  get('prompt-body').textContent = message
  input.parentElement.hidden = initial === undefined
  input.required = initial !== undefined
  input.value = initial ?? ''
  dialog.returnValue = ''
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm' ? input.value.trim() : null), { once: true })
    dialog.showModal()
  })
}

const updateContainer = (base, value) => write(byId(formalRoute, base.id), 'PATCH', { ...value, expectRevision: base.revision })
submit('create-container', async () => {
  const result = await write(formalRoute, 'POST', { name: get('create-name').value.trim() })
  get('create-name').value = get('container-filter').value = ''
  get('create-container').closest('details').open = false
  return result.id
}, '已创建容器。', 'create')
get('rename').onclick = async () => {
  const base = headerBase
  const name = await promptUser('容器改名', '', base.name)
  if (name) void save(async () => {
    await updateContainer(base, { name })
    broadcast({ type: 'container', containerId: base.id })
  }, '已更新容器名称。')
}
get('toggle').onclick = () => {
  const row = headerBase
  if (!row) return
  if (row.enabled) {
    const holders = layouts.filter(layout => layout.slots.some(slot => slot.containerId === row.id)).map(layout => layout.name)
    const message = holders.length
      ? `停用容器「${row.name}」？布局「${holders.join('、')}」正在引用它；请先在布局中更换这些槽位，否则服务端会拒绝本次停用。`
      : `停用容器「${row.name}」？停用后其页面与大屏能力立即下线。`
    if (!confirm(message)) return
  }
  void save(async () => {
    await updateContainer(row, { enabled: !row.enabled })
    broadcast({ type: 'container', containerId: row.id })
  }, '已更新容器状态。')
}
get('remove').onclick = async () => {
  const row = headerBase
  if (await promptUser('删除容器', '确认删除「' + row.name + '」？') === null) return
  const remove = confirm => write(byId(formalRoute, row.id), 'DELETE', { expectRevision: row.revision, confirm })
  await save(async () => {
    const result = await remove(false)
    if (result.requiresConfirmation) {
      const summary = result.bindings.map(binding => binding.title + ' · ' + binding.summary).join('\n')
      if (await promptUser('解除绑定并删除', summary) === null) return false
      await remove(true)
    }
  }, '已删除容器。')
}
get('container-filter').oninput = renderList
layoutChoice.onchange = () => {
  if (!confirmLayoutDiscard('切换布局')) {
    layoutChoice.value = layoutBase?.id ?? ''
    return
  }
  renderLayout()
}
get('grid').onchange = layoutSlots
get('container-hit-retry').onclick = () => { void refreshPreview() }
submit('layout-editor', async () => {
  const prior = layoutBase
  const slots = [...get('layout-slots').querySelectorAll('select')].map(select => ({ containerId: select.value }))
  const result = await write(prior ? byId(layoutRoute, prior.id) : layoutRoute, prior ? 'PUT' : 'POST', {
    name: get('layout-name').value.trim(), gridTemplate: get('grid').value, slots, expectRevision: prior?.revision,
  })
  broadcast({ type: 'layout', layoutId: result.id })
  return result.id
}, '已保存布局。', 'layout')
get('remove-layout').onclick = async () => {
  const prior = layoutBase
  if (await promptUser('删除布局', '确认删除「' + prior.name + '」？') !== null) {
    void save(async () => {
      await write(byId(layoutRoute, prior.id), 'DELETE', { expectRevision: prior.revision })
      broadcast({ type: 'layout', layoutId: prior.id })
    }, '已删除布局。', 'layout')
  }
}
get('add-camera').onclick = () => cameraRow()
submit('camera-form', async () => {
  await updateContainer(cameraBase, { cameras: [...get('cameras').children].map(row => row.readCamera()) })
  broadcast({ type: 'container', containerId: cameraBase.id })
}, '已保存镜头预设。', 'camera')
formalForm.addEventListener('change', event => {
  clearTimeout(previewTimer)
  preview?.abort()
  draftValid = false
  syncSpaceField()
  if (event.target === previewSlot) {
    renderOriginalScope(selected())
    void refreshPreview()
  } else previewTimer = setTimeout(refreshPreview, 200)
})
// 枝节点点行展开或收起，点复选框才改选择；叶子整行可点。
spaceChoice.addEventListener('click', event => {
  const row = event.target.closest('.space-row')
  if (!row) return
  const box = row.querySelector('.space-box')
  if (event.target !== box && row.dataset.branch === 'true') return toggleBranch(Number(row.dataset.id))
  if (box.disabled) return
  toggleSpace(Number(row.dataset.id))
  treeChanged()
})
let searchTimer
spaceSearch.addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(searchTree, 120)
})
// 搜索只影响树的显示：回车不提交表单，改动也不触发表单的重新预览。
spaceSearch.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault() })
spaceSearch.addEventListener('change', event => event.stopPropagation())
spaceExpand.onclick = () => {
  for (const item of treeRows) if (item.row.dataset.branch === 'true') tree.expanded.add(item.id)
  syncTree()
}
spaceCollapse.onclick = () => {
  tree.expanded = new Set(tree.roots.map(root => root.id))
  syncTree()
}
// 勾选沿用后展开原场景范围，并把它的节点滚到视野中部。
originalChoice.addEventListener('change', () => {
  if (!originalChoice.checked) return
  for (const id of tree.scope) for (const node of tree.path.get(id) ?? []) tree.expanded.add(node)
  syncTree()
  revealTree()
})
submit('formal-container-form', async () => {
  const selection = draft()
  await write(formalRoute, 'POST', { ...selection, expectRevision: spaceBase.revision })
  broadcast(selection.id)
}, '已保存空间绑定。可打开对应正式场景查看。', 'spaces')

try {
  presets = (await request('formal-scene/environment-presets').catch(() => ({ presets: [] }))).presets
  await loadCatalog()
  document.querySelector('.settings').hidden = false
  feedback('')
  await refreshSlots()
  window.addEventListener('focus', refreshSlots)
  const poll = () => setInterval(() => { if (!document.hidden) void refreshSlots() }, 15000)
  let timer = poll()
  window.addEventListener('pagehide', () => {
    clearInterval(timer)
    ++slotRead
    unmount()
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      showTab()
      void refreshSlots()
      timer = poll()
    }
  })
} catch (error) { feedback(error.message, 'danger') }
