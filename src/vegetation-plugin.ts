import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'
import {
  vegetationPath, vegetationService, type SceneVegetationService, type VegetationCatalog, type VegetationSnapshot, type VegetationView,
} from './vegetation-contract.js'

export const name = 'dsh-tunnel-vegetation'
export const inject = ['webServer']

export interface Config {
  snapshotFile?: string
  acceptanceEnablePresetIds?: string[]
}

function validateSnapshot(snapshot: VegetationSnapshot) {
  assert.equal(snapshot.schemaVersion, 1)
  assert.equal(snapshot.source, 'legacy-http')
  assert.ok(Number.isSafeInteger(snapshot.modelId) && snapshot.modelId > 0)
  assert.ok(Number.isSafeInteger(snapshot.versionId) && snapshot.versionId > 0)
  assert.match(snapshot.sha256, /^[a-f0-9]{64}$/)
  const presets = new Set<string>()
  for (const { id, config } of snapshot.presets) {
    assert.ok(typeof id === 'string' && id.length && !presets.has(id))
    assert.ok(typeof config.enabled === 'boolean' && typeof config.trees.enabled === 'boolean')
    assert.ok(Number.isFinite(config.trees.seed) && typeof config.trees.species === 'string')
    assert.ok(Number.isFinite(config.trees.placement.minDist) && Number.isFinite(config.trees.placement.maxDist))
    presets.add(id)
  }
  const slots = new Set<string>()
  const meshIds = new Set<number>()
  for (const mesh of snapshot.meshes) {
    const slot = mesh.gltfNodeIndex + '/' + mesh.primitiveIndex
    assert.ok(Number.isSafeInteger(mesh.meshNodeId) && mesh.meshNodeId > 0 && !meshIds.has(mesh.meshNodeId))
    assert.ok([mesh.gltfNodeIndex, mesh.gltfMeshIndex, mesh.primitiveIndex].every(i => Number.isSafeInteger(i) && i >= 0))
    assert.ok(!slots.has(slot))
    assert.equal(mesh.presetId, mesh.materialPresetId && presets.has(mesh.materialPresetId) ? mesh.materialPresetId : null)
    slots.add(slot)
    meshIds.add(mesh.meshNodeId)
  }
}

const serialize = (data: unknown) => JSON.stringify(data, null, 2) + '\n'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function readService(file: string | URL, enabledPresetIds: string[]): SceneVegetationService {
  const original = readFileSync(file, 'utf8')
  const catalog: VegetationCatalog | VegetationSnapshot = JSON.parse(original)
  assert.ok(catalog.schemaVersion === 1 || catalog.schemaVersion === 2)
  const snapshots: VegetationSnapshot[] = catalog.schemaVersion === 1 ? [catalog] : catalog.models.map(model => ({
    schemaVersion: 1, source: catalog.source, containerId: catalog.containerId, containerRevision: catalog.containerRevision,
    ...model, presets: catalog.presets,
  }))
  const bound = new Set<string>()
  const sources = new Map<VegetationSnapshot, string>()
  for (const snapshot of snapshots) {
    validateSnapshot(snapshot)
    for (const mesh of snapshot.meshes) {
      if (mesh.presetId) bound.add(mesh.presetId)
    }
    sources.set(snapshot, hash(catalog.schemaVersion === 1 ? original : serialize(snapshot)))
  }
  assert.ok(Array.isArray(enabledPresetIds))
  const enabled = [...new Set(enabledPresetIds)]
  for (const id of enabled) {
    assert.ok(bound.has(id), '验收覆盖需要已绑定的植被预设 ' + id)
    catalog.presets.find(preset => preset.id === id)!.config.enabled = true
  }
  const catalogHashes = catalog.schemaVersion === 2 ? {
    catalogSourceSha256: hash(original), catalogEffectiveSha256: hash(enabled.length ? serialize(catalog) : original),
  } : {}
  const views = new Map<string, VegetationView>()
  const withBindings = new Set<string>()
  for (const snapshot of snapshots) {
    const key = snapshot.modelId + '/' + snapshot.versionId
    assert.ok(!views.has(key), '模型版本重复 ' + key)
    if (snapshot.meshes.some(mesh => mesh.presetId)) withBindings.add(key)
    const sourceSha256 = sources.get(snapshot)!
    views.set(key, { ...snapshot, provenance: {
      sourceSha256, effectiveSha256: enabled.length ? hash(serialize(snapshot)) : sourceSha256,
      enabledPresetIds: enabled, ...catalogHashes,
    } })
  }
  return {
    hasBindings(modelId, versionId) { return withBindings.has(modelId + '/' + versionId) },
    resolve(modelId, versionId) { return structuredClone(views.get(modelId + '/' + versionId) ?? null) },
  }
}

export function apply(ctx: Context, config?: Config): void {
  const file = config?.snapshotFile ?? new URL('../fixtures/vegetation/scene-s0.json', import.meta.url)
  const service = readService(file, config?.acceptanceEnablePresetIds ?? [])
  ctx.provide(vegetationService, service)
  ctx.effect(() => registerProtectedResource(ctx, vegetationPath, async request => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    const query = new URL(request.url).searchParams
    const ids = ['modelId', 'versionId'].map(key => {
      const value = query.get(key) ?? ''
      return query.getAll(key).length === 1 && /^[1-9]\d*$/.test(value) ? Number(value) : NaN
    })
    if (!ids.every(Number.isSafeInteger)) return Response.json({ error: '需要有效的 modelId 和 versionId。' }, { status: 400 })
    const result = service.resolve(ids[0], ids[1])
    if (!result) return Response.json({ error: '该模型版本没有植被快照。' }, { status: 404 })
    return Response.json(result, { headers: { 'cache-control': 'no-store' } })
  }))
}
