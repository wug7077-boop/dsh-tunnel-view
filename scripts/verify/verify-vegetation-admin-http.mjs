#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { dshVersion, fileSha256, prepareAdminProfile, startAdminHost } from '../fixtures/vegetation-admin-profile.mjs'

const [archiveArg, sourceArg, cliArg, evidenceParent = tmpdir()] = process.argv.slice(2)
if (archiveArg === '--help' || !archiveArg || !sourceArg || !cliArg) {
  console.log('Usage: node scripts/verify/verify-vegetation-admin-http.mjs <project.tgz> <local-management-directory> <DSH-CLI> [evidence-parent]')
  console.log('The source directory supplies catalog.json and both published scene-s0 GLBs in assets/. Writes use a private copy.')
  process.exit(archiveArg === '--help' ? 0 : 2)
}
const archive = resolve(archiveArg)
const root = await mkdtemp(join(resolve(evidenceParent), 'vegetation-admin-http-'))
const reportPath = join(root, 'report.json')
const report = { startedAt: new Date().toISOString(), archive, managementSource: resolve(sourceArg), dshCli: resolve(cliArg),
  packageSha256: await fileSha256(archive),
  dshVersion: await dshVersion(cliArg), node: process.version, checks: [], success: false }
console.log(reportPath)
const admin = '/twin/api/vegetation/admin'
const readPath = model => '/twin/api/vegetation?modelId=' + model.modelId + '&versionId=' + model.versionId
const references = models => models.flatMap(m => m.meshes.filter(p => p.presetId !== null))
const hosts = []

async function check(name, run) {
  const entry = { name, success: false }
  report.checks.push(entry)
  const start = performance.now()
  try {
    entry.observed = await run()
    entry.success = true
  } finally {
    entry.ms = Math.round(performance.now() - start)
  }
}

const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
async function json(host, path, init, expected = 200) {
  const response = await host.request(path, init)
  const value = await response.json()
  assert.equal(response.status, expected, (init?.method ?? 'GET') + ' ' + path + ' ' + (value.message ?? ''))
  if (expected >= 400) assert.ok(value.message, 'JSON error must explain the failure')
  return value
}
function targetOf(model, mesh) {
  const { modelId, versionId, sha256 } = model
  const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = mesh
  return { modelId, versionId, sha256, gltfNodeIndex, gltfMeshIndex, primitiveIndex }
}
function face(model, target) {
  return model.meshes.find(p => p.gltfNodeIndex === target.gltfNodeIndex &&
    p.gltfMeshIndex === target.gltfMeshIndex && p.primitiveIndex === target.primitiveIndex)
}

/** Inspect published bytes independently, including separate uses of one mesh in the default scene. */
function primitiveSlots(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF')
  assert.equal(bytes.readUInt32LE(8), bytes.length)
  const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
  const slots = new Map()
  function visit(index) {
    const node = gltf.nodes[index]
    if (node.mesh !== undefined) for (const [p, primitive] of gltf.meshes[node.mesh].primitives.entries()) {
      const vertexCount = gltf.accessors[primitive.attributes.POSITION].count
      const count = primitive.indices === undefined ? vertexCount : gltf.accessors[primitive.indices].count
      const mode = primitive.mode ?? 4
      const triangleCount = mode === 4 ? Math.floor(count / 3) : [5, 6].includes(mode) ? Math.max(0, count - 2) : 0
      slots.set([index, node.mesh, p].join('/'), { nodeName: node.name, vertexCount, triangleCount })
    }
    for (const child of node.children ?? []) visit(child)
  }
  for (const index of gltf.scenes[gltf.scene ?? 0].nodes) visit(index)
  return slots
}

// Exercise the actual upload, confirm and publish paths, independent of vegetation storage.
async function publish(host, bytes, modelId) {
  const reservation = (await json(host, '/twin/api/models/presign-upload', post({
    name: 'HTTP acceptance model', fileName: 'roadside.glb', fileSize: bytes.length, modelId,
  }))).data
  const uploaded = await host.request(reservation.uploadUrl, { method: 'PUT', body: bytes })
  assert.equal(uploaded.status, 204)
  for (const action of ['confirm', 'publish']) {
    await json(host, '/twin/api/models/' + reservation.versionId + '/' + action, { method: 'PUT' })
  }
  return reservation
}

/** A shared reader pins SQLite's rollback journal until the HTTP transaction tries to commit.
 * Observing that journal before SIGKILL puts the crash inside a real uncommitted fork-and-bind. */
