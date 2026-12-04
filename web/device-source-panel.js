// The host owns the panel lifetime. Both source providers expose the same revision protocol.
export function mountSourcePanel(container, { signal }, kind) {
  const sim = kind === 'simulator',
    base = '/twin/api/device-' + kind
  let source,
    version = 0,
    rows = [],
    loading = 0,
    selection = 0,
    busy = false
  const root = document.createElement('section')
  container.replaceChildren(root)
  function el(tag, text, parent = root) {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
  }
  function field(parent, name, tag = 'input', choices) {
    const label = el('label', name, parent),
      node = el(tag, '', label)
    if (choices)
      for (const [value, name] of choices) {
        const opt = el('option', name, node)
        opt.value = value
      }
    return node
  }
  const title = sim ? '模拟源配置' : '网关源配置'
  el('h3', title)
  const nav = el('p', '')
  el('a', '数据源管理 ↗', nav).href = '/twin/data-sources'
  if (sim) el('a', '　设备模拟台 ↗', nav).href = '/twin/device-simulator'
  const list = field(root, '选择数据源', 'select')
  const form = el('form', ''),
    grid = el('div', '', form)
  grid.style.cssText =
    'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:10px'
  const id = field(grid, '源 ID'),
    name = field(grid, '源名称'),
    enabled = field(grid, '启用数据源')
  id.required = name.required = true
  enabled.type = 'checkbox'
  const url = !sim && field(grid, '网关 baseUrl'),
    secret = !sim && field(grid, '凭据引用 secretRef')
  if (!sim) {
    url.required = true
    url.type = 'url'
    secret.type = 'text'
    secret.autocomplete = 'off'
  }
  const accept =
    sim &&
    field(grid, '网关受理', 'select', [
      ['yes', '受理'],
      ['no', '拒绝'],
    ])
  const acceptance = sim && field(grid, '受理延迟（毫秒）'),
    delay = sim && field(grid, '回执延迟（毫秒）')
  const receipt =
    sim &&
    field(grid, '设备执行回执', 'select', [
      ['success', '成功'],
      ['failure', '失败'],
      ['delayed', '延迟'],
      ['late', '晚到'],
      ['drop', '丢回执'],
    ])
  const seeds = sim && field(grid, '设备种子 JSON', 'textarea')
  if (sim)
    for (const control of [acceptance, delay]) {
      control.type = 'number'
      control.min = 0
      control.max = 300000
      control.required = true
    }
  const save = el('button', '保存数据源', form)
  function button(parent, name, fn) {
    const b = el('button', name, parent)
    b.type = 'button'
    b.onclick = () => run(fn)
    return b
  }
  const del = button(form, '删除数据源', async () => {
    if (!source) return
    const ok = confirm(
      `确认删除${sim ? '模拟' : '生产网关'}数据源「${source.name} (${source.id})」吗？\n删除后所有引用此数据源的隧道设备端点将立即断开采集与控制连接。`,
    )
    if (!ok) return
    await request('/sources', 'DELETE', { id: source.id, expectRevision: version })
    await load()
    select('')
    message.textContent = '已删除数据源。'
  })
  const check = button(form, '重读核对', async () => {
    const latest = (await request('/sources')).find((r) => r.id === id.value)
    comparison.replaceChildren()
    el('pre', JSON.stringify(latest ?? null, null, 2), comparison)
    button(comparison, '载入服务器版本', async () => {
      await load()
      select(latest?.id ?? '')
    })
  })
  const message = el('p', '')
  message.setAttribute('role', 'status')
  const comparison = el('div', ''),
    physical = el('section', '')
  async function request(path, method = 'GET', body) {
    const response = await fetch(base + path, {
      method,
      signal,
      cache: 'no-store',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    const envelope = await response.json()
    if (!response.ok) throw new Error(response.status + ' · ' + envelope.message)
    return envelope.data
  }
  async function run(fn) {
    if (busy || signal.aborted) return
    busy = true
    save.disabled = true
    try {
      await fn()
    } catch (e) {
      if (!signal.aborted) message.textContent = e.message
    } finally {
      busy = false
      save.disabled = false
    }
  }
  async function devices() {
    const token = ++selection
    physical.replaceChildren()
    if (!sim || !source?.enabled) return
    const current = source.id,
      result = await request('/devices?' + new URLSearchParams({ sourceInstanceId: current }))
    if (token !== selection || signal.aborted) return
    el('h4', '模拟物理设备', physical)
    const ul = el('ul', '', physical)
    for (const row of result)
      el('li', row.deviceId + ' · ' + row.profileKey + ' · ' + (row.online ? '在线' : '离线'), ul)
    const hint = el(
      'p',
      '说明：此处注册仅在当前运行内存中临时生效；保存上方数据源配置或重启服务后将按「设备种子 JSON」恢复。',
      physical,
    )
    hint.className = 'muted'
    const device = field(physical, '注册物理设备 ID'),
      profile = field(physical, '模拟设备档案', 'select', [
        ['jet_fan', '射流风机'],
        ['lane_indicator', '车道指示器'],
      ])
    button(physical, '注册模拟设备', async () => {
      await request('/devices', 'POST', {
        sourceInstanceId: current,
        deviceId: device.value,
        profileKey: profile.value,
        points: {},
      })
      await devices()
      message.textContent = '已注册模拟设备。'
    })
  }
  function select(value) {
    source = rows.find((r) => r.id === value)
    list.value = value
    version = source?.revision ?? 0
    id.value = source?.id ?? ''
    id.disabled = !!source
    name.value = source?.name ?? ''
    enabled.checked = source?.enabled ?? true
    del.disabled = !source
    comparison.replaceChildren()
    message.textContent = '修订 r' + version
    if (sim) {
      const s = source?.scenario
      accept.value = s?.gatewayAcceptance === false ? 'no' : 'yes'
      acceptance.value = s?.acceptanceDelayMs ?? 0
      receipt.value = s?.receipt ?? 'success'
      delay.value = s?.delayMs ?? 20
      seeds.value = JSON.stringify(s?.devices ?? [], null, 2)
    } else {
      url.value = source?.baseUrl ?? ''
      secret.value = ''
      secret.placeholder = source
        ? '同源留空保留；更换来源须重填凭据引用名（环境变量后缀，勿填明文密钥）'
        : '填写凭据引用名（环境变量后缀，勿填明文密钥）'
      secret.required = !source
    }
    void devices().catch((e) => {
      if (!signal.aborted) message.textContent = e.message
    })
  }
  async function load() {
    const token = ++loading,
      result = await request('/sources')
    if (token !== loading || signal.aborted) return
    rows = result
    list.replaceChildren()
    el('option', '新增数据源', list).value = ''
    for (const r of rows)
      el('option', r.name + ' · ' + r.id + (r.enabled ? '' : '（停用）'), list).value = r.id
  }
  list.onchange = () => select(list.value)
  form.onsubmit = (e) => {
    e.preventDefault()
    void run(async () => {
      let parsedDevices
      if (sim) {
        try {
          parsedDevices = JSON.parse(seeds.value)
          if (!Array.isArray(parsedDevices)) throw new Error('设备种子须为 JSON 数组。')
        } catch (err) {
          throw new Error('设备种子 JSON 格式无效：' + (err instanceof Error ? err.message : String(err)))
        }
      }
      const config = sim
        ? {
            scenario: {
              devices: parsedDevices,
              gatewayAcceptance: accept.value === 'yes',
              acceptanceDelayMs: Number(acceptance.value),
              receipt: receipt.value,
              delayMs: Number(delay.value),
            },
          }
        : { baseUrl: url.value, secretRef: secret.value || '••••' }
      const row = await request('/sources', 'PUT', {
        id: id.value,
        name: name.value,
        enabled: enabled.checked,
        expectRevision: version,
        ...config,
      })
      await load()
      select(row.id)
      message.textContent = '已保存数据源 · r' + row.revision
    })
  }
  void run(async () => {
    await load()
    select('')
  })
  return () => {
    selection++
    loading++
    root.remove()
  }
}
