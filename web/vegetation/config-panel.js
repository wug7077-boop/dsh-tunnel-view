import { vegEditor as editor, disposeVegetationEditor } from '/twin/vegetation-config/vegetation-editor.js'
import { client, announce } from '../plugin-instance-panels.js'
import markup from './panel.html'
import panelStyle from '../vegetation-admin-panels.css'
import layoutStyle from '../vegetation-admin-vegetation.css'
import style from './workspace.css'

export async function mountPluginConfigPanel(containerHost, { signal: parentSignal }) {
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  const host = document.createElement('section')
  host.className = 'veg-workspace'
  host.inert = true
  containerHost.replaceChildren(host)
  const workspace = document.createElement('div')
  workspace.className = 'dsh'
  workspace.innerHTML = markup
  host.append(workspace)
  const sheet = document.createElement('style')
  sheet.textContent = '@scope (.veg-workspace) {' + panelStyle + layoutStyle + '}' + style
  host.prepend(sheet)
  const $ = id => host.querySelector('#' + id)
  const write = client('vegetation')
  let generation = 0, templateRead, displayed
  const q = new URLSearchParams(location.search)
  const indexKeys = ['gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex']
  const modelKeys = ['assetSource', 'modelId', 'versionId', 'sha256']
  let instance = q.get('instance') || 'default', container = q.get('container') || ''
  const instancePath = (id = instance) => '/instances/' + encodeURIComponent(id)
  const clone = structuredClone
  let catalog, vocabulary, active, blank, targets = [], previews = [], previewGeneration = 0, probeAbort, writing = false
  let targetFilter = () => true, showAssetCandidates = false, restrictBindingActions = false
  const selectedBatchKeys = new Set()
  const storage = key => { try { return window[key] } catch { return null } }
  const store = editor.createDraftStore(storage('localStorage'), storage('sessionStorage'))
  const equal = editor.equalValues
  const element = (tag, text, className) => {
    const node = document.createElement(tag)
    if (text != null) node.textContent = text
    if (className) node.className = className
    return node
  }
  const rows = () => catalog.presets
  const refs = id => targets.filter(x => x.mesh.presetId === id)
  function savedRecord(id) {
    const row = rows().find(p => p.id === id)
    return row && { name: row.name, config: row.config }
  }
  const base = () => store.pending.get(active)?.base ?? savedRecord(active) ?? blank
  const current = () => store.pending.get(active)?.draft ?? base()
  function editDraft(value) {
    if (active !== 'new' && equal(value, savedRecord(active))) store.discard(active)
    else store.set(active, value, base())
  }
  const source = x => x.model.assetSource ?? 'assets'
  const unavailable = x => !x.model.glbUrl || (source(x) === 'terrain' && !catalog.terrainOnline)
  const offlineTerrain = x => source(x) === 'terrain' && catalog?.terrainOnline !== true
  const cannotBind = x => unavailable(x) || x.historical || x.model.bindingConflict
  const unavailableMessage = x => x.historical ? 'SHA-256 已变化，可解绑清理历史绑定'
    : x.model.bindingConflict ? '请先清理所有实例（包括其他实例）中此模型旧摘要的历史绑定。'
    : !unavailable(x) ? '' : source(x) !== 'terrain'
    ? '工程版本不可用，暂不可预览或新建绑定' : offlineTerrain(x)
    ? '地形插件未启用，可解绑清理历史绑定'
    : '该地形版本当前未发布（已切换版本或模型已删除），暂不可预览或新建绑定，可解绑清理历史绑定'
  const cannotUnbind = x => !x.historical && source(x) === 'assets' && unavailable(x)
  const target = x => ({ assetSource: source(x), modelId: x.model.modelId, versionId: x.model.versionId, sha256: x.model.sha256, gltfNodeIndex: x.mesh.gltfNodeIndex, gltfMeshIndex: x.mesh.gltfMeshIndex, primitiveIndex: x.mesh.primitiveIndex })
  const label = x => `${source(x) === 'terrain' ? '地形 · ' : ''}${x.model.modelName} · ${x.model.version} · ${x.mesh.name} · ${x.mesh.gltfNodeIndex}/${x.mesh.gltfMeshIndex}/${x.mesh.primitiveIndex}`
  const targetKey = x => JSON.stringify(target(x))
  const visibleTargets = () => targets.filter(targetFilter)
  const selectedBindingTarget = () => visibleTargets().find(x => targetKey(x) === $('allTargets').value)
  const bindingLabel = x => {
    const id = x.mesh.presetId
    if (id == null) return '未绑定'
    const preset = rows().find(row => row.id === id)
    return `已绑定：${preset ? preset.name : '未知预设'}（${id}）`
  }
  function showWorkspace(name) {
    disposePreview()
    $('presetWorkspace').hidden = name !== 'presets'
    $('meshWorkspace').hidden = name !== 'meshes'
    for (const button of host.querySelectorAll('[data-work]')) {
      button.setAttribute('aria-pressed', String(button.dataset.work === name))
    }
  }
  function syncScope() {
    const url = new URL(location.href)
    url.searchParams.set('source', $('meshWorkspace').hidden ? 'presets' : 'mesh')
    url.searchParams.set('instance', instance)
    if (container) url.searchParams.set('container', container)
    else url.searchParams.delete('container')
    history.replaceState(history.state, '', url)
  }
  for (const button of host.querySelectorAll('[data-work]')) button.onclick = () => {
    showWorkspace(button.dataset.work)
    syncScope()
  }

  function renderInstances() {
    $('instance').replaceChildren(...catalog.instances.map(row => new Option(row.name, row.id)))
    $('instance').value = instance
    $('instanceName').value = $('instance').selectedOptions[0]?.text ?? ''
    $('deleteInstance').disabled = instance === 'default'
    $('deleteInstance').title = instance === 'default' ? '默认实例受保护' : ''
    const bound = catalog.instances.find(row => row.id === instance)?.containerIds ?? []
    $('container').replaceChildren(new Option('全部模型（含历史绑定）', ''), ...catalog.containers.map(c =>
      new Option(c.name + (bound.includes(c.id) ? ' · 已绑定此实例' : ''), c.id)))
    $('container').value = container
    $('recipe').replaceChildren(...rows().map(p => new Option(p.name, p.id)))
    $('meshNotices').replaceChildren()
    if (!catalog.terrainOnline) {
      const message = container ? '地形插件未启用。选择「全部模型（含历史绑定）」可查看并清理此实例的历史地形面。'
        : '地形插件未启用，历史地形面可解绑清理。'
      $('meshNotices').append(element('p', message))
    }
    for (const model of catalog.staleBindings) {
      $('meshNotices').append(element('p', model.modelName + ' · SHA-256 已变化，历史绑定未应用。'))
    }
    // 后端在 bindingConflict 时给出持有旧摘要绑定的实例清单：本实例的在下方列表里直接解绑，其他实例可一键切换过去清理。
    for (const model of catalog.models) {
      for (const conflict of model.bindingConflict ? model.conflictInstances ?? [] : []) {
        if (conflict.id === instance) {
          $('meshNotices').append(element('p', `${model.modelName} · 本实例持有 ${conflict.staleCount} 个旧摘要绑定面，可在下方勾选后「解绑所选面」。`))
          continue
        }
        const line = element('p', `${model.modelName} · 实例「${conflict.name}」持有 ${conflict.staleCount} 个旧摘要绑定面。`)
        const jump = element('button', `切换到实例「${conflict.name}」清理`)
        jump.onclick = () => runAction(() => ({ instanceId: conflict.id, containerId: '' }))
        line.append(' ', jump)
        $('meshNotices').append(line)
      }
    }
    $('orphans').replaceChildren()
    const orphans = catalog.containerBindings.filter(row => row.orphan)
    if (orphans.length) {
      const cleanup = element('button', '清理孤儿绑定')
      cleanup.onclick = () => transact('/orphans/cleanup', 'POST', {})
      $('orphans').append(element('p', '孤儿容器绑定：' + orphans.map(row => row.containerId).join('、')), cleanup)
    }
  }

  async function runAction(action) {
    if (writing) return
    templateRead?.abort()
    writing = true
    host.inert = true
    try {
      const scope = await action()
      if (signal.aborted) return
      await refreshCatalog(scope)
      if (signal.aborted) return
      select(active)
      syncScope()
    } catch (error) {
      if (signal.aborted) return
      $('instanceStatus').textContent = error.message
      renderInstances()
      try { await refreshCatalog(); if (!signal.aborted) select(active) }
      catch (refreshError) { if (!signal.aborted) $('instanceStatus').append(' 刷新失败：' + refreshError.message) }
    } finally {
      if (!signal.aborted) host.inert = false
      writing = false
    }
  }
  function transact(path, method, body, selectSaved = false, snapshot = displayed) {
    return runAction(async () => {
      const saved = await write(path, method, { ...body, expectRevision: snapshot.revision })
      announce('vegetation', saved.revision)
      if (signal.aborted) return
      $('instanceStatus').textContent = '方案已保存。'
      if (selectSaved) return { instanceId: saved.id, containerId: container }
    })
  }
  $('instance').onchange = () => runAction(() => ({ instanceId: $('instance').value, containerId: container }))
  $('container').onchange = () => runAction(() => ({ instanceId: instance, containerId: $('container').value }))
  $('recipe').onchange = () => select($('recipe').value)
  for (const button of host.querySelectorAll('[data-op]')) button.onclick = () => {
    const operation = button.dataset.op
    const name = $('instanceName').value
    if (operation === 'delete') {
      if (confirm('删除选中的植被实例？')) transact(instancePath(), 'DELETE', {})
    } else if (operation === 'rename') transact(instancePath(), 'PUT', { name })
    else transact('/instances', 'POST', operation === 'copy' ? { name, copyFromInstanceId: instance } : { name }, true)
  }
  function renderBatch() {
    const snapshot = displayed
    const choices = []
    const batch = unbind => choices.filter(row => row.check.checked).map(row => ({
      target: target(row.item), presetId: unbind ? null : row.preset.value
    }))
    const update = () => {
      selectedBatchKeys.clear()
      const selected = choices.filter(row => row.check.checked)
      for (const row of selected) selectedBatchKeys.add(row.key)
      $('batchBind').disabled = !selected.length || selected.some(row => cannotBind(row.item) || !row.preset.value)
      $('batchUnbind').disabled = !selected.length || selected.some(row => cannotUnbind(row.item) || !row.item.mesh.presetId)
      const applyBtn = $('batchApplyRecipe')
      if (applyBtn) applyBtn.disabled = !selected.length || !$('recipe').value || selected.every(row => cannotBind(row.item))
      const countEl = $('batchCount')
      if (countEl) countEl.textContent = selected.length ? `已选 ${selected.length} / ${choices.length} 个面` : ''
    }
    $('meshRows').replaceChildren()
    for (const item of visibleTargets()) {
      const key = targetKey(item)
      const box = element('div', null, 'veg-mesh')
      box.dataset.source = source(item)
      box.dataset.model = String(item.model.modelId)
      const field = element('label')
      const check = element('input')
      check.type = 'checkbox'
      check.checked = selectedBatchKeys.has(key)
      field.append(check, ' ' + label(item))
      const preset = element('select')
      preset.setAttribute('aria-label', label(item) + ' 预设')
      preset.replaceChildren(...rows().map(row => new Option(row.name, row.id)))
      preset.value = item.mesh.presetId ?? $('recipe').value
      preset.disabled = cannotBind(item)
      choices.push({ key, check, preset, item })
      check.onchange = update
      box.append(field, preset)
      if (cannotBind(item)) box.append(element('small', unavailableMessage(item)))
      $('meshRows').append(box)
    }
    if ($('batchSelectBindable')) {
      $('batchSelectBindable').onclick = () => {
        for (const row of choices) row.check.checked = !cannotBind(row.item)
        update()
      }
    }
    if ($('batchSelectBound')) {
      $('batchSelectBound').onclick = () => {
        for (const row of choices) row.check.checked = !cannotUnbind(row.item) && row.item.mesh.presetId != null
        update()
      }
    }
    if ($('batchClear')) {
      $('batchClear').onclick = () => {
        for (const row of choices) row.check.checked = false
        update()
      }
    }
    if ($('batchApplyRecipe')) {
      $('batchApplyRecipe').onclick = () => {
        const chosen = $('recipe').value
        if (!chosen) return
        for (const row of choices) {
          if (row.check.checked && !cannotBind(row.item)) row.preset.value = chosen
        }
        update()
      }
    }
    $('batchBind').onclick = () => transact(instancePath(snapshot.instanceId) + '/bindings/batch', 'POST', { bindings: batch(false) }, false, snapshot)
    $('batchUnbind').onclick = () => transact(instancePath(snapshot.instanceId) + '/bindings/batch', 'POST', { bindings: batch(true) }, false, snapshot)
    update()
  }

  function updateBindingControls() {
    const selection = selectedBindingTarget()
    $('bindingAvailability').textContent = selection ? unavailableMessage(selection) : ''
    $('bind').disabled = !selection || cannotBind(selection) || !$('recipe').value
    $('unbind').disabled = !selection || cannotUnbind(selection) || selection.mesh.presetId == null
    for (const button of $('refs').querySelectorAll('[data-target-key]')) button.disabled = button.dataset.unavailable === 'true' || (restrictBindingActions && (!selection || button.dataset.targetKey !== targetKey(selection)))
  }
  function select(id, syncUrl = true) {
    disposePreview()
    active = id === 'new' || savedRecord(id) || store.pending.has(id) ? id : (rows()[0]?.id ?? 'new')
    if (syncUrl) {
      const url = new URL(location.href)
      if (url.searchParams.has('preset') || url.searchParams.has('modelId')) {
        url.searchParams.set('preset', active)
        history.replaceState(history.state, '', url)
      }
    }
    store.select(active)
    render()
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
    $('dirty').textContent = store.pending.has(active) ? '草稿 · 未保存' : active === 'new' ? '新建草稿 · 尚未保存' : '已保存'
    if (store.storageError) $('dirty').textContent += ' · 无法在浏览器保存草稿'
  }
  function list() {
    $('presets').replaceChildren(); $('pick').replaceChildren()
    function add(id, name, description, count) {
      if (!name.toLowerCase().includes($('search').value.toLowerCase()) || ($('unbound').checked && count)) return
      const button = element('button', null, 'preset')
      button.append(element('strong', name), element('small', description))
      if (active === id) button.setAttribute('aria-current', 'true')
      button.onclick = () => select(id)
      $('presets').append(button)
      const option = element('option', name); option.value = String(id); option.selected = active === id
      $('pick').append(option)
    }
    for (const [id, { draft }] of store.pending) {
      if (!savedRecord(id)) add(id, draft.name || '未命名草稿', id === 'new' ? '新建草稿 · 未保存' : '原预设已删除 · 未保存', 0)
    }
    for (const p of rows()) {
      const count = p.boundMeshCount
      add(p.id, p.name, `${p.config.enabled ? '已启用' : '已停用'} · ${count} 个绑定面`, count)
    }
  }
  function renderEditor() {
    const raw = current(), prepared = { ...raw, config: editor.prepare(raw.config) }
    editor.draw($('fields'), String(active), prepared, (updated, action) => {
      const config = editor.applyConfigChanges(raw.config, prepared.config, updated.config, action)
      const wasPending = store.pending.has(active)
      editDraft({ name: updated.name, config })
      if (!savedRecord(active) && (wasPending !== store.pending.has(active) || raw.name !== updated.name)) list()
      status(); renderEditor()
    })
  }
  function render() {
    if (!current()) return
    const snapshot = displayed
    list(); status()
    const p = rows().find(x => x.id === active)
    $('title').textContent = p?.name || (active === 'new' ? '新建空白预设' : current().name)
    $('kind').textContent = p ? `${p.config.enabled ? '已启用' : '已停用'} · ${p.boundMeshCount} 个绑定面` : active === 'new' ? '未保存' : '原预设已删除 · 未保存'
    renderEditor()
    if (p) $('recipe').value = p.id
    renderBatch()
    const selectedTarget = $('allTargets').value
    const previewKey = $('targets').selectedOptions[0]?.dataset.key
    $('refs').replaceChildren(); $('targets').replaceChildren()
    refs(active).forEach(x => {
      const box = element('div', null, 'ref'); box.append(element('strong', label(x)))
      const button = element('button', '复制预设并改绑此面'); button.dataset.targetKey = targetKey(x); button.dataset.unavailable = String(cannotBind(x))
      button.onclick = () => {
        const name = prompt('新预设名称', current().name + ' 副本')
        if (name && validDraft({ name, config: current().config })) mutate({ operation: 'fork-and-bind', target: target(x), presetId: active, name, config: current().config }, true, snapshot)
      }
      box.append(button); if (unavailable(x)) box.append(element('p', unavailableMessage(x), 'hint')); $('refs').append(box)

    })
    targets.forEach((x, index) => {
      const option = new Option(label(x), String(index))
      option.dataset.key = targetKey(x)
      $('targets').add(option)
      if (option.dataset.key === previewKey) option.selected = true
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
    $('bind').onclick = () => { const x = selectedBindingTarget(); if (x && !cannotBind(x) && $('recipe').value) mutate({ operation: 'bind', target: target(x), presetId: $('recipe').value }, false, snapshot) }
    $('unbind').onclick = () => { const x = selectedBindingTarget(); if (x && !cannotUnbind(x) && x.mesh.presetId != null) mutate({ operation: 'bind', target: target(x), presetId: null }, false, snapshot) }
    updatePreviewControls()
    $('delete').disabled = !p || p.boundMeshCount > 0
    updateBindingControls()
  }
  function updatePreviewControls() {
    const x = $('targets').selectedIndex < 0 ? undefined : targets[Number($('targets').value)]
    const unsaved = !savedRecord(active)
    const blocked = !x || unavailable(x) || unsaved
    $('openPreview').disabled = blocked
    $('previewAvailability').textContent = unsaved
      ? '新建或未保存的预设需先点击「保存预设」后，才能开启 3D 对比预览。'
      : x ? unavailableMessage(x) : '当前没有可预览的模型面。'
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
  async function refreshCatalog(scope = { instanceId: instance, containerId: container }, readSignal = signal) {
    const ticket = ++generation
    const read = client('vegetation', readSignal)
    const overview = await read('/overview')
    readSignal.throwIfAborted()
    const instanceId = overview.instances.some(row => row.id === scope.instanceId) ? scope.instanceId : 'default'
    const containerId = overview.containers.some(row => row.id === scope.containerId) ? scope.containerId : ''
    const scoped = await read(instancePath(instanceId) + '/meshes' + (containerId ? '?' + new URLSearchParams({ containerId }) : ''))
    readSignal.throwIfAborted()
    if (ticket !== generation) throw new DOMException('目录读取已取消', 'AbortError')
    if (scoped.revision !== overview.revision) throw Error('植被目录已更新，请重试。')
    displayed = { instanceId, containerId, revision: scoped.revision }
    if (catalog && (instance !== instanceId || container !== containerId)) {
      selectedBatchKeys.clear()
      const url = new URL(location.href)
      for (const key of ['assetSource', 'modelId', 'versionId', 'assetMeshId', 'sha256', 'gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex']) url.searchParams.delete(key)
      history.replaceState(history.state, '', url)
      targetFilter = () => true
      showAssetCandidates = restrictBindingActions = false
    }
    instance = instanceId
    container = containerId
    catalog = { ...overview, models: scoped.models, staleBindings: scoped.staleBindings ?? [] }
    renderInstances()
    for (const [id, { draft }] of store.pending) {
      if (equal(draft, savedRecord(id))) store.discard(id)
    }
    if (active != null && active !== 'new' && !savedRecord(active) && !store.pending.has(active)) {
      active = rows()[0]?.id ?? 'new'
      store.select(active)
    }
    targets = catalog.models.flatMap(model => model.meshes.map(mesh => ({ model, mesh })))
    targets.push(...catalog.staleBindings.flatMap(model => model.meshes.map(mesh => ({ model, mesh, historical: true }))))
    editor.configure(vocabulary, surfaceDefinitions())
  }
  async function load() {
    const response = await fetch('/twin/api/vegetation/vocabulary', { signal })
    if (!response.ok) throw Error(`无法读取植被词表（HTTP ${response.status}）`)
    vocabulary = await response.json()
    blank = { name: '', config: clone(vocabulary.defaultConfig || editor.initial()) }
    await refreshCatalog()
  }
  async function mutate(body, switchToNew = false, snapshot = displayed) {
    if (writing) return
    templateRead?.abort()
    writing = true
    host.inert = true
    try {
      const { operation, ...payload } = body
      const path = operation === 'create' ? '/presets' : ['update','delete'].includes(operation)
        ? '/presets/' + encodeURIComponent(active) : instancePath(snapshot.instanceId) + '/bindings' + (operation === 'fork-and-bind' ? '/fork' : '')
      const method = { create: 'POST', update: 'PUT', delete: 'DELETE', bind: 'PUT', 'fork-and-bind': 'POST' }[operation]
      const result = await write(path, method, { ...payload, expectRevision: snapshot.revision })
      announce('vegetation', result.revision)
      if (signal.aborted) return
      const previous = active
      if (['update', 'create', 'delete'].includes(body.operation)) store.discard(previous)
      await refreshCatalog()
      if (signal.aborted) return
      select(switchToNew || body.operation === 'create' ? result.id : body.operation === 'delete' ? (rows()[0]?.id ?? 'new') : previous)
    } catch (error) {
      if (signal.aborted) return
      if (error.status === 409) {
        try { await refreshCatalog(); if (signal.aborted) return; render() } catch (refreshError) { if (!signal.aborted) notice('读取失败', [refreshError.message]); return }
      }
      notice(error.status === 409 ? '修订冲突' : '操作失败', [error.message, '草稿已保留。'])
    }
    finally { writing = false; if (!signal.aborted) host.inert = false }
  }
  function disposePreview() {
    previewGeneration++
    for (const preview of previews) preview.dispose()
    previews = []
    $('savedCanvas').replaceChildren(); $('draftCanvas').replaceChildren()
  }
  function replaceNew(value) {
    if (store.pending.has('new') && !confirm('替换现有未保存的新建草稿？')) return
    store.set('new', clone(value), blank); select('new')
  }
  $('search').oninput = list; $('unbound').onchange = list
  $('pick').onchange = () => {
    const id = [...store.pending.keys(), ...rows().map(p => p.id)].find(id => String(id) === $('pick').value)
    if (id != null) select(id)
  }
  $('create').onclick = () => replaceNew(blank)
  $('copy').onclick = () => { const copy = clone(current()); copy.name = (copy.name || '未命名') + ' 副本'; replaceNew(copy) }
  $('undo').onclick = () => { if (confirm('撤销当前草稿的所有修改？')) { store.discard(active); select(active) } }
  function showChanges() {
    const changes = editor.diff(current(), base())
    $('noticeTitle').textContent = '草稿变更'
    $('noticeBody').replaceChildren()
    if (!changes.length) $('noticeBody').append(element('p', '当前没有变更。', 'hint'))
    for (const change of changes) {
      const item = element('div', null, 'change-item')
      item.append(element('span', `${change.label}：${JSON.stringify(change.before) ?? '未设置'} → ${JSON.stringify(change.after) ?? '未设置'}`))
      const button = element('button', '撤销此项'); button.dataset.path = change.path
      button.onclick = () => { editDraft(revertPath(current(), base(), change.path)); render(); showChanges() }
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
    const currentRefs = refs(active).map(label)
    const instanceRefs = (saved?.boundInstances ?? [])
      .map(item => `实例「${item.name ?? item.id}」：${item.boundMeshCount ?? item.count ?? 0} 个面`)
    const lines = [
      `此修改将影响全部实例共 ${saved?.boundMeshCount ?? 0} 个绑定面。`,
      ...(instanceRefs.length ? ['跨实例引用分布：' + instanceRefs.join('；')] : []),
      ...(currentRefs.length ? ['当前筛选范围明细：', ...currentRefs] : []),
    ]
    if (diverged) lines.unshift('服务器版本自草稿建立以来已变化。继续将用当前草稿覆盖最新共享预设。')
    notice(diverged ? '确认覆盖最新版本' : active === 'new' ? '保存新预设' : '保存共享预设', lines,
      () => mutate({ operation: active === 'new' ? 'create' : 'update', ...(active === 'new' ? {} : { presetId: active }), ...value }), diverged ? '覆盖最新版本' : '确认保存')
  }
  $('delete').onclick = () => notice('删除预设', [current().name], () => mutate({ operation: 'delete', presetId: active }))
  $('importConfig').onclick = () => $('importFile').click()
  $('importFile').onchange = async () => {
    const file = $('importFile').files?.[0]
    $('importFile').value = ''
    if (!file || writing) return
    let payload
    try { payload = JSON.parse(await file.text()) } catch { return notice('导入配置', ['文件不是有效的 JSON。']) }
    if (payload?.kind !== 'dsh.vegetation-config-export' || !Array.isArray(payload.vegetationPresets))
      return notice('导入配置', ['请选择「导出已保存配置」生成的 JSON 文件。'])
    if (!payload.vegetationPresets.length) return notice('导入配置', ['文件中没有可导入的预设。'])
    notice('导入配置',
      [`将按当前目录修订导入 ${payload.vegetationPresets.length} 个预设；与现有预设重名的自动追加「（导入）」后缀，仍重名的跳过，不会覆盖已保存配置。`],
      () => runAction(async () => {
        const result = await write('/admin/import', 'POST', { ...payload, expectRevision: displayed.revision })
        announce('vegetation', result.revision)
        $('instanceStatus').textContent = `已导入 ${result.imported.length} 个预设` +
          (result.skipped.length ? `，跳过 ${result.skipped.length} 个重名预设` : '') + '。'
      }), '确认导入')
  }
  $('allTargets').onchange = () => {
    updateBindingControls()
    const url = new URL(location.href)
    if (!url.searchParams.has('modelId')) return
    const selection = selectedBindingTarget()
    if (selection) {
      for (const [key, value] of Object.entries(target(selection))) url.searchParams.set(key, value)
    } else {
      const keys = showAssetCandidates ? indexKeys : [...indexKeys, ...modelKeys, 'assetMeshId']
      for (const key of keys) url.searchParams.delete(key)
    }
    url.searchParams.set('source', 'mesh')
    history.replaceState(history.state, '', url)
  }
  $('dismiss').onclick = () => $('notice').close()

  $('templates').onclick = async () => {
    templateRead?.abort()
    templateRead = new AbortController()
    const readSignal = AbortSignal.any([signal, templateRead.signal])
    $('templatesDialog').showModal(); $('templateList').textContent = '正在读取已保存配置…'
    try {
      await refreshCatalog(undefined, readSignal)
      if (readSignal.aborted) return
      render(); $('templateList').replaceChildren()
      if (!rows().length) $('templateList').textContent = '暂无模板。'
      for (const p of rows()) {
        const item = element('div', null, 'template-item')
        item.append(element('strong', p.name), element('span', ` · ${refs(p.id).length} 个绑定面`))
        const copy = element('button', '复制已保存模板')
        copy.onclick = () => { $('templatesDialog').close(); replaceNew({ name: p.name + ' 副本', config: clone(p.config) }) }
        item.append(copy); $('templateList').append(item)
      }
    } catch (error) { if (!readSignal.aborted) $('templateList').textContent = error.message }
  }
  const cancelTemplates = () => templateRead?.abort()
  $('templatesDialog').addEventListener('cancel', cancelTemplates)
  $('templatesDialog').addEventListener('close', () => { if (!$('templatesDialog').open) cancelTemplates() })
  $('closeTemplates').onclick = () => { cancelTemplates(); $('templatesDialog').close() }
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
  host.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => {
    if (button.dataset.tab !== 'preview') disposePreview()
    host.querySelectorAll('[data-tab]').forEach(x => { x.setAttribute('aria-pressed', String(x === button)); $(x.dataset.tab).hidden = x !== button })
  })
  $('openPreview').onclick = async () => {
    const x = targets[Number($('targets').value)], p = rows().find(row => row.id === active)
    if (!x || !p || unavailable(x)) return
    disposePreview()
    const generation = previewGeneration
    $('savedStatus').textContent = $('draftStatus').textContent = '正在加载预览…'
    try {
      const { createVegetationPreview } = await import('/twin/vegetation-config/preview.js')
      if (generation !== previewGeneration) return
      const model = { assetSource: source(x), modelId: x.model.modelId, versionId: x.model.versionId, sha256: x.model.sha256, glbUrl: x.model.glbUrl }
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
  $('targets').onchange = () => { disposePreview(); updatePreviewControls() }
  window.addEventListener('beforeunload', event => { if (store.pending.size) { event.preventDefault(); event.returnValue = '' } }, { signal })
  const release = () => {
    probeAbort?.abort()
    disposePreview()
    disposeVegetationEditor($('fields'))
    host.remove()
  }
  signal.addEventListener('abort', release, { once: true })
  window.addEventListener('pagehide', () => { probeAbort?.abort(); disposePreview() }, { signal })
  async function initialize() {
    await load()
    signal.throwIfAborted()

    const hasIdentity = q.has('assetSource') || q.has('modelId') || q.has('versionId') || q.has('assetMeshId') || indexKeys.some(key => q.has(key)) || q.has('sha256')
    const hasIndices = indexKeys.every(key => q.has(key))
    const partialIndices = indexKeys.some(key => q.has(key)) && !hasIndices
    const matchesScope = x => source(x) === (q.get('assetSource') ?? 'assets') && String(x.model.modelId) === q.get('modelId') && String(x.model.versionId) === q.get('versionId') && (!q.has('sha256') || x.model.sha256 === q.get('sha256')) && (!q.has('assetMeshId') || String(x.mesh.assetMeshId) === q.get('assetMeshId'))
    const candidates = hasIdentity && !partialIndices ? targets.filter(matchesScope) : []
    const precise = hasIndices ? candidates.filter(x => indexKeys.every(key => String(x.mesh[key]) === q.get(key))) : []
    const valid = hasIdentity && q.has('modelId') && q.has('versionId') && !partialIndices && (hasIndices ? precise.length === 1 : q.has('assetMeshId') && candidates.length > 0)
    const match = valid ? (hasIndices ? precise[0] : candidates.length === 1 ? candidates[0] : null) : null
    if (hasIdentity) {
      targetFilter = valid ? (q.has('assetMeshId') ? matchesScope : () => true) : () => false
      showAssetCandidates = valid && q.has('assetMeshId')
      restrictBindingActions = q.has('assetMeshId') || !valid
    }
    const previous = store.selected ?? (store.pending.has('new') ? 'new' : undefined)
    select(q.get('preset') ?? match?.mesh.presetId ?? (hasIdentity ? undefined : previous) ?? rows()[0]?.id ?? 'new', false)
    if (valid) {
      if (match) $('allTargets').value = targetKey(match)
      updateBindingControls()
      showWorkspace(q.get('source') === 'presets' ? 'presets' : 'meshes')
    } else if (hasIdentity) notice('模型面未匹配', ['模型版本、资产行、SHA 或 primitive 身份与当前目录不一致，请从资产入口重新选择。'])
    if (!valid) showWorkspace(hasIdentity || q.get('source') === 'mesh' ? 'meshes' : 'presets')
    host.inert = false
  }
  async function start() {
    try { await initialize() }
    catch (error) {
      if (signal.aborted) return
      const retry = element('button', '重新加载植被配置')
      const feedback = element('div', '读取失败：' + error.message)
      feedback.append(retry)
      host.after(feedback)
      signal.addEventListener('abort', () => feedback.remove(), { once: true })
      retry.onclick = () => { feedback.remove(); void start() }
    }
  }
  await start()
  const dispose = () => controller.abort()
  dispose.hasUnsavedChanges = () => store.pending.size > 0
  return dispose
}
