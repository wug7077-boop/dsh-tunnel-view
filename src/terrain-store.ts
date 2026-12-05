import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile, readlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { HttpDomainError } from './domain-error.js'
import { inspectGlbStream, type GlbMesh, type Bounds } from './glb-inspect.js'
import { terrainApiPath, terrainExtensionModuleUrl, type PublishedTerrainModel, type ResolvedContainerTerrain } from './terrain-contract.js'
import { normalizeInstanceParameters, type TerrainInstanceParameters } from './terrain-rules.js'
import { connectTerrainStorage, ensureTerrainInstanceNames, migrateTerrainBindings, requireTerrainReference, terrainColumns, type Query, type Row, type TerrainStorage, type TerrainStorageConfig } from './terrain-storage.js'

export const defaultMaxUploadBytes = 1024 ** 3
const defaultTransform = { upAxis: 'y', forwardAxis: 'z', scale: 1, offset: [0, 0, 0] }
const assetUrl = (id: number) => terrainApiPath + '/assets/' + id
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const missingModel = () => new HttpDomainError(404, '地形模型不存在。')
const missingVersion = () => new HttpDomainError(404, '地形版本不存在。')
const currentVersion = () => new HttpDomainError(409, '当前发布版本不能删除，请先切换当前版本，或删除整个地形模型。')
const modelBusy = () => new HttpDomainError(409, '地形模型正在处理引用或删除请求，请稍后重试。')
const conflict = () => new HttpDomainError(409, '地形记录已变更，请刷新后重试。')
const missingObject = (error: unknown) => ['ENOENT', 'NoSuchKey', 'NotFound'].includes((error as NodeJS.ErrnoException).code ?? '')

// A disconnected DB session or an old timestamp does not prove that an external writer has stopped.
const processNamespace = Promise.all([readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readlink('/proc/self/ns/pid')])
  .then(([boot, namespace]) => boot.trim() + '/' + namespace, () => null)
const settledClaims = new Set<string>()

