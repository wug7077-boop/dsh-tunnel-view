import { connectPluginStorage, type PluginStorageConfig } from './plugin-storage.js'
import { openPluginInstanceStore, readLegacyRows } from './plugin-instance-store.js'
import { HttpDomainError } from './domain-error.js'
import { defaultViewportInteractionConfig, parseViewportInteractionConfig, resolveViewportInteractionConfig } from './viewport-interaction-rules.js'

export async function openViewportInteractionStore(options: PluginStorageConfig) {
  const db = await connectPluginStorage(options)
  return openPluginInstanceStore(db, {
    prefix: 'viewport_interaction', columns: { config: db.remote ? 'JSONB' : 'TEXT' },
    encode({ config = defaultViewportInteractionConfig() }) {
      const parsed = parseViewportInteractionConfig(config)
      if (Object.keys(parsed.containerOverrides).length) throw new HttpDomainError(400, '实例不接受容器覆盖。')
      return [JSON.stringify(parsed)]
    },
    decode: row => ({ config: parseViewportInteractionConfig(typeof row.config === 'string' ? JSON.parse(row.config) : row.config) }),
    async seed(q, remote) {
      const [legacy] = await readLegacyRows(q, remote, options.stateFile, 'viewport_interaction_config',
        'SELECT body,revision FROM viewport_interaction_config WHERE id=1')
      const policy = legacy ? parseViewportInteractionConfig(JSON.parse(String(legacy.body))) : defaultViewportInteractionConfig()
      const revision = Number(legacy?.revision ?? 1)
      const serialized = (id?: string) => JSON.stringify({ ...resolveViewportInteractionConfig(policy, id), containerOverrides: {} })
      const base = serialized()
      const groups = new Map<string, { id: string; name: string; values: string[]; revision: number; bindings: { id: string; revision: number }[] }>()
      groups.set(base, { id: 'default', name: '默认交互', values: [base], revision, bindings: [] })
      for (const id of Object.keys(policy.containerOverrides)) {
        const value = serialized(id)
        const group = groups.get(value) ?? { id: 'legacy-' + groups.size, name: '迁移交互 ' + groups.size, values: [value], revision, bindings: [] }
        group.bindings.push({ id, revision })
        groups.set(value, group)
      }
      return [...groups.values()]
    },
  })
}
