import { connectPluginStorage, type PluginStorageConfig } from './plugin-storage.js'
import { openPluginInstanceStore, readLegacyRows } from './plugin-instance-store.js'
import { HttpDomainError } from './domain-error.js'

function legacyFlag(value: unknown, column: string): boolean {
  if (value === 0 || value === false) return false
  if (value === 1 || value === true) return true
  throw new Error('旧 image_adjustments.' + column + ' 须为 0 或 1。')
}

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
      const legacy = await readLegacyRows(q, remote, options.stateFile, 'image_adjustments',
        'SELECT container_id,smaa,bloom,revision FROM image_adjustments ORDER BY container_id')
      for (const row of legacy) {
        const { container_id: id, revision } = row
        if (typeof id !== 'string' || !id.trim()) throw new Error('旧 image_adjustments.container_id 为空或无效。')
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
          throw new Error('旧 image_adjustments.revision 须为正整数。')
        }
        const smaa = legacyFlag(row.smaa, 'smaa')
        const bloom = legacyFlag(row.bloom, 'bloom')
        const key = String(Number(smaa)) + Number(bloom)
        const group = groups.get(key) ?? { id: 'legacy-' + key, name: '迁移画质 ' + key,
          values: [smaa, bloom], bindings: [] }
        group.bindings.push({ id, revision })
        groups.set(key, group)
      }
      return [...groups.values()]
    },
  })
}
