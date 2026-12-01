import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Client } from 'minio'
import pg from 'pg'
import { inspectGlb } from '../../dist/management/assets.js'
import { openRemoteStorage, readStorageSettings } from '../../dist/management/storage.js'

const [settingsFile, baselineFile, manifestFile, oldAddress, reportFile] = process.argv.slice(2)
assert.ok(settingsFile && baselineFile && manifestFile && oldAddress && reportFile,
  '请指定目标存储配置、现有空间目录、对象校验清单、旧实例地址和迁移报告。')
const old = new URL(oldAddress)
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(old.hostname), '请使用本机旧实例的只读接口。')
const settings = await readStorageSettings(settingsFile)
const { bucket, ...objectOptions } = settings.objectStore
const objects = new Client(objectOptions)
const baseline = JSON.parse(await readFile(baselineFile, 'utf8'))
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
assert.equal(baseline.schemaVersion, 1)
const sql = new pg.Pool({ connectionString: settings.databaseUrl })
const storage = openRemoteStorage(settings)
const temp = await mkdtemp(join(tmpdir(), 'dsh-tunnel-import-'))
const date = value => new Date(value).toISOString()
const mapping = (rows, key) => Map.groupBy(rows, row => row[key])
const triple = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
const diagnostics = { missingObjects: [], geometryUnavailable: [], incompletePositions: [],
  outsideManagedSpaces: [], unverifiedModuleMeshes: [], unmatchedModelTags: [] }

