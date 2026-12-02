import { connectPluginStorage, type PluginStorageConfig, type Query } from './plugin-storage.js'
import { HttpDomainError } from './domain-error.js'
import type { ScenePreset } from './scene-types.js'

type Instance = { identity: ScenePreset; config: Record<string, unknown>; updatedAt?: string }
type Seed = { defaultId: string; entries: Map<string, Instance> }
type BindingSeed = { revision: number; containers: { id: string; presetId: string | null }[] }

export async function openEnvironmentStore(config: PluginStorageConfig, seed: () => Promise<Seed>) {
  const db = await connectPluginStorage(config)
  const prefix = db.remote ? 'tunnel_view.' : ''
  const instances = prefix + 'environment_instances'
  const bindings = prefix + 'environment_container_bindings'
  // 解绑后仍保留该容器的修订，避免旧标签页在重新绑定后覆盖新设置。
  const versions = prefix + 'environment_binding_versions'
  const migrations = prefix + 'environment_migrations'
  const write = <T>(operation: (q: Query) => Promise<T>) => db.transaction(async q => {
    if (db.remote) await q('SELECT pg_advisory_xact_lock(20261202, 88)')
    return operation(q)
  })
  try {
    await write(async q => {
      if (db.remote) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
      await q(`CREATE TABLE IF NOT EXISTS ${instances} (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        is_default BOOLEAN NOT NULL DEFAULT FALSE, config TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL)`)
      await q(`CREATE TABLE IF NOT EXISTS ${bindings} (container_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES ${instances}(id) ON DELETE RESTRICT, enabled BOOLEAN NOT NULL,
        revision INTEGER NOT NULL, updated_at TEXT NOT NULL)`)
      await q(`CREATE TABLE IF NOT EXISTS ${versions} (container_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)`)
      await q(`CREATE TABLE IF NOT EXISTS ${migrations} (id TEXT PRIMARY KEY)`)
      if ((await q(`SELECT id FROM ${instances} LIMIT 1`)).length) return
      const { entries, defaultId } = await seed()
      for (const { identity: { id, name, revision }, config, updatedAt } of entries.values()) {
        await q(`INSERT INTO ${instances} VALUES (?, ?, ?, ?, ?, ?)`, [id, name, id === defaultId, JSON.stringify(config), revision, updatedAt ?? new Date().toISOString()])
      }
    })
  } catch (error) { await db.close(); throw error }
  return {
    close: db.close,
    async originals(): Promise<Seed> {
      const rows = await db.transaction(q => q(`SELECT * FROM ${instances} ORDER BY is_default DESC, name, id`), true)
      return { defaultId: String(rows.find(row => row.is_default)!.id), entries: new Map(rows.map(row => {
        const identity = { id: String(row.id), name: String(row.name), revision: Number(row.revision) }
        return [identity.id, { identity, config: JSON.parse(String(row.config)) }]
      })) }
    },
    save(identity: ScenePreset, config: Record<string, unknown>, source?: ScenePreset) {
      return write(async q => {
        if (source && !(await q(`SELECT id FROM ${instances} WHERE id=? AND revision=?`, [source.id, source.revision])).length)
          throw new HttpDomainError(409, '预设修订已更新，请刷新后重试。')
        const { id, name, revision } = identity
        if ((await q(`SELECT id FROM ${instances} WHERE name=? AND id<>?`, [name, id])).length)
          throw new HttpDomainError(409, '环境实例名称已存在。')
        await q(`INSERT INTO ${instances} VALUES (?, ?, FALSE, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
          name=excluded.name, config=excluded.config, revision=excluded.revision, updated_at=excluded.updated_at`,
        [id, name, JSON.stringify(config), revision, new Date().toISOString()])
        return identity
      })
    },
    remove(id: string, revision: number) {
      return write(async q => {
        if ((await q(`SELECT container_id FROM ${bindings} WHERE instance_id=?`, [id])).length)
          throw new HttpDomainError(409, '预设仍被场景容器引用。')
        if (!(await q(`DELETE FROM ${instances} WHERE id=? AND revision=? AND NOT is_default RETURNING id`, [id, revision])).length)
          throw new HttpDomainError(409, '预设修订已更新或为默认预设。')
        return { id }
      })
    },
    async importBindings(readSeed: () => Promise<BindingSeed>) {
      const migrated = (q: Query) => q(`SELECT id FROM ${migrations} WHERE id='formal'`)
      if ((await db.transaction(migrated, true)).length) return
      const { containers, revision } = await readSeed()
      await write(async q => {
        if ((await migrated(q)).length) return
        for (const row of containers) {
          await q(`INSERT INTO ${versions} VALUES (?, ?) ON CONFLICT (container_id) DO NOTHING`, [row.id, revision])
          if (row.presetId) await q(`INSERT INTO ${bindings} VALUES (?, ?, TRUE, ?, ?) ON CONFLICT (container_id) DO NOTHING`,
            [row.id, row.presetId, revision, new Date().toISOString()])
        }
        await q(`INSERT INTO ${migrations} VALUES ('formal')`)
      })
    },
    unboundVersions() {
      return db.transaction(async q => new Map((await q(`SELECT container_id, revision FROM ${versions}`))
        .map(row => [String(row.container_id), Number(row.revision)])), true)
    },
    bindings() {
      return db.transaction(async q => (await q(`SELECT * FROM ${bindings} ORDER BY container_id`)).map(row => ({
        id: String(row.container_id), presetId: String(row.instance_id), enabled: Boolean(row.enabled), revision: Number(row.revision),
      })), true)
    },
    bind(id: string, preset: string | null, enabled: boolean, expected: unknown) {
      return write(async q => {
        const [current] = await q(`SELECT revision FROM ${versions} WHERE container_id=?`, [id])
        const revision = Number(current?.revision ?? 1)
        if (revision !== expected) throw new HttpDomainError(409, '容器绑定已更新，请刷新后重试。')
        await q(`INSERT INTO ${versions} VALUES (?, ?) ON CONFLICT (container_id) DO UPDATE SET revision=excluded.revision`,
          [id, revision + 1])
        if (preset === null) await q(`DELETE FROM ${bindings} WHERE container_id=?`, [id])
        else {
          if (!(await q(`SELECT id FROM ${instances} WHERE id=?`, [preset])).length) throw new HttpDomainError(404, '找不到该环境预设。')
          await q(`INSERT INTO ${bindings} VALUES (?, ?, ?, ?, ?) ON CONFLICT (container_id) DO UPDATE SET
            instance_id=excluded.instance_id, enabled=excluded.enabled, revision=excluded.revision, updated_at=excluded.updated_at`,
          [id, preset, enabled, revision + 1, new Date().toISOString()])
        }
      })
    },
    cleanup: (id: string, expected?: number) => write(async q => {
      if (expected !== undefined) {
        const [row] = await q(`SELECT revision FROM ${bindings} WHERE container_id=?`, [id])
        if (!row || Number(row.revision) !== expected) return
      }
      await q(`DELETE FROM ${bindings} WHERE container_id=?`, [id])
      await q(`DELETE FROM ${versions} WHERE container_id=?`, [id])
    }),
  }
}
