import { announce, client, mountInstances } from '../plugin-instance-panels.js'

const id = 'image-adjustments'
export function mountPluginConfigPanel(host, options) {
  return mountInstances(host, options, id, (editor, row, signal, updated) => {
    editor.innerHTML = `<fieldset><legend>画质设置</legend>
      <label><input type="checkbox" name="smaa"> SMAA 抗锯齿</label>
      <label><input type="checkbox" name="bloom"> Bloom 辉光</label>
      <button type="button">保存配置</button><output role="status"></output></fieldset>`
    const [smaa, bloom] = editor.querySelectorAll('input')
    const status = editor.querySelector('output')
    smaa.checked = row.smaa
    bloom.checked = row.bloom
    editor.querySelector('button').addEventListener('click', async () => {
      try {
        const saved = await client(id, signal)('/instances/' + encodeURIComponent(row.id), 'PUT',
          { expectRevision: row.revision, smaa: smaa.checked, bloom: bloom.checked })
        updated(saved)
        announce(id, saved.revision)
        status.textContent = '已保存。'
      } catch (error) { if (!signal.aborted) status.textContent = error.message }
    }, { signal })
  })
}
