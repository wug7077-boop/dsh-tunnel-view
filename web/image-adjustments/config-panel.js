import { announce, client, mountInstances } from '../plugin-instance-panels.js'

const id = 'image-adjustments'
export function mountPluginConfigPanel(host, options) {
  return mountInstances(host, options, id, (editor, row, signal, updated) => {
    editor.innerHTML = `<fieldset><legend>画质设置</legend>
      <p>当前大屏抗锯齿由本页 SMAA 控制。</p>
      <label><input type="checkbox" name="smaa"> SMAA 抗锯齿</label>
      <label><input type="checkbox" name="bloom"> Bloom 辉光</label>
      <button type="button" data-save>保存配置</button>
      <button type="button" data-reload hidden>重新加载最新修订</button>
      <output role="status"></output></fieldset>`
    const [smaa, bloom] = editor.querySelectorAll('input')
    const saveButton = editor.querySelector('[data-save]')
    const reloadButton = editor.querySelector('[data-reload]')
    const status = editor.querySelector('output')
    let saving = false
    const sync = data => {
      smaa.checked = Boolean(data.smaa)
      bloom.checked = Boolean(data.bloom)
    }
    sync(row)
    reloadButton.addEventListener('click', async () => {
      reloadButton.disabled = true
      try {
        const latest = await client(id, signal)('/instances/' + encodeURIComponent(row.id))
        updated(latest)
        sync(latest)
        reloadButton.hidden = true
        status.textContent = '已载入最新修订（r' + latest.revision + '）。'
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message
      } finally {
        reloadButton.disabled = false
      }
    }, { signal })
    saveButton.addEventListener('click', async () => {
      if (saving) return
      saving = true
      saveButton.disabled = true
      try {
        const saved = await client(id, signal)('/instances/' + encodeURIComponent(row.id), 'PUT',
          { expectRevision: row.revision, smaa: smaa.checked, bloom: bloom.checked })
        updated(saved)
        announce(id, saved.revision)
        reloadButton.hidden = true
        status.textContent = '已保存。'
      } catch (error) {
        if (!signal.aborted) {
          status.textContent = error.message
          if (error.status === 409) reloadButton.hidden = false
        }
      } finally {
        saving = false
        saveButton.disabled = false
      }
    }, { signal })
    return {
      // 编辑器没有单独的 setRevision；修订由 mountInstances 的 updated 回调同步。
      setRevision() {},
      isDirty: () => !saving && (smaa.checked !== Boolean(row.smaa) || bloom.checked !== Boolean(row.bloom)),
    }
  })
}
