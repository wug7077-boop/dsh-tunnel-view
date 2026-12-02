import { resolve } from 'node:path'
import { initializePluginTables, joinPluginTransaction, connectPluginStorage, type PluginStorageConfig, type Query, type Row } from './plugin-storage.js'
import { HttpDomainError } from './domain-error.js'
import { loadStageCatalog } from './scene-stage-catalog.js'
import { readHistoricalEnvironmentBindings } from './scene-environment-bindings.js'
import { loadFormalCatalog, environmentContainers } from './formal-scene-directory.js'
import type { FormalBindingSeed, PresetReferenceProvider, StageReferenceSource } from './scene-environment-contract.js'
import type { ScenePreset } from './scene-types.js'

type Instance = { identity: ScenePreset; config: Record<string, unknown>; updatedAt?: string }
type Seed = { defaultId: string; entries: Map<string, Instance> }

function bindingRevision(row: Row | undefined, generation?: string) {
  // A different live generation has a new initial revision even if cleanup ran while this plugin was offline.
  return Number(row?.revision ?? 1) + Number(Boolean(row && (row.container_generation ?? undefined) !== generation))
}

export async function openEnvironmentStore(config: PluginStorageConfig & { environmentBindingsFile?: string; formalCatalogFile?: string }, seed: () => Promise<Seed>) {
  const db = await connectPluginStorage(config)
  const prefix = db.remote ? 'tunnel_view.' : ''
  const instances = prefix + 'environment_instances'
  const bindings = prefix + 'environment_container_bindings'
  const versions = prefix + 'environment_binding_versions'
  const migrations = prefix + 'environment_migrations'
  const directory = prefix + 'environment_binding_directory'
  const sources = prefix + 'environment_stage_sources'
  const pending = prefix + 'environment_pending_formal'
  const write = <T>(operation: (q: Query) => Promise<T>) => joinPluginTransaction(db, async q => {
    if (db.remote) await q('SELECT pg_advisory_xact_lock(20261202, 88)')
    return operation(q)
  })
  const bumpDirectory = (q: Query) => q(`UPDATE ${directory} SET revision=revision+1 WHERE id=1`)
  const matchesSource = (row: Row, source: StageReferenceSource) => row.catalog === resolve(source.catalogFile) &&
    row.editable === (source.editableCatalogFile ? resolve(source.editableCatalogFile) : null)
  async function stageReferences(q: Query, online?: PresetReferenceProvider) {
    // 持久登记在插件卸载后仍有效。只有当前宿主的在线验证目录能覆盖后备目录。
    const filter = online ? "WHERE source <> 'stage-fallback'" : ''
    const catalogs = await q(`SELECT DISTINCT catalog, editable FROM ${sources} ${filter} ORDER BY catalog, editable`)
    const rows = await Promise.all(catalogs.map(async source => {
      const { containers, revision } = await loadStageCatalog(String(source.catalog), source.editable ? String(source.editable) : undefined)
      const editable = Boolean(online?.catalogSource && source.editable && matchesSource(source, online.catalogSource))
      return containers.map(({ id, name, enabled, presetId }) => ({ id, name, enabled, presetId, revision, kind: 'stage', editable }))
    }))
    return rows.flat()
  }
  async function pendingReferences(q: Query) {
    const [source] = await q(`SELECT * FROM ${pending} WHERE id=1`)
    if (!source) return []
    const { revision, overrides } = await readHistoricalEnvironmentBindings(source.bindings_file ? String(source.bindings_file) : undefined)
    const defaults = source.catalog_file ? environmentContainers(await loadFormalCatalog(String(source.catalog_file))) : []
    // 世代由正式目录上线后判定。在此之前保留默认值和历史覆盖引用的实例。
    const candidates = [...Object.entries(overrides), ...defaults.map(c => [c.id, c.presetId] as const)]
    return candidates.flatMap(([id, presetId]) => presetId ? [{ id, name: id, presetId, revision, kind: 'formal', enabled: true, editable: false }] : [])
  }
  const migrated = (q: Query) => q(`SELECT id FROM ${migrations} WHERE id='formal-2'`)
  async function initialize(q: Query) {
    if (db.remote) await q('SELECT pg_advisory_xact_lock(20261202, 88)')
    if (!db.remote || !(await q("SELECT to_regclass('tunnel_view.environment_migrations') AS t"))[0].t) {
      await q(`CREATE TABLE IF NOT EXISTS ${migrations} (id TEXT PRIMARY KEY)`)
    }
    if (!(await q(`SELECT id FROM ${migrations} WHERE id='schema-2'`)).length) {
      // Rebuild both sides of the FK in one transaction, including when upgrading a populated SQLite database.
      const existing = db.remote ? (await q("SELECT to_regclass('tunnel_view.environment_instances') AS t"))[0].t
        : (await q("SELECT name FROM sqlite_master WHERE type='table' AND name='environment_instances'")).length
      if (existing && db.remote) {
        // Preserve PostgreSQL grants and foreign keys when upgrading in place.
        await q(`ALTER TABLE ${instances} DROP CONSTRAINT IF EXISTS environment_instances_name_key,
          ALTER COLUMN config TYPE JSONB USING config::jsonb, ALTER COLUMN revision SET DEFAULT 1,
          ALTER COLUMN updated_at SET DEFAULT CURRENT_TIMESTAMP`)
        await q(`ALTER TABLE ${bindings} ADD COLUMN container_generation TEXT, ALTER COLUMN enabled SET DEFAULT TRUE,
          ALTER COLUMN revision SET DEFAULT 1, ALTER COLUMN updated_at SET DEFAULT CURRENT_TIMESTAMP`)
      } else {
        if (existing) {
          await q(`ALTER TABLE ${bindings} RENAME TO environment_old_bindings`)
          await q(`ALTER TABLE ${instances} RENAME TO environment_old_instances`)
        }
        await q(`CREATE TABLE ${instances} (id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default BOOLEAN NOT NULL DEFAULT FALSE,
          config ${db.remote ? 'JSONB' : 'TEXT'} NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
        await q(`CREATE TABLE ${bindings} (container_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES ${instances}(id) ON DELETE RESTRICT,
          enabled BOOLEAN NOT NULL DEFAULT TRUE, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, container_generation TEXT)`)
        if (existing) {
          await q(`INSERT INTO ${instances} SELECT * FROM environment_old_instances`)
          await q(`INSERT INTO ${bindings} (container_id,instance_id,enabled,revision,updated_at) SELECT * FROM environment_old_bindings`)
          await q('DROP TABLE environment_old_bindings')
          await q('DROP TABLE environment_old_instances')
        }
      }
      if (existing) await q(`ALTER TABLE ${versions} ADD COLUMN container_generation TEXT`)
      else await q(`CREATE TABLE ${versions} (container_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, container_generation TEXT)`)
      await q(`ALTER TABLE ${versions} ADD COLUMN cleaned BOOLEAN NOT NULL DEFAULT FALSE`)
      await q(`CREATE TABLE ${directory} (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)`)
      await q(`INSERT INTO ${directory} SELECT 1, COALESCE(MAX(revision),1) FROM ${versions}`)
      await q(`CREATE TABLE ${sources} (source TEXT PRIMARY KEY, catalog TEXT NOT NULL, editable TEXT)`)
      await q(`INSERT INTO ${migrations} VALUES ('schema-2')`)
    }
    if (!db.remote || !(await q("SELECT to_regclass('tunnel_view.environment_pending_formal') AS t"))[0].t) {
      await q(`CREATE TABLE IF NOT EXISTS ${pending} (id INTEGER PRIMARY KEY, bindings_file TEXT, catalog_file TEXT)`)
    }
    if ((config.environmentBindingsFile || config.formalCatalogFile) && !(await migrated(q)).length)
      await q(`INSERT INTO ${pending} VALUES (1,?,?) ON CONFLICT (id) DO UPDATE SET
        bindings_file=COALESCE(excluded.bindings_file,environment_pending_formal.bindings_file),
        catalog_file=COALESCE(excluded.catalog_file,environment_pending_formal.catalog_file)`,
      [config.environmentBindingsFile ? resolve(config.environmentBindingsFile) : null, config.formalCatalogFile ? resolve(config.formalCatalogFile) : null])
    if ((await q(`SELECT id FROM ${instances} LIMIT 1`)).length) return
    const { entries, defaultId } = await seed()
    for (const { identity: { id, name, revision }, config, updatedAt } of entries.values()) {
      await q(`INSERT INTO ${instances} VALUES (?, ?, ?, ?, ?, ?)`, [id, name, id === defaultId, JSON.stringify(config), revision, updatedAt ?? new Date().toISOString()])
    }
  }
  try {
    await initializePluginTables(db, 'dsh-tunnel-view.environment.init', initialize)
  } catch (error) { await db.close(); throw error }
  return {
    close: db.close,
    async originals(): Promise<Seed> {
      const rows = await db.transaction(q => q(`SELECT * FROM ${instances} ORDER BY is_default DESC, name, id`), true)
      return { defaultId: String(rows.find(row => row.is_default)!.id), entries: new Map(rows.map(row => {
        const identity = { id: String(row.id), name: String(row.name), revision: Number(row.revision) }
        return [identity.id, { identity, config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config }]
      })) }
    },
    save(identity: ScenePreset, config: Record<string, unknown>, source?: ScenePreset) {
      return write(async q => {
        if (source && !(await q(`SELECT id FROM ${instances} WHERE id=? AND revision=?`, [source.id, source.revision])).length)
          throw new HttpDomainError(409, '预设修订已更新，请刷新后重试。')
        const { id, name, revision } = identity
        if ((source?.id !== id || source.name !== name) && (await q(`SELECT id FROM ${instances} WHERE name=? AND id<>?`, [name, id])).length)
          throw new HttpDomainError(409, '环境实例名称已存在。')
        await q(`INSERT INTO ${instances} VALUES (?, ?, FALSE, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
          name=excluded.name, config=excluded.config, revision=excluded.revision, updated_at=excluded.updated_at`,
        [id, name, JSON.stringify(config), revision, new Date().toISOString()])
        return identity
      })
    },
    registerStageSource({ catalogFile, editableCatalogFile }: StageReferenceSource, offline = false) {
      const catalog = resolve(catalogFile)
      const editable = editableCatalogFile ? resolve(editableCatalogFile) : null
      return write(async q => {
        if (!offline) await q(`DELETE FROM ${sources} WHERE source NOT IN ('stage','stage-fallback')`)
        await q(`INSERT INTO ${sources} VALUES (?, ?, ?) ON CONFLICT (source) DO UPDATE SET catalog=excluded.catalog,editable=excluded.editable`,
          [offline ? 'stage-fallback' : 'stage', catalog, editable])
      })
    },
    stageReferences: (online?: PresetReferenceProvider) => db.transaction(q => stageReferences(q, online), true),
    pendingReferences: () => db.transaction(pendingReferences, true),
    withStageWrite<T>(source: StageReferenceSource, presetId: unknown, operation: () => Promise<T>) {
      return write(async q => {
        const [current] = await q(`SELECT * FROM ${sources} WHERE source='stage'`)
        if (!current || !matchesSource(current, source)) throw new HttpDomainError(409, '验证场景目录已更换，请刷新后重试。')
        if (presetId !== null && (typeof presetId !== 'string' || !(await q(`SELECT id FROM ${instances} WHERE id=?`, [presetId])).length))
          throw new HttpDomainError(400, '所选环境预设不存在。')
        return operation()
      })
    },
    remove(id: string, revision: number, onlineStage: () => PresetReferenceProvider | undefined) {
      return write(async q => {
        if ((await q(`SELECT container_id FROM ${bindings} WHERE instance_id=?`, [id])).length ||
            (await pendingReferences(q)).some(row => row.presetId === id)) throw new HttpDomainError(409, '预设仍被场景容器引用。')
        if (!(await q(`DELETE FROM ${instances} WHERE id=? AND revision=? AND NOT is_default RETURNING id`, [id, revision])).length)
          throw new HttpDomainError(409, '预设修订已更新或为默认预设。')
        // 目录读取期间插件可能卸载。提交前按仍在线的登记复核，否则回滚删除。
        let provider: PresetReferenceProvider | undefined
        do {
          provider = onlineStage()
          if ((await stageReferences(q, provider)).some(row => row.presetId === id))
            throw new HttpDomainError(409, '预设仍被场景容器引用。')
        } while (provider && provider !== onlineStage())
        return { id }
      })
    },
    importComplete: async () => Boolean((await db.transaction(migrated, true)).length),
    async importBindings(readSeed: (file?: string, catalog?: string) => Promise<FormalBindingSeed>) {
      await write(async q => {
        if ((await migrated(q)).length) return
        const [source] = await q(`SELECT * FROM ${pending} WHERE id=1`)
        const { containers, revision } = await readSeed(source?.bindings_file ? String(source.bindings_file) : undefined,
          source?.catalog_file ? String(source.catalog_file) : undefined)
        const upgrading = (await q(`SELECT id FROM ${migrations} WHERE id='formal'`)).length > 0
        for (const row of containers) {
          const generation = row.generation ?? null
          const [seen] = await q(`SELECT * FROM ${versions} WHERE container_id=?`, [row.id])
          if (upgrading && seen) {
            const [old] = await q(`SELECT * FROM ${bindings} WHERE container_id=?`, [row.id])
            const historical = row.historicalOverride
            const untouched = historical && Number(seen.revision) === revision && (old?.instance_id ?? null) === historical.presetId
            if (untouched && historical.generation !== generation) {
              // An older importer copied a retired override. Restore this lifetime's default and fence its old revision.
              await q(`DELETE FROM ${bindings} WHERE container_id=?`, [row.id])
              await q(`UPDATE ${versions} SET container_generation=?,revision=revision+1 WHERE container_id=?`, [generation, row.id])
              if (row.presetId) await q(`INSERT INTO ${bindings} VALUES (?, ?, TRUE, ?, ?, ?)`,
                [row.id, row.presetId, revision + 1, new Date().toISOString(), generation])
              await bumpDirectory(q)
            } else if (generation && (row.legacyEnvironment || untouched)) {
              // Attribute untagged rows only when the original directory or the historical file proves ownership.
              for (const table of [bindings, versions])
                await q(`UPDATE ${table} SET container_generation=? WHERE container_id=? AND container_generation IS NULL`, [generation, row.id])
            }
          } else {
            // A directory read may already have observed this generation; preserve edits made since that read.
            if (seen && (Number(seen.revision) !== 1 || seen.cleaned || seen.container_generation !== generation)) continue
            await q(`INSERT INTO ${versions} (container_id,revision,container_generation) VALUES (?, ?, ?)
              ON CONFLICT (container_id) DO UPDATE SET revision=excluded.revision`, [row.id, revision, generation])
            if (row.presetId) await q(`INSERT INTO ${bindings} VALUES (?, ?, TRUE, ?, ?, ?) ON CONFLICT (container_id) DO NOTHING`,
              [row.id, row.presetId, revision, new Date().toISOString(), generation])
          }
        }
        await q(`UPDATE ${directory} SET revision=? WHERE revision<?`, [revision, revision])
        await q(`INSERT INTO ${migrations} VALUES ('formal-2')`)
        await q(`DELETE FROM ${pending} WHERE id=1`)
      })
    },
    async observe(live: readonly { id: string; generation?: string }[], observed: Map<string, Row>) {
      const changes = live.filter(c => {
        const row = observed.get(c.id)
        return !row || row.cleaned || (row.container_generation ?? undefined) !== c.generation
      })
      if (!changes.length) return false
      await write(async q => {
        for (const { id, generation } of changes) {
          const before = observed.get(id)
          const [current] = await q(`SELECT * FROM ${versions} WHERE container_id=?`, [id])
          if (current?.revision !== before?.revision || current?.cleaned !== before?.cleaned) continue
          const revision = bindingRevision(current, generation)
          await q(`INSERT INTO ${versions} (container_id,revision,container_generation,cleaned) VALUES (?,?,?,FALSE)
            ON CONFLICT (container_id) DO UPDATE SET revision=excluded.revision,container_generation=excluded.container_generation,cleaned=FALSE`,
            [id, revision, generation ?? null])
          if (current && revision !== Number(current.revision)) await bumpDirectory(q)
        }
      })
      return true
    },
    snapshot() {
      return db.transaction(async q => ({
        revision: Number((await q(`SELECT revision FROM ${directory} WHERE id=1`))[0].revision),
        versions: new Map((await q(`SELECT * FROM ${versions}`)).map(row => [String(row.container_id), row])),
        bindings: (await q(`SELECT * FROM ${bindings} ORDER BY container_id`)).map(row => ({
          id: String(row.container_id), generation: row.container_generation ? String(row.container_generation) : undefined,
          presetId: String(row.instance_id), enabled: Boolean(row.enabled), revision: Number(row.revision),
        })),
      }), true)
    },
    bind(id: string, generation: string | undefined, preset: string | null, enabled: boolean, expected: unknown, catalogRevision: boolean, validate: () => Promise<void>) {
      return write(async q => {
        const [current] = await q(`SELECT * FROM ${versions} WHERE container_id=?`, [id])
        if (!current || current.cleaned || (current.container_generation ?? undefined) !== generation)
          throw new HttpDomainError(409, '容器已删除或重建，请刷新后重试。')
        const revision = Number(current.revision)
        const compare = catalogRevision ? Number((await q(`SELECT revision FROM ${directory} WHERE id=1`))[0].revision) : revision
        if (compare !== expected) throw new HttpDomainError(409, '容器绑定已更新，请刷新后重试。')
        await q(`UPDATE ${versions} SET revision=? WHERE container_id=?`, [revision + 1, id])
        if (preset === null) await q(`DELETE FROM ${bindings} WHERE container_id=?`, [id])
        else {
          if (!(await q(`SELECT id FROM ${instances} WHERE id=?`, [preset])).length) throw new HttpDomainError(404, '找不到该环境预设。')
          await q(`INSERT INTO ${bindings} VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (container_id) DO UPDATE SET
            instance_id=excluded.instance_id, enabled=excluded.enabled, revision=excluded.revision, updated_at=excluded.updated_at, container_generation=excluded.container_generation`,
          [id, preset, enabled, revision + 1, new Date().toISOString(), generation ?? null])
        }
        await bumpDirectory(q)
        await validate()
      })
    },
    cleanup: (id: string, expected?: number) => write(async q => {
      if (expected !== undefined) {
        const [row] = await q(`SELECT revision FROM ${bindings} WHERE container_id=?`, [id])
        if (!row || Number(row.revision) !== expected) return
      }
      const [current] = await q(`SELECT cleaned FROM ${versions} WHERE container_id=?`, [id])
      if (current?.cleaned) return
      await q(`DELETE FROM ${bindings} WHERE container_id=?`, [id])
      await q(`INSERT INTO ${versions} VALUES (?, 2, NULL, TRUE) ON CONFLICT (container_id) DO UPDATE SET revision=environment_binding_versions.revision+1,cleaned=TRUE`, [id])
      await bumpDirectory(q)
    }),
  }
}