try {
  const database = (await sql.query('SELECT current_database() AS name')).rows[0].name
  assert.equal(database, 'dsh_tunnel_view', '目标数据库须为独立恢复的 dsh_tunnel_view。')
  await storage.init()
  assert.equal(await storage.read(), undefined, '目标管理目录已有数据。迁移停止，避免覆盖。')
  const snapshot = await sql.connect()
  const tables = ['Model', 'ModelVersion', 'Tag', 'ModelTag', 'MeshNode', 'meta_models',
    'meta_model_versions', 'meta_model_instances', 'MetaModelModule']
  let records
  try {
    await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    records = {}
    for (const table of tables) {
      const { rows } = await snapshot.query('SELECT * FROM public."' + table + '"')
      records[table] = rows
    }
    await snapshot.query('COMMIT')
  } finally {
    snapshot.release()
  }

  const { Model: sourceModels, ModelVersion: sourceVersions, Tag: tags, ModelTag: modelTags, MeshNode: meshNodes,
    meta_models: metaRows, meta_model_versions: metaVersions, meta_model_instances: metaInstances, MetaModelModule: metaModules } = records
  assert.ok(sourceModels.length > 0 && metaRows.length > 0 && metaInstances.length > 0)
  const tagIds = metaInstances.map(row => row.tagId)
  const reply = await fetch(new URL('/twin/api/reference-points/positioning/batch', old), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tagIds }),
    signal: AbortSignal.timeout(60_000),
  })
  assert.ok(reply.ok, '旧定位快照不可用，保存前停止。')
  const resolved = (await reply.json()).data?.results
  assert.ok(Array.isArray(resolved) && resolved.length === tagIds.length)
  const byPosition = new Map(resolved.map(row => [row.tagId, row]))
  assert.equal(byPosition.size, tagIds.length)
  assert.ok(tagIds.every(id => byPosition.has(id)), '旧定位响应缺少已恢复的实例。')

  const state = { ...baseline, nextId: Math.max(1_000_000, baseline.nextId), models: [...baseline.models],
    resources: [...baseline.resources], templates: [...baseline.templates], placements: [...baseline.placements] }
  assert.ok(!state.models.length && !state.templates.length && !state.resources.length && !state.placements.length,
    '本地目录有手工资产或实例，须先对账合并。')
  const next = () => state.nextId++
  const referencedKeys = [...new Set([...sourceVersions, ...metaVersions].map(row => row.filePath).filter(Boolean))]
  const parsed = new Map()
  let cursor = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (cursor < referencedKeys.length) {
      const index = cursor++
      const key = referencedKeys[index]
      if (!Object.hasOwn(manifest, key)) { diagnostics.missingObjects.push(key); continue }
      const object = manifest[key]
      const file = join(temp, String(index) + '.glb')
      await pipeline(await objects.getObject(bucket, key), createWriteStream(file, { mode: 0o600 }))
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(file)) hash.update(chunk)
      assert.equal(hash.digest('hex'), object.sha256, '对象在迁移后发生变化：' + key)
      try {
        parsed.set(key, { ...object, ...await inspectGlb(file, object.size) })
      } catch (error) {
        diagnostics.geometryUnavailable.push({ key, message: error.message })
        parsed.set(key, object)
      }
    }
  }))

  const allowedSpaces = new Set(state.spaces.map(row => row.id))
  const tagById = new Map(tags.map(row => [row.id, row]))
  const modelTagsByModel = mapping(modelTags, 'modelId')
  const modelTagsByTag = mapping(modelTags, 'tagId')
  const currentVersions = mapping(sourceVersions.filter(row => row.isCurrent), 'modelId')
  const meshByModel = mapping(meshNodes, 'modelId')
  const resourceById = new Map()
  const modelById = new Map()
  const metaVersionsByOwner = mapping(metaVersions, 'metaModelId')
  const modulesByOwner = mapping(metaModules, 'metaModelId')
  const sourceReferenceById = new Map(sourceVersions.map(row => [row.id, row]))
  const usedMeshIds = new Set()

  for (const row of sourceModels) {
    const versions = currentVersions.get(row.id) ?? []
    assert.ok(versions.length <= 1, '旧模型有多个已发布版本 #' + row.id)
    const bindings = modelTagsByModel.get(row.id) ?? []
    const tagIds = bindings.filter(item => allowedSpaces.has(item.tagId) && item.assignmentKind === 'direct').map(item => item.tagId)
    if (bindings.some(item => !tagIds.includes(item.tagId))) diagnostics.unmatchedModelTags.push(row.id)
    const model = { id: row.id, name: row.name, enabled: row.enabled, createdAt: date(row.createdAt),
      currentVersionId: versions[0]?.id ?? null, revision: Math.max(1, row.tagAssignmentRevision), tagIds,
      legacyTagIds: bindings.map(link => link.tagId) }
    state.models.push(model)
    modelById.set(row.id, model)
  }

  function resource(row, modelId, id, canReconcileMeshes) {
    const sourceKey = row.filePath
    const asset = parsed.get(sourceKey)
    const modelTransform = row.modelTransform ?? {}
    const value = { id, modelId, version: row.version, notes: row.notes ?? null, fileToken: 'legacy-' + id,
      objectKey: sourceKey, fileSize: asset?.size ?? Number(row.fileSize ?? 0), sha256: asset?.sha256,
      createdAt: date(row.createdAt),
      transform: { upAxis: modelTransform.upAxis ?? 'y', forwardAxis: modelTransform.forwardAxis ?? 'z',
        offset: modelTransform.offset ?? [0, 0, 0], scale: modelTransform.scale ?? 1 },
      metadata: asset?.metadata, clips: asset?.clips }
    const legacyMeshes = canReconcileMeshes ? meshByModel.get(row.modelId) ?? [] : []
    value.meshes = asset?.meshes?.map(mesh => {
      const byIndex = legacyMeshes.filter(item => item.gltfNodeIndex === mesh.id - 1)
      const samePath = legacyMeshes.filter(item => item.glbNodePath === mesh.nodePath)
      const matched = byIndex.length === 1 ? byIndex[0] : samePath.length === 1 ? samePath[0] : undefined
      const bestId = matched && !usedMeshIds.has(matched.id) ? matched.id : next()
      usedMeshIds.add(bestId)
      return { ...mesh, id: bestId, legacyMeshNodeId: matched?.id }
    })
    state.resources.push(value)
    resourceById.set(id, value)
    return value
  }
  for (const row of sourceVersions) resource(row, row.modelId, row.id, row.isCurrent)

  for (const row of metaRows) {
    const versions = metaVersionsByOwner.get(row.id) ?? []
    const current = versions.find(item => item.id === row.currentVersionId)
    const sourceCurrent = current ? sourceReferenceById.get(current.modelVersionId) : undefined
    let model = modelById.get(sourceCurrent?.modelId)
    if (!model || model.ownerMetaId) {
      model = { id: next(), name: row.name, enabled: true, tagIds: [], createdAt: date(row.createdAt), currentVersionId: null, revision: 1 }
      state.models.push(model)
      modelById.set(model.id, model)
    }
    model.ownerMetaId = row.id
    const materialized = new Map()
    for (const version of versions) {
      const linked = sourceReferenceById.get(version.modelVersionId)
      const shared = linked && linked.modelId === model.id && linked.filePath === version.filePath
        ? resourceById.get(linked.id)
        : resource({ ...linked, ...version }, model.id, next(), false)
      shared.legacyMetaVersionId = version.id
      materialized.set(version.id, shared)
    }
    const published = materialized.get(row.currentVersionId)
    model.currentVersionId = published?.id ?? null
    const modules = (modulesByOwner.get(row.id) ?? []).map(module => {
      const legacy = Array.isArray(module.meshNodeIds) ? module.meshNodeIds : []
      const valid = (published?.meshes ?? []).filter(mesh => legacy.includes(mesh.legacyMeshNodeId))
      if (valid.length !== legacy.length) diagnostics.unverifiedModuleMeshes.push({ metaModelId: row.id, moduleKey: module.moduleKey,
        unresolved: legacy.length - valid.length })
      return { moduleKey: module.moduleKey, name: module.name, meshNodeIds: valid.map(mesh => mesh.id), meshPaths: valid.map(mesh => mesh.nodePath),
        legacyMeshNodeIds: legacy, resourceVersionId: published?.id ?? null, capabilities: [], pivot: module.pivot, axis: module.axis,
        selectionRule: module.selectionRule ?? undefined, selectionSourceFingerprint: module.selectionSourceFingerprint ?? undefined, revision: module.revision }
    })
    state.templates.push({ id: row.id, modelId: model.id, name: row.name, codePrefix: row.codePrefix, createdAt: date(row.createdAt),
      isDecorative: row.isDecorative, modules })
  }

  const templateById = new Map(state.templates.map(row => [row.id, row]))
  for (const row of metaInstances) {
    const tag = tagById.get(row.tagId)
    assert.ok(tag, '旧实例缺少标签 #' + row.id)
    const links = [...new Set((modelTagsByTag.get(tag.id) ?? []).map(link => link.modelId))]
    assert.equal(links.length, 1, '旧实例没有唯一的业务模型 #' + row.id)
    const model = modelById.get(links[0])
    assert.ok(model && templateById.has(row.metaModelId))
    assert.ok(!model.ownerMetaId || model.ownerMetaId === row.metaModelId)
    model.ownerMetaId = row.metaModelId
    const path = []
    const seen = new Set([tag.id])
    let parent = tagById.get(tag.parentId)
    while (parent) {
      assert.ok(!seen.has(parent.id), '旧空间层级包含循环')
      path.unshift(parent.id)
      seen.add(parent.id)
      parent = tagById.get(parent.parentId)
    }
    const spaceId = path.findLast(id => allowedSpaces.has(id)) ?? null
    const legacyPositioning = byPosition.get(tag.id)
    const position = [legacyPositioning.offsetX, legacyPositioning.offsetY, legacyPositioning.offsetZ]
    const usable = legacyPositioning.ok && triple(position) && triple(legacyPositioning.rotation)
    if (!usable) diagnostics.incompletePositions.push({ instanceId: row.id, tagId: tag.id, conflicts: legacyPositioning.conflicts })
    if (spaceId === null) diagnostics.outsideManagedSpaces.push({ instanceId: row.id, tagId: tag.id })
    state.placements.push({ id: row.id, name: tag.name, modelId: model.id, spaceId, revision: 1, metaModelId: row.metaModelId,
      legacyTagId: tag.id, legacyModelId: model.id, legacySpacePath: path, legacyPositioning,
      anchor: usable && spaceId !== null ? { kind: 'world', position, rotation: legacyPositioning.rotation } : null })
  }
  assert.ok(state.models.some(row => row.id === 6428) && state.resources.some(row => row.id === 6431 && row.sha256))
  const totals = { models: state.models.length, versions: state.resources.length, metaModels: state.templates.length,
    placements: state.placements.length, spaces: state.spaces.length,
    confirmedWorldAnchors: state.placements.filter(row => row.anchor).length, distinctReferencedObjectKeys: referencedKeys.length }
  await storage.write(async () => state, saved => {
    assert.ok(!saved.models.length || saved === state, '检测到其他写入，停止导入。')
    Object.assign(saved, state)
  })
  await writeFile(reportFile, JSON.stringify({ database, totals, diagnostics }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  console.log(JSON.stringify({ totals, diagnostics: Object.fromEntries(Object.entries(diagnostics).map(([key, rows]) => [key, rows.length])) }))
} finally {
  await Promise.all([storage.close(), sql.end(), rm(temp, { recursive: true, force: true })])
}