function reclaimableClaim(token: string, namespace: string | null) {
  if (settledClaims.has(token)) return true
  const [origin, pid] = token.split('|')
  if (!namespace || origin !== namespace || !/^[1-9]\d*$/.test(pid)) return false
  try { process.kill(Number(pid), 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

function label(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 255) throw new HttpDomainError(400, field + '无效。')
  return value.trim()
}

function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpDomainError(400, 'expectRevision 须为非负整数。')
  return value
}

function json<T>(field: unknown): T {
  return typeof field === 'string' ? JSON.parse(field) : field as T
}

function model(row: Row) {
  return {
    id: Number(row.id), name: String(row.name), currentVersionId: row.current_version_id === null ? null : Number(row.current_version_id),
    revision: Number(row.revision),
  }
}

function version(row: Row) {
  return {
    id: Number(row.id), modelId: Number(row.model_id), version: String(row.version), fileSize: Number(row.file_size),
    sha256: String(row.sha256), revision: Number(row.revision), meshes: json<GlbMesh[]>(row.meshes), bounds: json<Bounds | null>(row.bounds),
    transform: json<ResolvedContainerTerrain['asset']['transform']>(row.transform),
  }
}

const defaultInstance = {
  modelId: null, position: [0, 0, 0], rotation: [0, 0, 0],
  bend: { enabled: false, bendStart: 500, radius: 10000, fadeStart: 20000, fadeEnd: 30000 },
}

function binding(row: Row) {
  return { containerId: String(row.container_id), instanceId: String(row.instance_id), enabled: Boolean(row.enabled), revision: Number(row.revision) }
}

function instance(row: Row) {
  return {
    id: String(row.id), name: String(row.name), revision: Number(row.revision), modelId: row.model_id === null ? null : Number(row.model_id),
    meshPattern: row.mesh_pattern === null ? undefined : String(row.mesh_pattern),
    position: json<TerrainInstanceParameters['position']>(row.position), rotation: json<TerrainInstanceParameters['rotation']>(row.rotation),
    bend: json<TerrainInstanceParameters['bend']>(row.bend),
  }
}

export async function openTerrainStore(config: TerrainStorageConfig = {}) {
  const max = config.maxUploadBytes ?? defaultMaxUploadBytes
  if (!Number.isSafeInteger(max) || max <= 0) throw new Error('terrain.maxUploadBytes 须为正整数。')
  const storage = await connectTerrainStorage(config)
  const store = new TerrainStore(storage, max)
  try { await store.init(); return store }
  catch (error) { await storage.close(); throw error }
}

export class TerrainStore {
  private closed = false
  private readonly models: string
  private readonly versions: string
  private readonly instances: string
  private readonly bindings: string

  constructor(private readonly storage: TerrainStorage, readonly maxUploadBytes: number) {
    const prefix = storage.remote ? 'tunnel_view.' : ''
    this.models = prefix + 'terrain_models'
    this.versions = prefix + 'terrain_versions'
    this.instances = prefix + 'terrain_instances'
    this.bindings = prefix + 'terrain_container_bindings'
  }

  get mode() { return this.storage.remote ? 'PostgreSQL + MinIO' : 'SQLite' }

  private createTables() {
    const { remote } = this.storage
    const pk = remote ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'
    const doc = remote ? 'JSONB' : 'TEXT'
    const timestamp = remote ? 'TIMESTAMPTZ' : 'TEXT'
    return this.storage.transaction(async q => {
      let bindingColumns = await terrainColumns(q, this.bindings, remote)
      if (remote && bindingColumns.size && !bindingColumns.get('instance_id')) {
        // A competing installer may finish the upgrade while waiting for the old writers.
        await q(`LOCK TABLE ${this.bindings} IN ACCESS EXCLUSIVE MODE`)
        bindingColumns = await terrainColumns(q, this.bindings, remote)
      }
      const modelColumns = await terrainColumns(q, this.models, remote)
      if (modelColumns.size && !modelColumns.has('pending_claim')) {
        await q(`ALTER TABLE ${this.models} ADD COLUMN ${remote ? 'IF NOT EXISTS ' : ''}pending_claim TEXT`)
      }
      const instanceColumns = await terrainColumns(q, this.instances, remote)
      const existing = instanceColumns.size > 0
      const modern = bindingColumns.has('instance_id')
      const legacy = bindingColumns.has('model_id')
      const checkColumns = (table: string, columns: Map<string, boolean>, required: string[]) => {
        const missing = required.filter(name => !columns.has(name))
        if (missing.length) throw new Error(`地形仓储结构不兼容：${table} 缺少 ${missing.join(', ')}。`)
      }
      const parameters = ['model_id', 'mesh_pattern', 'position', 'rotation', 'bend']
      if (existing) {
        checkColumns(this.instances, instanceColumns, ['id', 'name', ...parameters, 'revision', 'updated_at'])
        await requireTerrainReference(q, remote, this.instances, 'model_id', this.models)
        await ensureTerrainInstanceNames(q, remote, this.instances)
      }
      if (bindingColumns.size) {
        if (modern === legacy || (modern && !existing)) throw new Error('地形仓储结构不兼容：无法识别绑定表或其引用的实例表。')
        checkColumns(this.bindings, bindingColumns, ['container_id', 'enabled', 'revision', 'updated_at', ...(modern ? ['instance_id'] : parameters)])
      }
      if (modern) {
        await requireTerrainReference(q, remote, this.bindings, 'instance_id', this.instances)
        if (bindingColumns.get('instance_id')) return
      }
      if (remote) {
        const [schema] = await q("SELECT to_regnamespace('tunnel_view') IS NOT NULL AS schema_exists")
        if (!schema.schema_exists) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
        if (modern) {
          await q(`ALTER TABLE ${this.bindings} ALTER COLUMN instance_id DROP NOT NULL`)
          return
        }
      }
      await q(`CREATE TABLE IF NOT EXISTS ${this.models} (id ${pk}, name TEXT NOT NULL UNIQUE, current_version_id BIGINT,
        revision INTEGER NOT NULL DEFAULT 1, deleting BOOLEAN NOT NULL DEFAULT FALSE, pending_claim TEXT,
        created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await q(`CREATE TABLE IF NOT EXISTS ${this.versions} (id ${pk}, model_id BIGINT NOT NULL REFERENCES ${this.models}(id) ON DELETE CASCADE,
        version TEXT NOT NULL, file_size BIGINT NOT NULL, sha256 TEXT, object_key TEXT NOT NULL UNIQUE, upload_token TEXT,
        meshes ${doc} NOT NULL DEFAULT '[]', bounds ${doc}, transform ${doc} NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        reserved_revision INTEGER NOT NULL, cleanup_pending BOOLEAN NOT NULL DEFAULT FALSE, notes TEXT, created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(model_id, version))`)
      if (!existing) {
        await q(`CREATE TABLE ${this.instances} (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
        model_id BIGINT REFERENCES ${this.models}(id) ON DELETE RESTRICT, mesh_pattern TEXT, position ${doc} NOT NULL,
        rotation ${doc} NOT NULL, bend ${doc} NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      }
      if (!existing || (legacy && !(await q(`SELECT id FROM ${this.instances} LIMIT 1`)).length)) {
        await this.insertInstance(q, 'default', '默认地形', defaultInstance)
      }
      const target = bindingColumns.size ? this.bindings + '_revisions' : this.bindings
      await q(`CREATE TABLE ${target} (container_id TEXT PRIMARY KEY, instance_id TEXT REFERENCES ${this.instances}(id) ON DELETE RESTRICT,
        enabled BOOLEAN NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      if (legacy) {
        await migrateTerrainBindings(q, this.bindings, this.instances, target)
      } else if (modern) {
        const fields = 'container_id, instance_id, enabled, revision, updated_at'
        await q(`INSERT INTO ${target} (${fields}) SELECT ${fields} FROM ${this.bindings}`)
        await q(`DROP TABLE ${this.bindings}`)
        await q(`ALTER TABLE ${target} RENAME TO terrain_container_bindings`)
      }
    })
  }

  async init() {
    try {
      await this.createTables()
    } catch (error) {
      // Concurrent first installs can collide on PostgreSQL's schema/type/relation indexes even with
      // IF NOT EXISTS. The winner commits all terrain tables together; recheck them in a fresh transaction.
      const code = (error as NodeJS.ErrnoException).code
      if (!this.storage.remote || !['23505', '42P06', '42P07', '42710'].includes(code ?? '')) throw error
      await this.createTables()
    }
    // Retry durable compensations. A token being consumed alone does not mean the upload has failed:
    // another server may still be streaming it.
    const discarded = await this.storage.transaction(q => q(`SELECT id, object_key FROM ${this.versions} WHERE cleanup_pending`), true)
    for (const row of discarded) await this.discardUpload(Number(row.id), String(row.object_key))
    const claims = await this.storage.transaction(q => q(`SELECT id, pending_claim FROM ${this.models} WHERE pending_claim IS NOT NULL`), true)
    const namespace = await processNamespace
    for (const row of claims) {
      if (reclaimableClaim(String(row.pending_claim), namespace)) await this.releaseClaim(Number(row.id), String(row.pending_claim))
    }
    // Finish physical deletion if the previous process stopped after saving the tombstone.
    const pending = await this.storage.transaction(q => q(`SELECT id FROM ${this.models} WHERE deleting AND pending_claim IS NULL`), true)
    for (const row of pending) await this.purgeModel(Number(row.id))
  }

  close() { this.closed = true; return this.storage.close() }

  private async liveModel(q: Query, id: number, lock = '', missing = missingModel) {
    const [row] = await q(`SELECT * FROM ${this.models} WHERE id = ? AND NOT deleting` + (this.storage.remote ? lock : ''), [id])
    if (!row) throw missing()
    return row
  }

  private async lockVersionChange(q: Query, id: number, expected: number, missing = missingModel) {
    const row = await this.liveModel(q, id, ' FOR UPDATE', missing)
    if (row.pending_claim !== null) throw modelBusy()
    if (Number(row.revision) !== expected) throw conflict()
  }

  snapshot() {
    return this.storage.transaction(async q => {
      const models = (await q(`SELECT * FROM ${this.models} WHERE NOT deleting ORDER BY id`)).map(model)
      const versions = (await q(`SELECT v.* FROM ${this.versions} v JOIN ${this.models} m ON m.id = v.model_id
        WHERE v.sha256 IS NOT NULL AND NOT m.deleting ORDER BY v.id`)).map(version)
      const instances = (await q(`SELECT * FROM ${this.instances} ORDER BY name`)).map(instance)
      const bindings = (await q(`SELECT * FROM ${this.bindings} WHERE instance_id IS NOT NULL ORDER BY container_id`)).map(binding)
      // The directory revision also changes on deletion without introducing a shared counter or lock.
      const keys = [models.map(m => [m.id, m.revision]), instances.map(i => [i.id, i.revision]), bindings.map(b => [b.containerId, b.revision])]
      return { models, versions, instances, bindings, revision: createHash('sha256').update(JSON.stringify(keys)).digest('hex') }
    }, true)
  }

  createModel(input: unknown) {
    const name = label(input, '地形名称')
    return this.storage.transaction(async q => {
      const [row] = await q(`INSERT INTO ${this.models} (name) VALUES (?) ON CONFLICT(name) DO NOTHING RETURNING *`, [name])
      if (!row) throw new HttpDomainError(409, '该地形名称已被使用。')
      return model(row)
    })
  }

  reserve(id: number, input: Record<string, unknown>) {
    const expected = revision(input.expectRevision)
    if (!/\.glb$/i.test(label(input.fileName, '文件名'))) throw new HttpDomainError(400, '请选择 GLB 文件。')
    const size = input.fileSize
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 20) throw new HttpDomainError(400, 'GLB 文件大小无效。')
    if (size > this.maxUploadBytes) throw new HttpDomainError(413, 'GLB 文件超过上传上限。')
    return this.storage.transaction(async q => {
      const row = await this.liveModel(q, id, ' FOR UPDATE')
      if (Number(row.revision) !== expected) throw conflict()
      const name = input.version === undefined ? 'v' + expected : label(input.version, '版本名')
      // A closed tab or interrupted process may have left a reservation. Its replacement gets a fresh ID, token and key.
      const [pending] = await q(`SELECT id, upload_token, object_key FROM ${this.versions} WHERE model_id = ? AND version = ? AND sha256 IS NULL`,
        [id, name])
      if (pending) {
        if (pending.upload_token === null) await this.storage.objects.remove(String(pending.object_key))
        await q(`DELETE FROM ${this.versions} WHERE id = ? AND sha256 IS NULL`, [Number(pending.id)])
      }
      const uploadToken = randomUUID()
      const [saved] = await q(`INSERT INTO ${this.versions} (model_id, version, file_size, object_key, upload_token, transform, reserved_revision, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(model_id, version) DO NOTHING RETURNING id`,
      [id, name, size, 'terrain/' + randomUUID() + '.glb', tokenHash(uploadToken), JSON.stringify(defaultTransform), expected + 1, typeof input.notes === 'string' ? input.notes : null])
      if (!saved) throw new HttpDomainError(409, '该地形已存在同名版本。')
      await q(`UPDATE ${this.models} SET revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND revision = ?`, [id, expected])
      const versionId = Number(saved.id)
      return { versionId, uploadToken, uploadUrl: assetUrl(versionId) + '?upload=' + uploadToken, revision: expected + 1 }
    })
  }

  async upload(id: number, token: string | null, source: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    const invalid = () => new HttpDomainError(404, '地形上传地址已失效。')
    if (!token) throw invalid()
    // Consume the capability before reading the body. A concurrent PUT can never publish this object.
    const [slot] = await this.storage.transaction(q => q(`UPDATE ${this.versions} SET upload_token = NULL, revision = revision + 1
      WHERE id = ? AND upload_token = ? AND sha256 IS NULL RETURNING model_id, file_size, object_key, reserved_revision, revision`, [id, tokenHash(token)]))
    if (!slot) throw invalid()
    const key = String(slot.object_key)
    const exact = Number(slot.file_size)
    const temporary = join(this.storage.tempDir, '.terrain-' + randomUUID() + '.partial')
    const hash = createHash('sha256')
    let written = 0
    let putting = false
    async function* chunks() {
      for await (const chunk of source) {
        written += chunk.byteLength
        if (written > exact) throw new HttpDomainError(413, '文件大小超出预留值。')
        hash.update(chunk)
        yield chunk
      }
    }
    try {
      if (exact > this.maxUploadBytes) throw new HttpDomainError(413, 'GLB 文件超过当前上传上限。')
      await pipeline(chunks(), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
      if (written !== exact) throw new HttpDomainError(400, '文件大小与预留值不一致。')
      const { meshes, metadata } = await inspectGlbStream(createReadStream(temporary), written)
      const digest = hash.digest('hex')
      putting = true
      await this.storage.objects.put(temporary, key)
      signal?.throwIfAborted()
      return await this.storage.transaction(async q => {
        await this.lockVersionChange(q, Number(slot.model_id), Number(slot.reserved_revision), conflict)
        const [current] = await q(`UPDATE ${this.models} SET current_version_id = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND revision = ? AND NOT deleting RETURNING *`, [id, Number(slot.model_id), Number(slot.reserved_revision)])
        if (!current) throw conflict()
        const [saved] = await q(`UPDATE ${this.versions} SET sha256 = ?, meshes = ?, bounds = ?, revision = revision + 1
          WHERE id = ? AND revision = ? RETURNING id`,
        [digest, JSON.stringify(meshes), JSON.stringify(metadata?.boundingBox ?? null), id, Number(slot.revision)])
        if (!saved) throw conflict()
        return { versionId: id, sha256: digest, fileSize: written, model: model(current) }
      })
    } catch (error) {
      if (putting) {
        // Record cleanup before touching MinIO. If COMMIT succeeded but its acknowledgement was lost,
        // the row already contains a hash and must retain its published object.
        const [failed] = await this.storage.transaction(q => q(`UPDATE ${this.versions} SET cleanup_pending = TRUE
          WHERE id = ? AND sha256 IS NULL AND revision = ? RETURNING id`, [id, Number(slot.revision)]))
        if (failed) await this.discardUpload(id, key)
        else {
          // A competing delete or reservation may have reclaimed this row before the late PUT completed.
          const [row] = await this.storage.transaction(q => q(`SELECT sha256 FROM ${this.versions} WHERE id = ?`, [id]), true)
          if (!row) await this.storage.objects.remove(key)
        }
      } else {
        await this.storage.transaction(q => q(`DELETE FROM ${this.versions} WHERE id = ? AND sha256 IS NULL AND revision = ?`, [id, Number(slot.revision)]))
      }
      throw error
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private async discardUpload(id: number, key: string) {
    await this.storage.objects.remove(key)
    await this.storage.transaction(q => q(`DELETE FROM ${this.versions} WHERE id = ? AND cleanup_pending`, [id]))
  }

  async assetInfo(id: number) {
    const [row] = await this.storage.transaction(q => q(`SELECT v.object_key, v.sha256, v.file_size FROM ${this.versions} v
      JOIN ${this.models} m ON m.id = v.model_id WHERE v.id = ? AND v.sha256 IS NOT NULL AND NOT m.deleting`, [id]), true)
    if (!row) throw new HttpDomainError(404, '找不到已上传的地形版本。')
    const key = String(row.object_key)
    const size = Number(row.file_size)
    const sha256 = String(row.sha256)
    const open = async () => {
      try {
        return await this.storage.objects.get(key)
      } catch (error) {
        if (missingObject(error)) throw new HttpDomainError(404, '地形文件缺失。')
        throw error
      }
    }
    return { size, sha256, open }
  }

  async download(id: number) {
    const info = await this.assetInfo(id)
    return { stream: await info.open(), size: info.size, sha256: info.sha256 }
  }

  switchVersion(id: number, versionId: number, expected: unknown) {
    const rev = revision(expected)
    return this.storage.transaction(async q => {
      await this.lockVersionChange(q, id, rev)
      const [ready] = await q(`SELECT id FROM ${this.versions} WHERE id = ? AND model_id = ? AND sha256 IS NOT NULL`, [versionId, id])
      if (!ready) throw new HttpDomainError(404, '该地形没有这个已上传版本。')
      const [saved] = await q(`UPDATE ${this.models} SET current_version_id = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND revision = ? RETURNING *`, [versionId, id, rev])
      if (!saved) throw conflict()
      return model(saved)
    })
  }

  /** 待删除的历史版本须属于该模型、已上传且不是当前版本，模型修订与读取时一致。 */
  private async deletableVersion(q: Query, id: number, versionId: number, expected: number, lock = '') {
    const row = await this.liveModel(q, id, lock)
    if (Number(row.revision) !== expected) throw conflict()
    const [target] = await q(`SELECT object_key FROM ${this.versions} WHERE id = ? AND model_id = ? AND sha256 IS NOT NULL`, [versionId, id])
    if (!target) throw missingVersion()
    if (Number(row.current_version_id) === versionId) throw currentVersion()
    return String(target.object_key)
  }

  /** 引用守卫与删除提交同在模型占用内完成；记录提交后才清理对象，清理失败不回滚删除。 */
  async deleteVersion(id: number, versionId: number, expected: unknown, checkReferences?: () => Promise<void>) {
    const rev = revision(expected)
    await this.storage.transaction(q => this.deletableVersion(q, id, versionId, rev), true)
    const token = await this.claimToken()
    await this.acquireClaim(id, token)
    let objectKey: string
    try {
      await checkReferences?.()
      objectKey = await this.storage.transaction(async q => {
        const key = await this.deletableVersion(q, id, versionId, rev, ' FOR UPDATE')
        await q(`DELETE FROM ${this.versions} WHERE id = ?`, [versionId])
        await q(`UPDATE ${this.models} SET revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [id])
        return key
      })
    } finally { await this.releaseClaim(id, token) }
    let objectRemoved = true
    try { await this.storage.objects.remove(objectKey) }
    // 孤立文件缺失视为清理完成；其余失败由调用方记录，删除本身已经提交。
    catch (error) { objectRemoved = missingObject(error) }
    return { objectKey, objectRemoved }
  }

  private async instanceParams(q: Query, input: Record<string, unknown>) {
    const data = normalizeInstanceParameters({ ...defaultInstance, ...input })
    if (data.modelId !== null) await this.liveModel(q, data.modelId, ' FOR SHARE')
    return [data.modelId, data.meshPattern ?? null, JSON.stringify(data.position), JSON.stringify(data.rotation), JSON.stringify(data.bend)]
  }

  private async insertInstance(q: Query, id: string, name: string, input: Record<string, unknown>) {
    const params = await this.instanceParams(q, input)
    const [row] = await q(`INSERT INTO ${this.instances} (id, name, model_id, mesh_pattern, position, rotation, bend)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING RETURNING *`, [id, name, ...params])
    if (!row) throw new HttpDomainError(409, '实例名称已被使用。')
    return instance(row)
  }

  private async getInstance(q: Query, id: string, lock: string) {
    const [row] = await q(`SELECT * FROM ${this.instances} WHERE id = ?` + (this.storage.remote ? lock : ''), [id])
    if (!row) throw new HttpDomainError(404, '地形实例不存在。')
    return instance(row)
  }

  createInstance(input: Record<string, unknown>, copyId?: string) {
    return this.storage.transaction(async q => {
      const data = copyId ? await this.getInstance(q, copyId, ' FOR SHARE') : input
      return this.insertInstance(q, randomUUID(), label(input.name, '实例名称'), data)
    })
  }

  async updateInstance(id: string, input: Record<string, unknown>) {
    try {
      return await this.storage.transaction(async q => {
        const current = await this.getInstance(q, id, ' FOR UPDATE')
        if (current.revision !== revision(input.expectRevision)) throw conflict()
        const name = label(input.name ?? current.name, '实例名称')
        if (input.modelId === null) {
          const [used] = await q(`SELECT container_id FROM ${this.bindings} WHERE instance_id = ? AND enabled LIMIT 1`, [id])
          if (used) throw new HttpDomainError(409, '容器 ' + used.container_id + ' 已启用此地形实例，请先停用或解绑。')
        }
        const params = await this.instanceParams(q, { ...current, ...input })
        const [row] = await q(`UPDATE ${this.instances} SET name = ?, model_id = ?, mesh_pattern = ?, position = ?, rotation = ?,
          bend = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *`, [name, ...params, id])
        // The formal board compares binding revisions, including for pose-only edits.
        await q(`UPDATE ${this.bindings} SET revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE instance_id = ?`, [id])
        return instance(row)
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === '23505' || (error as { errcode?: number }).errcode === 2067) {
        throw new HttpDomainError(409, '实例名称已被使用。')
      }
      throw error
    }
  }

  deleteInstance(id: string, expected: unknown) {
    return this.storage.transaction(async q => {
      const row = await this.getInstance(q, id, ' FOR UPDATE')
      if (row.revision !== revision(expected)) throw conflict()
      const [used] = await q(`SELECT container_id FROM ${this.bindings} WHERE instance_id = ? LIMIT 1`, [id])
      if (used) throw new HttpDomainError(409, '实例仍绑定在容器 ' + used.container_id + '。')
      await q(`DELETE FROM ${this.instances} WHERE id = ?`, [id])
      return { id }
    })
  }

  readBinding(containerId: string) {
    return this.storage.transaction(async q => {
      const [row] = await q(`SELECT b.*, i.name FROM ${this.bindings} b JOIN ${this.instances} i ON i.id = b.instance_id WHERE container_id = ?`, [containerId])
      return row ? { ...binding(row), name: String(row.name) } : null
    }, true)
  }

  async bindingRevision(containerId: string) {
    const [row] = await this.storage.transaction(q => q(`SELECT revision FROM ${this.bindings} WHERE container_id = ?`, [containerId]), true)
    return Number(row?.revision ?? 0)
  }

  async cleanupBinding(containerId: string, checkDirectory?: () => void) {
    await this.storage.transaction(async q => {
      await q(`INSERT INTO ${this.bindings} (container_id, instance_id, enabled) VALUES (?, NULL, FALSE)
        ON CONFLICT(container_id) DO UPDATE SET instance_id = NULL, enabled = FALSE, revision = terrain_container_bindings.revision + 1,
        updated_at = CURRENT_TIMESTAMP`, [containerId])
      checkDirectory?.()
    })
  }

  bind(containerId: string, input: Record<string, unknown>, observed?: number, checkDirectory?: () => void) {
    const expected = revision(input.expectRevision)
    if (expected && observed !== undefined && expected !== observed) throw conflict()
    const id = label(input.instanceId, '实例标识')
    const enabled = input.enabled
    if (typeof enabled !== 'boolean') throw new HttpDomainError(400, '启用状态须为布尔值。')
    return this.storage.transaction(async q => {
      const selected = await this.getInstance(q, id, ' FOR SHARE')
      if (enabled && selected.modelId === null) throw new HttpDomainError(400, '启用地形须选择已设置模型的实例。')
      checkDirectory?.()
      const fence = observed === undefined ? '' : ' AND terrain_container_bindings.revision = ?'
      const params = observed === undefined ? [enabled, id, containerId] : [enabled, id, containerId, observed]
      const [saved] = expected === 0
        ? await q(`INSERT INTO ${this.bindings} (enabled, instance_id, container_id)
          VALUES (?, ?, ?) ON CONFLICT(container_id) DO UPDATE SET enabled = excluded.enabled, instance_id = excluded.instance_id,
          revision = terrain_container_bindings.revision + 1, updated_at = CURRENT_TIMESTAMP
          WHERE terrain_container_bindings.instance_id IS NULL${fence} RETURNING *`, params)
        : await q(`UPDATE ${this.bindings} SET enabled = ?, instance_id = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
          WHERE container_id = ? AND revision = ? AND instance_id IS NOT NULL RETURNING *`, [enabled, id, containerId, expected])
      checkDirectory?.()
      if (!saved) throw conflict()
      return binding(saved)
    })
  }

  async unbind(containerId: string, expected?: number, checkDirectory?: () => void) {
    await this.storage.transaction(async q => {
      checkDirectory?.()
      const condition = expected === undefined ? '' : ' AND revision = ?'
      const params = expected === undefined ? [containerId] : [containerId, revision(expected)]
      const [deleted] = await q(`UPDATE ${this.bindings} SET enabled = FALSE, instance_id = NULL,
        revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE container_id = ? AND instance_id IS NOT NULL${condition}
        RETURNING container_id`, params)
      checkDirectory?.()
      if (expected !== undefined && !deleted) throw conflict()
    })
  }

  // The model row is locked only while claiming it. The token survives loss of the database connection.
  private async acquireClaim(id: number, token: string, deleteRevision?: number) {
    const namespace = await processNamespace
    let attempted = false
    try {
      return await this.storage.transaction(async q => {
        const [row] = await q(`SELECT revision, deleting, pending_claim FROM ${this.models} WHERE id = ?`
          + (this.storage.remote ? ' FOR UPDATE' : ''), [id])
        if (!row) throw new HttpDomainError(deleteRevision === undefined ? 409 : 404, '地形模型不存在。')
        if (deleteRevision !== undefined && Number(row.revision) !== deleteRevision) throw conflict()
        if (row.pending_claim && !reclaimableClaim(String(row.pending_claim), namespace)) {
          throw modelBusy()
        }
        if (row.deleting && !row.pending_claim) {
          if (deleteRevision !== undefined) return false // Guards already approved this durable tombstone.
          throw new HttpDomainError(409, '地形模型正在删除。')
        }
        if (deleteRevision !== undefined) {
          const [used] = await q(`SELECT name FROM ${this.instances} WHERE model_id = ? LIMIT 1`, [id])
          if (used) throw new HttpDomainError(409, '地形模型仍被实例引用：' + used.name + '。')
        }
        attempted = true
        await q(`UPDATE ${this.models} SET pending_claim = ?, deleting = ? WHERE id = ?`, [token, deleteRevision !== undefined, id])
        return true
      })
    } catch (error) {
      // An interrupted COMMIT can have persisted the token even if the caller received an error.
      if (attempted) await this.releaseClaim(id, token)
      throw error
    }
  }

  private async releaseClaim(id: number, token: string) {
    settledClaims.add(token)
    try {
      await this.storage.transaction(q => q(`UPDATE ${this.models} SET pending_claim = NULL, deleting = FALSE
        WHERE id = ? AND pending_claim = ?`, [id, token]))
      settledClaims.delete(token)
    } catch {
      // The external callback has finished. Keep its exact token for retry even across a plugin remount.
      if (!this.closed) setTimeout(() => {
        if (!this.closed && settledClaims.has(token)) void this.releaseClaim(id, token)
      }, 1000).unref()
    }
  }

  private async purgeModel(id: number) {
    const keys = await this.storage.transaction(q => q(`SELECT object_key FROM ${this.versions} WHERE model_id = ?`, [id]), true)
    for (const { object_key } of keys) await this.storage.objects.remove(String(object_key))
    await this.storage.transaction(q => q(`DELETE FROM ${this.models} WHERE id = ? AND deleting AND pending_claim IS NULL`, [id]))
  }

  async deleteModel(id: number, expected: unknown, checkReferences?: () => Promise<void>) {
    const token = await this.claimToken()
    if (await this.acquireClaim(id, token, revision(expected))) {
      try {
        await checkReferences?.()
        // Only an approved, token-free tombstone may be purged by this host or restart recovery.
        await this.storage.transaction(async q => {
          const approved = await q(`UPDATE ${this.models} SET pending_claim = NULL
            WHERE id = ? AND pending_claim = ? AND deleting RETURNING id`, [id, token])
          if (!approved.length) throw conflict()
        })
      } finally { await this.releaseClaim(id, token) }
    }
    await this.purgeModel(id)
  }

  resolveForContainer(containerId: string): Promise<ResolvedContainerTerrain | null> {
    return this.storage.transaction(async q => {
      const [row] = await q(`SELECT i.*, b.revision AS binding_revision, m.name AS model_name, v.id AS version_id, v.sha256, v.file_size, v.transform
        FROM ${this.bindings} b JOIN ${this.instances} i ON i.id = b.instance_id JOIN ${this.models} m ON m.id = i.model_id JOIN ${this.versions} v ON v.id = m.current_version_id
        WHERE b.container_id = ? AND b.enabled AND NOT m.deleting`, [containerId])
      if (!row) return null
      const { position, rotation, bend, meshPattern } = instance(row)
      return { containerId, revision: Number(row.binding_revision), bend, extensionModuleUrl: terrainExtensionModuleUrl, asset: {
        terrainModelId: Number(row.model_id), terrainVersionId: Number(row.version_id), name: String(row.model_name),
        assetKey: String(row.sha256), url: assetUrl(Number(row.version_id)), bytes: Number(row.file_size),
        position, rotation, transform: json(row.transform), meshPattern,
      } }
    }, true)
  }

  private async claimToken() {
    return [await processNamespace, process.pid, randomUUID()].join('|')
  }

  async withModelReferenceFence<T>(id: number, operation: (models: PublishedTerrainModel[]) => Promise<T>) {
    const token = await this.claimToken()
    await this.acquireClaim(id, token)
    try {
      const inventory = await this.storage.transaction(q => this.publishedModels(q, id), true)
      return await operation(inventory)
    } finally { await this.releaseClaim(id, token) }
  }

  listPublishedModels() {
    return this.storage.transaction(q => this.publishedModels(q), true)
  }

  private async publishedModels(q: Query, id?: number): Promise<PublishedTerrainModel[]> {
    const filter = id === undefined ? '' : ' AND m.id = ?'
    const rows = await q(`SELECT v.*, m.name FROM ${this.models} m JOIN ${this.versions} v ON v.id = m.current_version_id
      WHERE NOT m.deleting${filter} ORDER BY m.id`, id === undefined ? [] : [id])
    return rows.map(row => {
      const v = version(row)
      return {
        modelId: v.modelId, modelName: String(row.name), versionId: v.id, version: v.version,
        sha256: v.sha256, filePath: String(row.object_key), fileSize: v.fileSize, glbUrl: assetUrl(v.id),
        meshes: v.meshes.flatMap(m => m.primitives.map(p => ({ ...p, name: m.name, glbNodePath: m.glbNodePath }))),
      }
    })
  }
}
