import { client, announce } from '../plugin-instance-panels.js'

export async function mountPluginConfigPanel(host, { signal }) {
  const request = client('vegetation', signal)
  host.innerHTML = '<fieldset><legend>植被方案</legend><label>已有方案 <select></select></label> <label>方案名称 <input maxlength="180"></label> <button type="button">新建</button> <button type="button" value="copy">复制</button><output role="status"></output></fieldset><a href="/twin/vegetation-config">编辑默认方案与预设</a>'
  const bar = host.querySelector('fieldset'), select = bar.querySelector('select'), input = bar.querySelector('input')
  const status = bar.querySelector('output')
  async function refresh(selected) {
    const { instances, revision } = await request('/instances')
    select.replaceChildren(...instances.map(i => new Option(i.name, i.id)))
    select.value = selected ?? 'default'
    return revision
  }
  let revision = await refresh()
  bar.addEventListener('click', async event => {
    const button = event.target.closest('button')
    if (!button) return
    bar.disabled = true
    try {
      const saved = await request('/instances', 'POST', { expectRevision: revision, name: input.value,
        ...(button.value === 'copy' && { copyFromInstanceId: select.value }) })
      announce('vegetation', saved.revision)
      revision = await refresh(saved.id)
      status.textContent = '方案已保存。'
    } catch (error) {
      if (signal.aborted) return
      status.textContent = error.message
      try {
        revision = await refresh(select.value)
      } catch (recoveryError) {
        if (!signal.aborted) status.textContent = error.message + ' 刷新失败：' + recoveryError.message
      }
    } finally { bar.disabled = false }
  }, { signal })
}