async function interruptFork(host, stateFile, body) {
  const reader = new DatabaseSync(stateFile, { readOnly: true })
  let pending
  try {
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete')
    reader.exec('BEGIN')
    reader.prepare('SELECT name FROM sqlite_schema').all()
    const journal = stateFile + '-journal'
    async function journalSize() {
      try { return (await stat(journal)).size } catch (error) {
        if (error.code === 'ENOENT') return 0
        throw error
      }
    }
    assert.equal(await journalSize(), 0)
    pending = host.request(admin, post(body)).then(response => response.status, () => null)
    const start = performance.now()
    let bytes = 0
    while (!bytes && performance.now() - start < 12_000) {
      bytes = await journalSize()
      if (!bytes) await delay(10)
    }
    assert.ok(bytes, 'HTTP transaction did not produce a rollback journal')
    await host.stop('SIGKILL')
    assert.equal(await pending, null, 'HTTP write must not be acknowledged before the crash')
    return bytes
  } finally {
    reader.close()
    await pending
  }
}

async function verify() {
  const settings = await prepareAdminProfile(root, archive, resolve(sourceArg), cliArg)
  const { seed } = settings
  report.sourceSha256 = await fileSha256(settings.sourceFile)
  async function start(name, options) {
    const host = await startAdminHost(settings, name, options)
    hosts.push(host)
    return host
  }
  let primary = await start('primary')
  const initial = await json(primary, admin)
  const vocabularyPath = '/twin/api/vegetation/vocabulary'
  const vocabulary = await json(primary, vocabularyPath)
  let revision = initial.revision
  const terrain = initial.models.find(m => m.meshes.some(p => p.meshNodeId === 1718569))
  const roadside = initial.models.find(m => m.modelId !== terrain?.modelId)
  assert.ok(terrain && roadside, 'both frozen model versions are required')
  const pair = terrain.meshes.filter(p => p.gltfNodeIndex === 71).sort((a, b) => a.primitiveIndex - b.primitiveIndex)
  const [target0, target1] = pair.map(p => targetOf(terrain, p))
  const sourcePreset = initial.presets.find(p => p.id === pair[1]?.presetId)
  let roadsideBytes
  async function commit(operation, values) {
    const saved = await json(primary, admin, post({ operation, ...values, expectRevision: revision }))
    assert.equal(saved.revision, revision + 1)
    revision = saved.revision
    return saved.presetId
  }
  async function reject(operation, values, expected) {
    await json(primary, admin, post({ operation, ...values, expectRevision: revision }), expected)
  }

  await check('Anonymous DSH requests denied for management, writes, export, vocabulary, formal data and GLB', async () => {
    const statuses = []
    for (const [path, init] of [[admin], [admin, post({ operation: 'delete', expectRevision: revision, presetId: sourcePreset.id })],
      [admin + '/export'], [vocabularyPath], [readPath(terrain)], [terrain.glbUrl]]) {
      assert.ok(path)
      const response = await primary.request(path, init, false)
      await response.body?.cancel()
      assert.ok([401, 403].includes(response.status), path + ' must require authentication')
      statuses.push(response.status)
    }
    return statuses
  })
  await check('Shipped presets, all current GLB primitives, management Mesh ids and seven actual bindings', async () => {
    assert.equal(initial.renderer, null)
    assert.deepEqual(initial.presets, seed.presets)
    assert.deepEqual([initial.presets.length, initial.models.length, references(initial.models).length], [5, 2, 7])
    assert.deepEqual(pair.map(p => [p.meshNodeId, p.primitiveIndex, Boolean(p.presetId)]),
      [[1718568, 0, false], [1718569, 1, true]])
    assert.equal(pair[0].assetMeshId, pair[1].assetMeshId)
    const results = []
    for (const model of initial.models) {
      const raw = await primary.request(model.glbUrl)
      assert.equal(raw.status, 200)
      const bytes = Buffer.from(await raw.arrayBuffer())
      assert.equal(createHash('sha256').update(bytes).digest('hex'), model.sha256)
      if (model.modelId === roadside.modelId) roadsideBytes = bytes
      const slots = primitiveSlots(bytes)
      const wireSlots = model.meshes.map(p => [p.gltfNodeIndex, p.gltfMeshIndex, p.primitiveIndex].join('/'))
      assert.deepEqual(new Set(wireSlots), new Set(slots.keys()))
      assert.equal(wireSlots.length, slots.size)
      const management = (await json(primary, '/twin/api/models/' + model.modelId + '/meshes')).data
      // In these two released GLBs node names are unique. This checks the actual Mesh target for every row.
      const names = new Map(management.map(row => [row.id, row.name]))
      assert.equal(new Set(names.values()).size, management.length)
      for (const [i, mesh] of model.meshes.entries()) {
        const { nodeName, vertexCount, triangleCount } = slots.get(wireSlots[i])
        assert.equal(names.get(mesh.assetMeshId), nodeName)
        assert.deepEqual([mesh.vertexCount, mesh.triangleCount], [vertexCount, triangleCount])
      }
      const original = seed.models.find(m => m.modelId === model.modelId)
      const formal = await json(primary, readPath(model))
      assert.deepEqual(formal.meshes, original.meshes)
      assert.deepEqual(formal.presets, seed.presets)
      assert.equal(formal.provenance.catalogSourceSha256, report.sourceSha256)
      assert.equal(formal.provenance.catalogEffectiveSha256, report.sourceSha256)
      assert.equal(formal.surfacePresets, undefined)
      for (const bound of original.meshes.filter(p => p.presetId)) {
        assert.equal(face(model, bound)?.presetId, bound.presetId)
      }
      results.push({ modelId: model.modelId, versionId: model.versionId, sha256: model.sha256,
        bytes: bytes.length, primitives: slots.size, managementNodes: names.size, bindings: references([model]).length })
    }
    return results
  })
  await check('Network and parameter rejection leaves revision unchanged', async () => {
    const input = { operation: 'create', expectRevision: revision, name: 'Invalid request', config: vocabulary.defaultConfig }
    const request = post(input)
    for (const headers of [{ origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
      const denied = await primary.request(admin, { ...request, headers: { ...request.headers, ...headers } })
      assert.equal(denied.status, 403)
      await denied.body?.cancel()
    }
    await json(primary, admin, { ...request, headers: { 'content-type': 'text/plain' } }, 415)
    await json(primary, admin, { ...request, body: '{' }, 400)
    await json(primary, admin, { ...request, body: JSON.stringify({ padding: 'a'.repeat(1024 * 1024) }) }, 413)
    await json(primary, admin, { method: 'PATCH' }, 405)
    await json(primary, admin, post({ ...input, expectRevision: '1' }), 400)
    await json(primary, admin, post({ ...input, name: '  ' }), 400)
    await json(primary, admin, post({ ...input, config: {} }), 400)
    const invalid = structuredClone(input.config)
    invalid.trees.placement.minDist = invalid.trees.placement.maxDist + 1
    await json(primary, admin, post({ ...input, config: invalid }), 400)
    assert.equal((await json(primary, admin)).revision, revision)
    return { revision }
  })
  const originalConfig = structuredClone(vocabulary.defaultConfig)
  originalConfig.trees.controls = { futureKey: false }
  originalConfig.future = { stages: [0, false, null, { v: '保留' }] }
  await check('Legacy distance and screen LOD; disabled, automatic and manual far-card fade', async () => {
    const config = structuredClone(originalConfig)
    const { rings, farCard } = config.trees
    farCard.lodMetric = 'distance'
    rings.nearRadius = rings.middleRadius + 1
    await reject('create', { name: 'Legacy LOD', config }, 400)
    rings.nearRadius = rings.middleRadius
    const presetId = await commit('create', { name: 'Legacy LOD', config })
    farCard.lodMetric = 'screen'
    rings.nearRadius = -1
    const fade = farCard.farFade
    fade.enabled = false
    fade.distance = { start: 500, end: 100 }
    fade.grain = 8.5
    const values = { presetId, name: 'Legacy fade', config }
    await commit('update', values)
    fade.enabled = true
    fade.autoDistance = true
    await commit('update', values)
    assert.deepEqual((await json(primary, admin)).presets.find(p => p.id === presetId).config, config)
    fade.autoDistance = false
    await reject('update', values, 400)
    fade.distance.end = 600
    await reject('update', values, 400)
    fade.grain = 500
    await commit('update', values)
    await commit('delete', { presetId })
    return { equalNearMiddleAllowed: true, screenNearValuePreserved: -1, automaticFadeDraftPreserved: true,
      invalidManualRange: 400, fractionalManualGrain: 400 }
  })
  let created
  await check('First save, update, draft copy, saved export reread and zero-reference deletion', async () => {
    created = await commit('create', { name: 'Blank white oak', config: originalConfig })
    assert.ok(created)
    const updated = structuredClone(originalConfig)
    updated.trees.seed = 127
    await commit('update', { presetId: created, name: 'Edited white oak', config: updated })
    const exported = await json(primary, admin + '/export')
    assert.equal(exported.revision, revision)
    const row = exported.vegetationPresets.find(p => p.id === created)
    assert.deepEqual(row.config, updated)
    assert.equal(row.name, 'Edited white oak')
    assert.equal(references(exported.models).length, 7)
    const copy = await commit('create', { name: row.name + ' copy', config: row.config })
    assert.notEqual(copy, created)
    assert.deepEqual((await json(primary, readPath(terrain))).presets.find(p => p.id === copy).config, updated)
    await commit('delete', { presetId: copy })
    await reject('delete', { presetId: sourcePreset.id }, 409)
    assert.ok(!(await json(primary, admin)).presets.some(p => p.id === copy))
    return { created, revision }
  })
  await check('Editing a shared preset updates every referencing model and preserves all primitive assignments', async () => {
    const refsBefore = seed.models.map(model => model.meshes.filter(p => p.presetId === sourcePreset.id).length)
    assert.deepEqual(refsBefore, [2, 1])
    const config = structuredClone(sourcePreset.config)
    config.trees.seed += 17
    await commit('update', { presetId: sourcePreset.id, name: sourcePreset.name, config })
    for (const model of seed.models) {
      const formal = await json(primary, readPath(model))
      assert.deepEqual(formal.presets.find(p => p.id === sourcePreset.id).config, config)
      assert.deepEqual(formal.meshes, model.meshes)
    }
    await commit('update', { presetId: sourcePreset.id, name: sourcePreset.name, config: sourcePreset.config })
    return seed.models.map((model, i) => ({ modelId: model.modelId, versionId: model.versionId, references: refsBefore[i] }))
  })
  let fork
  await check('Exact node 71 binding, unbinding, stale identities and atomic fork of primitive 1', async () => {
    for (const override of [{ sha256: '0'.repeat(64) }, { versionId: target1.versionId + 1 },
      { modelId: roadside.modelId }, { gltfNodeIndex: 1_000_000 }, { gltfMeshIndex: target1.gltfMeshIndex + 1 },
      { primitiveIndex: 2 }]) {
      await reject('bind', { target: { ...target1, ...override }, presetId: created }, 409)
    }
    await reject('bind', { target: { ...target1, primitiveIndex: -1 }, presetId: created }, 400)
    await commit('bind', { target: target0, presetId: created })
    let formal = await json(primary, readPath(terrain))
    assert.deepEqual([face(formal, target0).presetId, face(formal, target1).presetId], [created, sourcePreset.id])
    await commit('bind', { target: target0, presetId: null })
    const forkConfig = structuredClone(sourcePreset.config)
    forkConfig.trees.seed += 1
    forkConfig.surface = { ...forkConfig.surface, presetId: vocabulary.shaders[0].id }
    const values = { target: target1, presetId: sourcePreset.id, name: 'Fork at node 71', config: forkConfig }
    const before = await json(primary, admin)
    await reject('fork-and-bind', { ...values, presetId: created }, 409)
    assert.deepEqual(await json(primary, admin), before)
    fork = await commit('fork-and-bind', values)
    assert.ok(fork && fork !== sourcePreset.id)
    formal = await json(primary, readPath(terrain))
    assert.deepEqual([face(formal, target0).presetId, face(formal, target1).presetId], [null, fork])
    assert.deepEqual(formal.presets.find(p => p.id === sourcePreset.id), sourcePreset)
    assert.deepEqual(formal.presets.find(p => p.id === fork).config, forkConfig)
    assert.deepEqual(formal.surfacePresets.find(p => p.id === vocabulary.shaders[0].id), vocabulary.shaders[0])
    assert.deepEqual((await json(primary, admin)).surfacePresets.find(p => p.id === vocabulary.shaders[0].id), vocabulary.shaders[0])
    await reject('delete', { presetId: fork }, 409)
    return { fork, target: target1, assetMeshId: pair[1].assetMeshId, revision }
  })
  await check('Upload and publish an additional model through the independent asset plugin', async () => {
    const added = await publish(primary, roadsideBytes)
    const model = (await json(primary, admin)).models.find(m => m.modelId === added.modelId)
    assert.equal(model.versionId, added.versionId)
    assert.equal(model.sha256, roadside.sha256)
    assert.equal(model.meshes.length, roadside.meshes.length)
    const target = targetOf(model, model.meshes[0])
    const previous = (await json(primary, readPath(roadside))).meshes
    await commit('bind', { target, presetId: created })
    assert.equal(face(await json(primary, readPath(model)), target).presetId, created)
    assert.deepEqual((await json(primary, readPath(roadside))).meshes, previous)
    await commit('bind', { target, presetId: null })
    assert.equal(face(await json(primary, readPath(model)), target).presetId, null)
    const next = await publish(primary, roadsideBytes, added.modelId)
    assert.notEqual(next.versionId, added.versionId)
    await reject('bind', { target, presetId: created }, 409)
    await reject('bind', { target, presetId: null }, 409)
    return { modelId: added.modelId, versionId: added.versionId, newPublishedVersion: next.versionId, target }
  })
  const second = await start('second')
  await check('Competing HTTP writes across two DSH processes admit one winner', async () => {
    const stale = revision
    const calls = await Promise.all([primary, second].map((host, index) => host.request(admin,
      post({ operation: 'create', expectRevision: stale, name: 'Concurrent ' + index, config: originalConfig }))))
    assert.deepEqual(calls.map(r => r.status).sort(), [200, 409])
    for (const response of calls) {
      const result = await response.json()
      if (response.ok) assert.equal(result.revision, stale + 1)
      else assert.ok(result.message)
    }
    revision++
    const a = await json(primary, admin)
    assert.equal(a.revision, revision)
    assert.equal(a.presets.filter(p => p.name.startsWith('Concurrent ')).length, 1)
    assert.deepEqual(await json(second, admin), a)
    return { previousRevision: stale, revision, statuses: calls.map(r => r.status) }
  })
  await second.stop()
  await check('SIGKILL during fork-and-bind rolls back both records; acknowledged writes survive restart', async () => {
    const before = await json(primary, admin)
    const snapshot = await json(primary, readPath(terrain))
    const exported = await json(primary, admin + '/export')
    const journalBytes = await interruptFork(primary, settings.stateFile, {
      operation: 'fork-and-bind', target: target1, presetId: fork, name: 'Interrupted fork', config: originalConfig, expectRevision: revision,
    })
    primary = await start('restarted')
    assert.deepEqual(await json(primary, admin), before)
    assert.deepEqual(await json(primary, readPath(terrain)), snapshot)
    const recovered = await json(primary, admin + '/export')
    assert.deepEqual(recovered.vegetationPresets, exported.vegetationPresets)
    assert.deepEqual(recovered.models, exported.models)
    const db = new DatabaseSync(settings.stateFile, { readOnly: true })
    try { assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok') } finally { db.close() }
    await commit('bind', { target: target1, presetId: sourcePreset.id })
    await commit('delete', { presetId: fork })
    return { journalBytes, revisionAfterRecovery: before.revision, persistedPreset: fork, sqliteQuickCheck: 'ok' }
  })
  await check('Acceptance overlay enables six bindings only in a separate profile', async () => {
    const patch = await readFile(join(dirname(settings.sourceFile), 'acceptance.patch.yml'), 'utf8')
    const ids = [...patch.matchAll(/^\s*-\s+([a-f0-9-]{36})\s*$/gm)].map(match => match[1])
    assert.equal(ids.length, 2)
    for (const id of ids) {
      const original = seed.presets.find(p => p.id === id)
      assert.equal(original.config.trees.species, 'redMaple')
      assert.equal(original.config.enabled, false)
    }
    const isolated = await start('overlay', { stateFile: join(root, 'overlay.sqlite'), acceptanceEnablePresetIds: ids })
    let enabled = 0
    for (const model of seed.models) {
      const view = await json(isolated, readPath(model))
      enabled += view.meshes.filter(mesh => view.presets.find(p => p.id === mesh.presetId)?.config.enabled).length
    }
    assert.equal(enabled, 6)
    assert.equal((await json(isolated, admin)).revision, initial.revision)
    assert.deepEqual((await json(isolated, admin + '/export')).vegetationPresets, seed.presets)
    assert.ok((await json(primary, readPath(terrain))).presets.filter(p => ids.includes(p.id)).every(p => !p.config.enabled))
    assert.equal(await fileSha256(settings.sourceFile), report.sourceSha256)
    assert.equal(await fileSha256(archive), report.packageSha256)
    return { enabledPresetIds: ids, enabledBindings: enabled, sourceSha256: report.sourceSha256 }
  })
}

try {
  await verify()
  report.success = true
} catch (error) {
  report.error = error.stack ?? String(error)
  process.exitCode = 1
} finally {
  for (const host of hosts.reverse()) await host.stop()
  report.finishedAt = new Date().toISOString()
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ success: report.success, passed: report.checks.filter(c => c.success).length,
    failed: report.checks.filter(c => !c.success).map(c => c.name), reportPath }))
}
