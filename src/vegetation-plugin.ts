import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'
import {
  vegetationPath, vegetationService, type SceneVegetationService, type VegetationSnapshot, type VegetationView,
} from './vegetation-contract.js'

export const name = 'dsh-tunnel-vegetation'
export const inject = ['webServer']

export interface Config {
  snapshotFile?: string
  acceptanceEnablePresetIds?: string[]
}

function readSnapshot(file: string | URL, enabledPresetIds: string[]): VegetationView {
  const original = readFileSync(file, 'utf8')
  const snapshot: VegetationSnapshot = JSON.parse(original)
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
  assert.ok(Array.isArray(enabledPresetIds))
  const bound = new Set(snapshot.meshes.map(mesh => mesh.presetId).filter(Boolean))
  for (const id of enabledPresetIds) {
    assert.ok(bound.has(id), '验收覆盖需要已绑定的植被预设 ' + id)
    snapshot.presets.find(preset => preset.id === id)!.config.enabled = true
  }
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const sourceSha256 = hash(original)
  const effectiveSha256 = enabledPresetIds.length ? hash(JSON.stringify(snapshot, null, 2) + '\n') : sourceSha256
  return { ...snapshot, provenance: { sourceSha256, effectiveSha256, enabledPresetIds: [...new Set(enabledPresetIds)] } }
}

export function apply(ctx: Context, config?: Config): void {
  const file = config?.snapshotFile ?? new URL('../fixtures/vegetation/terrain.json', import.meta.url)
  const snapshot = readSnapshot(file, config?.acceptanceEnablePresetIds ?? [])
  const service: SceneVegetationService = {
    resolve(modelId, versionId) {
      return modelId === snapshot.modelId && versionId === snapshot.versionId ? structuredClone(snapshot) : null
    },
  }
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
