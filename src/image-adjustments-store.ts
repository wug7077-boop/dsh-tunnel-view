import { connectPluginStorage, type PluginStorageConfig } from './plugin-storage.js'
import { openPluginInstanceStore, readLegacyRows } from './plugin-instance-store.js'
import { HttpDomainError } from './domain-error.js'

export async function openImageAdjustmentsStore(options: PluginStorageConfig) {
  return openPluginInstanceStore(await connectPluginStorage(options), {
    prefix: 'image_adjustment', columns: { smaa: 'BOOLEAN', bloom: 'BOOLEAN' },
    encode({ smaa = false, bloom = false }) {
      if (typeof smaa !== 'boolean' || typeof bloom !== 'boolean') throw new HttpDomainError(400, '画质开关值无效。')
      return [smaa, bloom]
    },
    decode: row => ({ smaa: Boolean(row.smaa), bloom: Boolean(row.bloom) }),
    async seed(q, remote) {
      const groups = new Map<string, { id: string; name: string; values: boolean[]; bindings: { id: string; revision: number }[] }>()
      groups.set('00', { id: 'default', name: '默认画质', values: [false, false], bindings: [] })
      const legacy = await readLegacyRows(q, remote, options.stateFile, 'image_adjustments', 'SELECT * FROM image_adjustments ORDER BY container_id')
      for (const row of legacy) {
        const key = String(row.smaa) + row.bloom
        const group = groups.get(key) ?? { id: 'legacy-' + key, name: '迁移画质 ' + key,
          values: [Boolean(row.smaa), Boolean(row.bloom)], bindings: [] }
        group.bindings.push({ id: String(row.container_id), revision: Number(row.revision) })
        groups.set(key, group)
      }
      return [...groups.values()]
    },
  })
}
