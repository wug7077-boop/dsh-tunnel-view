import { unwatchFile, watchFile } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const name = 'dialogue-lifecycle-fixture'
export const inject = ['loader']

// 实包验收只在临时 profile 内触发 Cordis 的真实停用流程。
export function apply(ctx) {
  const flag = fileURLToPath(new URL('./disable-dialogue-workbench', import.meta.url))
  const disable = current => {
    if (!current.nlink) return
    unwatchFile(flag, disable)
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.name === 'dsh-tunnel-view/dialogue-workbench')
    if (!entry) return console.error('未找到隔离工作台的 Cordis 条目。')
    ctx.loader.update(entry.id, { disabled: true }).catch(error => console.error(error))
  }
  ctx.effect(() => {
    watchFile(flag, { interval: 100, persistent: false }, disable)
    return () => unwatchFile(flag, disable)
  })
}
