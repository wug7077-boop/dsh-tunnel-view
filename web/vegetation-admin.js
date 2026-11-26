// Issue #11: layout derived from the registered legacy-editor-review Open Design prototype.
const $ = id => document.getElementById(id)
const editor = window.vegEditor
const API = '/twin/api/vegetation/admin'
const storageKey = 'vegetation-admin-drafts-v1'
const clone = structuredClone
let catalog, vocabulary, active, blank, targets = [], previews = [], previewGeneration = 0, probeAbort, writing = false
let drafts = new Map(), bases = new Map()
let targetFilter = () => true, showAssetCandidates = false, restrictBindingActions = false
try {
  const saved = JSON.parse(localStorage.getItem(storageKey) || sessionStorage.getItem(storageKey) || '{}')
  drafts = new Map(saved.drafts || [])
  bases = new Map(saved.bases || [])
} catch { /* a damaged local draft cannot prevent the editor from opening */ }
const persist = () => {
  try { localStorage.setItem(storageKey, JSON.stringify({ drafts: [...drafts], bases: [...bases] })) }
  catch { $('dirty').textContent += ' · 无法在浏览器保存草稿' }
}
const element = (tag, text, className) => {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}
const rows = () => catalog.presets
const refs = id => targets.filter(x => x.mesh.presetId === id)
const current = () => drafts.get(active)
const base = () => bases.get(active)
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const changed = () => !equal(current(), base())
const target = x => ({ modelId: x.model.modelId, versionId: x.model.versionId, sha256: x.model.sha256, gltfNodeIndex: x.mesh.gltfNodeIndex, gltfMeshIndex: x.mesh.gltfMeshIndex, primitiveIndex: x.mesh.primitiveIndex })
const label = x => `${x.model.modelName} · ${x.model.version} · ${x.mesh.name} · ${x.mesh.gltfNodeIndex}/${x.mesh.gltfMeshIndex}/${x.mesh.primitiveIndex}`
const targetKey = x => JSON.stringify(target(x))
const visibleTargets = () => targets.filter(targetFilter)
const selectedBindingTarget = () => visibleTargets().find(x => targetKey(x) === $('allTargets').value)
const bindingLabel = x => {
  const id = x.mesh.presetId
  if (id == null) return '未绑定'
  const preset = rows().find(row => row.id === id)
  return `已绑定：${preset ? preset.name : '未知预设'}（${id}）`
}
function updateBindingControls() {
  const selection = selectedBindingTarget()
  $('bind').disabled = !selection || !rows().some(row => row.id === active)
  $('unbind').disabled = !selection || selection.mesh.presetId == null
  for (const button of $('refs').querySelectorAll('[data-target-key]')) button.disabled = restrictBindingActions && (!selection || button.dataset.targetKey !== targetKey(selection))
}
function select(id) {
  disposePreview()
  active = id
  const row = rows().find(x => x.id === id)
  if (!drafts.has(id) || !bases.has(id)) {
    const value = row ? { name: row.name, config: clone(row.config) } : clone(blank)
    drafts.set(id, value)
    bases.set(id, clone(value))
  }
  persist()
  render()
}
// Apply only edits made to the displayed normalized form, retaining sparse and unknown raw fields.
function applyChanges(raw, before, after) {
  if (equal(before, after)) return raw
  if (Array.isArray(before) && Array.isArray(after)) {
    const original = Array.isArray(raw) ? raw : []
    if (before.length === after.length) return after.map((value, i) => applyChanges(original[i], before[i], value))
    return after.map(value => {
      const index = before.indexOf(value)
      return index < 0 ? clone(value) : original[index]
    })
  }
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) || Array.isArray(after)) return clone(after)
  const result = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  for (const key of Object.keys(after)) if (!equal(before[key], after[key])) result[key] = applyChanges(result[key], before[key], after[key])
  return result
}
function revertPath(record, baseline, path) {
  if (path === 'presetName') return { ...record, name: baseline.name }
  const result = clone(record)
  // Schema keys inside controls/lod are literal, including "paramOverrides.downAngle.1".
  const knob = /^(trees\.(?:speciesMix\.\d+\.)?(?:controls|lod))\.(.+)$/u.exec(path)
  const keys = knob ? [...knob[1].split('.'), knob[2]] : path.split('.')
  let dest = result.config, source = baseline.config
  for (const key of keys.slice(0, -1)) {
    if (dest == null) return result
    source = source?.[key]
    dest = dest[key]
  }
  const key = keys.at(-1)
  if (dest == null) return result
  if (source != null && Object.hasOwn(source, key)) dest[key] = clone(source[key])
  else if (Array.isArray(dest)) dest.splice(Number(key), 1)
  else delete dest[key]
  return result
}
function status() {
  $('dirty').textContent = changed() ? '草稿 · 未保存' : active === 'new' ? '新建草稿 · 尚未保存' : '已保存'
  persist()
}
function list() {
  $('presets').replaceChildren(); $('pick').replaceChildren()
  for (const p of rows()) {
    const count = refs(p.id).length
    if (!p.name.toLowerCase().includes($('search').value.toLowerCase()) || ($('unbound').checked && count)) continue
    const button = element('button', null, 'preset')
    button.append(element('strong', p.name), element('small', `${p.config.enabled ? '已启用' : '已停用'} · ${count} 个绑定面`))
    if (active === p.id) button.setAttribute('aria-current', 'true')
    button.onclick = () => select(p.id)
    $('presets').append(button)
    const option = element('option', p.name); option.value = String(p.id); option.selected = active === p.id
    $('pick').append(option)
  }
}
function renderEditor() {
  const raw = current(), prepared = { ...raw, config: editor.prepare(raw.config) }
  editor.draw($('fields'), String(active), prepared, updated => {
    const config = applyChanges(raw.config, prepared.config, updated.config)
    const before = prepared.config.trees, after = updated.config.trees
    // Legacy records can omit these groups. A first edit must send a complete range
    // to the validator, including the default endpoints that the editor showed.
    if (!equal(before.rings, after.rings)) config.trees.rings = clone(after.rings)
    if (!equal(before.farCard.farFade, after.farCard.farFade)) config.trees.farCard.farFade = clone(after.farCard.farFade)
    drafts.set(active, { name: updated.name, config })
    status(); renderEditor()
  })
}
function render() {
  if (!current()) return
  list(); status()
  const p = rows().find(x => x.id === active)
  $('title').textContent = p?.name || '新建空白预设'
  $('kind').textContent = p ? `${p.config.enabled ? '已启用' : '已停用'} · ${refs(active).length} 个绑定面` : '未保存'
  renderEditor()
  const selectedTarget = $('allTargets').value
  $('refs').replaceChildren(); $('targets').replaceChildren()
  refs(active).forEach(x => {
    const box = element('div', null, 'ref'); box.append(element('strong', label(x)))
    const button = element('button', '复制预设并改绑此面'); button.dataset.targetKey = targetKey(x)
    button.onclick = () => {
      const name = prompt('新预设名称', current().name + ' 副本')
      if (name && validDraft({ name, config: current().config })) mutate({ operation: 'fork-and-bind', target: target(x), presetId: active, name, config: current().config }, true)
    }
    box.append(button); $('refs').append(box)
    const option = element('option', label(x)); option.value = String(targets.indexOf(x)); $('targets').append(option)
  })
  $('allTargets').replaceChildren()
  const placeholder = element('option', '请选择具体模型面'); placeholder.value = ''
  $('allTargets').append(placeholder)
  $('assetCandidates').replaceChildren()
  if (showAssetCandidates) $('assetCandidates').append(element('p', '此资产行包含以下模型面，请选择具体 primitive：', 'hint'))
  for (const x of visibleTargets()) {
    const description = `${label(x)} · ${bindingLabel(x)}`
    const option = element('option', description); option.value = targetKey(x); $('allTargets').append(option)
    if (showAssetCandidates) $('assetCandidates').append(element('p', description, 'hint'))
  }
  $('allTargets').value = [...$('allTargets').options].some(o => o.value === selectedTarget) ? selectedTarget : ''
  $('openPreview').disabled = !refs(active).length
  $('delete').disabled = !p || refs(active).length > 0
  updateBindingControls()
}
function notice(title, lines, action, actionLabel = '确认') {
  $('noticeTitle').textContent = title
  $('noticeBody').replaceChildren(...lines.map(line => element('p', line, 'hint')))
  $('apply').hidden = !action; $('apply').textContent = actionLabel
  $('apply').onclick = () => { $('notice').close(); action?.() }
  $('notice').showModal()
}
function surfaceDefinitions() {
  const combined = new Map()
  for (const entry of [...(vocabulary.shaders || []), ...(catalog.surfacePresets || [])]) combined.set(entry.id, entry)
  return [...combined.values()]
}
async function refreshCatalog() {
  const response = await fetch(API)
  if (!response.ok) throw Error(`无法读取植被目录（HTTP ${response.status}）`)
  catalog = await response.json()
  targets = catalog.models.flatMap(model => model.meshes.map(mesh => ({ model, mesh })))
  editor.configure(vocabulary, surfaceDefinitions())
}
async function load() {
  const response = await fetch('/twin/api/vegetation/vocabulary')
  if (!response.ok) throw Error(`无法读取植被词表（HTTP ${response.status}）`)
  vocabulary = await response.json()
  blank = { name: '', config: clone(vocabulary.defaultConfig || editor.initial()) }
  await refreshCatalog()
}
async function mutate(body, switchToNew = false) {
  if (writing) return
  writing = true
  document.querySelector('.layout').inert = true
  try {
    const response = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, expectRevision: catalog.revision }) })
    const result = await response.json()
    if (!response.ok) {
      if (response.status === 409) {
        await refreshCatalog(); render()
        notice('修订冲突', [result.message, '服务器目录已刷新，草稿和原始基线均已保留。请检查变更后再次保存。'])
        return
      }
      throw Error(result.message || `HTTP ${response.status}`)
    }
    const previous = active
    await refreshCatalog()
    if (['update', 'create', 'delete'].includes(body.operation)) { drafts.delete(previous); bases.delete(previous) }
    select(switchToNew || body.operation === 'create' ? result.presetId : body.operation === 'delete' ? (rows()[0]?.id ?? 'new') : previous)
  } catch (error) { notice('操作失败', [error.message, '草稿已保留。']) }
  finally { writing = false; document.querySelector('.layout').inert = false }
}
function disposePreview() {
  previewGeneration++
  for (const preview of previews) preview.dispose()
  previews = []
  $('savedCanvas').replaceChildren(); $('draftCanvas').replaceChildren()
}
function replaceNew(value) {
  if (drafts.has('new') && !equal(drafts.get('new'), bases.get('new')) && !confirm('替换现有未保存的新建草稿？')) return
  drafts.set('new', clone(value)); bases.set('new', clone(blank)); select('new')
}
$('search').oninput = list; $('unbound').onchange = list
$('pick').onchange = () => { const p = rows().find(x => String(x.id) === $('pick').value); if (p) select(p.id) }
$('create').onclick = () => replaceNew(blank)
$('copy').onclick = () => { const copy = clone(current()); copy.name = (copy.name || '未命名') + ' 副本'; replaceNew(copy) }
$('undo').onclick = () => { if (confirm('撤销当前草稿的所有修改？')) { drafts.set(active, clone(base())); render() } }
function showChanges() {
  const changes = editor.diff(current(), base())
  $('noticeTitle').textContent = '草稿变更'
  $('noticeBody').replaceChildren()
  if (!changes.length) $('noticeBody').append(element('p', '当前没有变更。', 'hint'))
  for (const change of changes) {
    const item = element('div', null, 'change-item')
    item.append(element('span', `${change.label}：${JSON.stringify(change.before) ?? '未设置'} → ${JSON.stringify(change.after) ?? '未设置'}`))
    const button = element('button', '撤销此项'); button.dataset.path = change.path
    button.onclick = () => { drafts.set(active, revertPath(current(), base(), change.path)); render(); showChanges() }
    item.append(button); $('noticeBody').append(item)
  }
  $('apply').hidden = true
  if (!$('notice').open) $('notice').showModal()
}
$('summary').onclick = showChanges
function validDraft(value) {
  const error = editor.validate(value)
  if (error) notice('检查输入', [error])
  return !error
}
$('save').onclick = () => {
  const value = current()
  if (!validDraft(value)) return
  const saved = rows().find(x => x.id === active)
  if (active !== 'new' && !saved) return notice('预设已删除', ['服务器中已找不到此预设。草稿仍保留，可复制草稿后另存。'])
  const diverged = saved && !equal({ name: saved.name, config: saved.config }, base())
  const lines = [`此修改将影响 ${refs(active).length} 个绑定面。`, ...refs(active).map(label)]
  if (diverged) lines.unshift('服务器版本自草稿建立以来已变化。继续将用当前草稿覆盖最新共享预设。')
  notice(diverged ? '确认覆盖最新版本' : active === 'new' ? '保存新预设' : '保存共享预设', lines,
    () => mutate({ operation: active === 'new' ? 'create' : 'update', ...(active === 'new' ? {} : { presetId: active }), ...value }), diverged ? '覆盖最新版本' : '确认保存')
}
$('delete').onclick = () => notice('删除预设', [current().name], () => mutate({ operation: 'delete', presetId: active }))
$('allTargets').onchange = updateBindingControls
$('bind').onclick = () => { const x = selectedBindingTarget(); if (x && active !== 'new') mutate({ operation: 'bind', target: target(x), presetId: active }) }
$('unbind').onclick = () => { const x = selectedBindingTarget(); if (x && x.mesh.presetId != null) mutate({ operation: 'bind', target: target(x), presetId: null }) }
$('dismiss').onclick = () => $('notice').close()
$('admin-menu-toggle').onclick = () => document.body.toggleAttribute('data-menu-open')
$('templates').onclick = async () => {
  $('templatesDialog').showModal(); $('templateList').textContent = '正在读取已保存配置…'
  try {
    await refreshCatalog(); render(); $('templateList').replaceChildren()
    if (!rows().length) $('templateList').textContent = '暂无模板。'
    for (const p of rows()) {
      const item = element('div', null, 'template-item')
      item.append(element('strong', p.name), element('span', ` · ${refs(p.id).length} 个绑定面`))
      const copy = element('button', '复制已保存模板')
      copy.onclick = () => { $('templatesDialog').close(); replaceNew({ name: p.name + ' 副本', config: clone(p.config) }) }
      item.append(copy); $('templateList').append(item)
    }
  } catch (error) { $('templateList').textContent = error.message }
}
$('closeTemplates').onclick = () => $('templatesDialog').close()
$('resources').onclick = async () => {
  probeAbort?.abort(); probeAbort = new AbortController()
  const signal = probeAbort.signal, items = editor.resources(current().config)
  $('resourcesDialog').showModal(); $('resourcesList').replaceChildren()
  const root = catalog.renderer?.textureRoot
  if (!root) { $('resourcesStatus').textContent = '渲染器不可用，无法检测资源；仍可编辑和保存。'; return }
  let baseUrl
  try { baseUrl = new URL(root.endsWith('/') ? root : root + '/', location.origin); if (baseUrl.origin !== location.origin) throw Error() }
  catch { $('resourcesStatus').textContent = '渲染器资源地址无效。'; return }
  $('resourcesStatus').textContent = `正在检测 ${items.length} 项资源…`
  const list = items.map(item => { const node = element('div', null, 'resource-item'); node.append(element('strong', `${item.owner} · ${item.required ? '必需' : '可选'} · 检测中`), element('small', item.path)); $('resourcesList').append(node); return node })
  let next = 0, missing = 0
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (next < items.length && !signal.aborted) {
      const i = next++, item = items[i]
      let ok = false
      try { ok = (await fetch(new URL(item.path, baseUrl), { method: 'HEAD', signal })).ok } catch { /* reported below */ }
      if (signal.aborted) return
      if (!ok && item.required) missing++
      list[i].firstChild.textContent = `${item.owner} · ${item.required ? '必需' : '可选'} · ${ok ? '已就位' : '不可用'}`
    }
  }))
  if (!signal.aborted) $('resourcesStatus').textContent = `检测完成：${items.length} 项，${missing} 项必需资源不可用。`
}
$('closeResources').onclick = () => { probeAbort?.abort(); $('resourcesDialog').close() }
$('resourcesDialog').addEventListener('cancel', () => probeAbort?.abort())
document.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => {
  if (button.dataset.tab !== 'preview') disposePreview()
  document.querySelectorAll('[data-tab]').forEach(x => { x.setAttribute('aria-pressed', String(x === button)); $(x.dataset.tab).hidden = x !== button })
})
$('openPreview').onclick = async () => {
  const x = targets[Number($('targets').value)], p = rows().find(row => row.id === active)
  if (!x || !p) return
  disposePreview()
  const generation = previewGeneration
  $('savedStatus').textContent = $('draftStatus').textContent = '正在加载预览…'
  try {
    const { createVegetationPreview } = await import('/twin/vegetation-config/preview.js')
    if (generation !== previewGeneration) return
    const model = { modelId: x.model.modelId, versionId: x.model.versionId, sha256: x.model.sha256, glbUrl: x.model.glbUrl }
    const binding = { meshNodeId: x.mesh.meshNodeId, gltfNodeIndex: x.mesh.gltfNodeIndex, gltfMeshIndex: x.mesh.gltfMeshIndex, primitiveIndex: x.mesh.primitiveIndex }
    const snapshots = [['saved', clone(p.config)], ['draft', clone(current().config)]]
    await Promise.all(snapshots.map(async ([source, config]) => {
      const controller = createVegetationPreview({ container: $(source + 'Canvas'), onStatus: status => {
        if (generation !== previewGeneration) return
        const details = [`${status.phase} · ${source === 'saved' ? '已保存' : '草稿'} · 待处理 ${status.pending ?? 0}`]
        if (status.error) details.push(typeof status.error === 'string' ? status.error : JSON.stringify(status.error))
        for (const [key, label] of [['slots', '树位'], ['tiers', '层级'], ['firstDrawMs', '首绘毫秒'], ['resources', '资源'], ['surface', '地表']]) {
          if (status[key] != null) details.push(`${label} ${JSON.stringify(status[key])}`)
        }
        $(source + 'Status').textContent = details.join(' · ')
      } })
      previews.push(controller)
      await controller.update({ renderer: catalog.renderer, model, binding, presetId: p.id, surfacePreset: surfaceDefinitions().find(s => s.id === config.surface?.presetId) || null, config, source, camera: $('camera').value })
    }))
  } catch (error) { if (generation === previewGeneration) $('savedStatus').textContent = $('draftStatus').textContent = error.message }
}
$('camera').onchange = () => previews.forEach(preview => preview.setCamera($('camera').value))
$('targets').onchange = disposePreview
window.addEventListener('beforeunload', event => { if ([...drafts.keys()].some(key => !equal(drafts.get(key), bases.get(key)))) { event.preventDefault(); event.returnValue = '' } })
window.addEventListener('pagehide', () => { probeAbort?.abort(); disposePreview() })
try {
  await load()
  const q = new URLSearchParams(location.search)
  const indexKeys = ['gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex']
  const hasIdentity = q.has('modelId') || q.has('versionId') || q.has('assetMeshId') || indexKeys.some(key => q.has(key)) || q.has('sha256')
  const hasIndices = indexKeys.every(key => q.has(key))
  const partialIndices = indexKeys.some(key => q.has(key)) && !hasIndices
  const matchesScope = x => String(x.model.modelId) === q.get('modelId') && String(x.model.versionId) === q.get('versionId') && (!q.has('sha256') || x.model.sha256 === q.get('sha256')) && (!q.has('assetMeshId') || String(x.mesh.assetMeshId) === q.get('assetMeshId'))
  const candidates = hasIdentity && !partialIndices ? targets.filter(matchesScope) : []
  const precise = hasIndices ? candidates.filter(x => indexKeys.every(key => String(x.mesh[key]) === q.get(key))) : []
  const valid = hasIdentity && q.has('modelId') && q.has('versionId') && !partialIndices && (hasIndices ? precise.length === 1 : q.has('assetMeshId') && candidates.length > 0)
  const match = valid ? (hasIndices ? precise[0] : candidates.length === 1 ? candidates[0] : null) : null
  if (hasIdentity) {
    targetFilter = valid ? (q.has('assetMeshId') ? matchesScope : () => true) : () => false
    showAssetCandidates = valid && q.has('assetMeshId')
    restrictBindingActions = q.has('assetMeshId') || !valid
  }
  select(match?.mesh.presetId ?? rows()[0]?.id ?? 'new')
  if (valid) {
    if (match) $('allTargets').value = targetKey(match)
    updateBindingControls()
    document.querySelector('[data-tab="bindings"]').click()
  } else if (hasIdentity) notice('模型面未匹配', ['模型版本、资产行、SHA 或 primitive 身份与当前目录不一致，请从资产入口重新选择。'])
} catch (error) { document.querySelector('[data-od-state="error"]').hidden = false; document.querySelector('[data-od-state="error"]').textContent = error.message }
