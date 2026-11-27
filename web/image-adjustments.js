const endpoint = '/twin/api/image-adjustments'
const form = document.getElementById('image-form')
const select = document.getElementById('image-container')
const effects = document.getElementById('image-effects')
const controls = {
  smaa: document.getElementById('effect-smaa'),
  bloom: document.getElementById('effect-bloom'),
}
const save = document.getElementById('image-save')
const retry = document.getElementById('image-retry')
const status = document.getElementById('image-status')

let snapshot = { revision: 0, containers: [] }
let busy = false
// Keep only the changed fields so a concurrent edit to another effect can be merged.
const drafts = new Map()

function selected() {
  return snapshot.containers.find(container => container.id === select.value)
}

function render(message, error = false) {
  const container = selected()
  const draft = drafts.get(select.value)
  select.disabled = !container || busy
  effects.disabled = !container || busy
  save.disabled = !container || !draft || busy
  retry.disabled = busy
  for (const [key, control] of Object.entries(controls)) {
    control.checked = draft?.[key] ?? container?.[key] ?? false
  }
  status.dataset.tone = error ? 'error' : ''
  status.textContent = message ?? (!container ? '当前没有可配置的场景容器。'
    : draft ? '有未保存的更改。' : '已读取当前设置。')
}

function updateSnapshot(next) {
  const previousId = select.value
  snapshot = next
  select.replaceChildren(...next.containers.map(container => new Option(container.name, container.id)))
  if (next.containers.some(container => container.id === previousId)) select.value = previousId
  for (const container of next.containers) {
    const draft = drafts.get(container.id)
    if (!draft) continue
    for (const key of Object.keys(draft)) {
      if (container[key] === draft[key]) delete draft[key]
    }
    if (!Object.keys(draft).length) drafts.delete(container.id)
  }
}

async function request(options) {
  const response = await fetch(endpoint, { cache: 'no-store', ...options })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(data.message || '请求失败（HTTP ' + response.status + '）')
    error.status = response.status
    throw error
  }
  if (!Array.isArray(data.containers) || !Number.isInteger(data.revision)) {
    throw new Error('服务返回的设置格式有误。')
  }
  return data
}

async function read(conflict = false) {
  busy = true
  retry.hidden = true
  render('正在读取设置…')
  try {
    updateSnapshot(await request())
    busy = false
    render(conflict ? drafts.has(select.value)
      ? '设置已在别处更新。已保留本页改动，请核对后再保存。'
      : '最新设置已包含本页改动。' : undefined)
  } catch (error) {
    busy = false
    retry.hidden = false
    render('读取失败。' + error.message, true)
  }
}

select.addEventListener('change', () => render())
for (const [key, control] of Object.entries(controls)) {
  control.addEventListener('change', () => {
    const row = selected()
    const draft = drafts.get(row.id) ?? {}
    if (row[key] === control.checked) delete draft[key]
    else draft[key] = control.checked
    if (Object.keys(draft).length) drafts.set(row.id, draft)
    else drafts.delete(row.id)
    render()
  })
}
retry.addEventListener('click', () => read())

form.addEventListener('submit', async event => {
  event.preventDefault()
  const containerId = select.value
  if (!drafts.has(containerId) || busy) return
  busy = true
  retry.hidden = true
  render('正在保存…')
  try {
    const data = await request({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ containerId, revision: snapshot.revision,
        smaa: controls.smaa.checked, bloom: controls.bloom.checked }),
    })
    drafts.delete(containerId)
    updateSnapshot(data)
  } catch (error) {
    if (error.status === 409) return read(true)
    busy = false
    retry.hidden = false
    render('保存失败，已保留本页改动。' + error.message, true)
    return
  }
  busy = false
  render('已保存。')
  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel('tunnel-image-adjustments')
    channel.postMessage({ containerId })
    channel.close()
  }
})

read()
