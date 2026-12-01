import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isVegetationAssetSource, vegetationModelKey, type VegetationAssetSource, type VegetationCatalog,
  type VegetationSnapshot, type VegetationView } from './vegetation-contract.js'
import { HttpDomainError } from './domain-error.js'
import { vegetationSurfacePreset } from './vegetation-vocabulary.js'

export type CatalogModel = VegetationCatalog['models'][number]
export const serialize = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function catalogFrom(source: VegetationSnapshot | VegetationCatalog): VegetationCatalog {
  if (source.schemaVersion === 2) return source
  assert.equal(source.schemaVersion, 1)
  const { schemaVersion, source: origin, containerId, containerRevision, presets, ...model } = source
  return {
    schemaVersion: 2,
    source: origin,
    containerId,
    containerRevision,
    assetRefs: {},
    placements: [],
    presets,
    models: [model],
  }
}

function validate(catalog: VegetationCatalog) {
  assert.equal(catalog.source, 'legacy-http')
  const presets = new Set<string>()
  for (const { id, config } of catalog.presets) {
    assert.ok(typeof id === 'string' && id.length && !presets.has(id))
    assert.ok(typeof config.enabled === 'boolean' && typeof config.trees.enabled === 'boolean')
    assert.ok(Number.isFinite(config.trees.seed) && typeof config.trees.species === 'string')
    assert.ok(Number.isFinite(config.trees.placement.minDist) && Number.isFinite(config.trees.placement.maxDist))
    presets.add(id)
  }
  const versions = new Set<string>()
  for (const model of catalog.models) {
    assert.ok(
      Number.isSafeInteger(model.modelId) &&
        model.modelId > 0 &&
        Number.isSafeInteger(model.versionId) &&
        model.versionId > 0
    )
    assert.match(model.sha256, /^[a-f0-9]{64}$/)
    assert.ok(model.assetSource === undefined || isVegetationAssetSource(model.assetSource))
    const key = vegetationModelKey(model)
    assert.ok(!versions.has(key))
    versions.add(key)
    const slots = new Set<string>(),
      ids = new Set<number>()
    for (const mesh of model.meshes) {
      const slot = mesh.gltfNodeIndex + '/' + mesh.primitiveIndex
      assert.ok(Number.isSafeInteger(mesh.meshNodeId) && mesh.meshNodeId > 0 && !ids.has(mesh.meshNodeId))
      assert.ok(
        [mesh.gltfNodeIndex, mesh.gltfMeshIndex, mesh.primitiveIndex].every(
          (i) => Number.isSafeInteger(i) && i >= 0
        )
      )
      assert.ok(!slots.has(slot))
      slots.add(slot)
      ids.add(mesh.meshNodeId)
      assert.ok(mesh.presetId === null || presets.has(mesh.presetId))
    }
  }
}

function snapshot(catalog: VegetationCatalog, model: CatalogModel): VegetationSnapshot {
  return {
    schemaVersion: 1,
    source: catalog.source,
    containerId: catalog.containerId,
    containerRevision: catalog.containerRevision,
    ...model,
    presets: catalog.presets,
  }
}

export function referencedSurfaces(presets: VegetationCatalog['presets']) {
  const ids = new Set<string>()
  for (const preset of presets) {
    const surface = preset.config.surface as { presetId?: unknown } | null | undefined
    if (typeof surface?.presetId === 'string') ids.add(surface.presetId)
  }
  if (!ids.size) return {}
  return { surfacePresets: [...ids].map((id) => vegetationSurfacePreset(id)).filter((value) => value !== null) }
}

export async function openVegetationStore(file: string, sourceFile: string | URL, enabledPresetIds: string[]) {
  if (file !== ':memory:') await mkdir(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(
      'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS vegetation (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, source TEXT NOT NULL, catalog TEXT NOT NULL)'
    )
    let seed = db.prepare('SELECT source FROM vegetation WHERE id=1').get()
    if (!seed) {
      const source = await readFile(sourceFile, 'utf8')
      const catalog = catalogFrom(JSON.parse(source))
      validate(catalog)
      db.prepare('INSERT OR IGNORE INTO vegetation VALUES(1,1,?,?)').run(source, JSON.stringify(catalog))
      seed = db.prepare('SELECT source FROM vegetation WHERE id=1').get()!
    }
    const original = String(seed.source)
    const originalShape = JSON.parse(original) as VegetationSnapshot | VegetationCatalog
    const originalCatalog = catalogFrom(originalShape)
    validate(originalCatalog)
    const catalogSourceSha256 = hash(original)
    const sourceHashes = new Map(
      originalCatalog.models.map((model) => [
        vegetationModelKey(model),
        originalShape.schemaVersion === 1
          ? catalogSourceSha256
          : hash(serialize(snapshot(originalCatalog, model))),
      ])
    )
    const enabled = [...new Set(enabledPresetIds)]
    for (const id of enabled)
      assert.ok(
        originalCatalog.models.some((model) => model.meshes.some((mesh) => mesh.presetId === id)),
        '验收覆盖需要已绑定的植被预设 ' + id
      )

    const getRevision = db.prepare('SELECT revision FROM vegetation WHERE id=1')
    const getState = db.prepare('SELECT revision, catalog FROM vegetation WHERE id=1')
    const update = db.prepare('UPDATE vegetation SET revision=revision+1, catalog=? WHERE id=1')
    let cachedRevision = 0
    let current: VegetationCatalog
    const views = new Map<string, VegetationView>()
    const bound = new Set<string>()
    const boundTerrainModels = new Set<number>()

    function read() {
      const revision = Number(getRevision.get()!.revision)
      if (revision !== cachedRevision) {
        const row = getState.get()!
        current = JSON.parse(String(row.catalog))
        const effective = enabled.length ? structuredClone(current) : current
        for (const p of effective.presets) if (enabled.includes(p.id)) p.config.enabled = true
        const catalogHashes =
          originalShape.schemaVersion === 2
            ? {
                catalogSourceSha256,
                catalogEffectiveSha256:
                  Number(row.revision) === 1 && !enabled.length ? catalogSourceSha256 : hash(serialize(effective)),
              }
            : {}
        views.clear()
        bound.clear()
        boundTerrainModels.clear()
        for (const model of effective.models) {
          const key = vegetationModelKey(model)
          const value = snapshot(effective, model)
          const effectiveSha256 = hash(serialize(value))
          const sourceSha256 = sourceHashes.get(key) ?? model.sha256
          const surfaces = referencedSurfaces(
            value.presets.filter((p) => model.meshes.some((m) => m.presetId === p.id))
          )
          views.set(key, {
            ...value,
            ...surfaces,
            provenance: {
              sourceSha256,
              effectiveSha256: Number(row.revision) === 1 && !enabled.length ? sourceSha256 : effectiveSha256,
              enabledPresetIds: enabled,
              ...catalogHashes,
            },
          })
          if (model.meshes.some((m) => m.presetId)) {
            bound.add(key)
            if (model.assetSource === 'terrain') boundTerrainModels.add(model.modelId)
          }
        }
        cachedRevision = Number(row.revision)
      }
      return { revision: cachedRevision, catalog: current }
    }

    function edit(expectRevision: unknown, mutate: (catalog: VegetationCatalog) => string | undefined) {
      if (!Number.isSafeInteger(expectRevision)) throw new HttpDomainError(400, '需要有效的 expectRevision。')
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = getState.get()!
        if (Number(row.revision) !== expectRevision)
          throw new HttpDomainError(409, '植被目录已更新，请保留草稿并核对最新修订。')
        const catalog: VegetationCatalog = JSON.parse(String(row.catalog))
        const presetId = mutate(catalog)
        update.run(JSON.stringify(catalog))
        db.exec('COMMIT')
        return { revision: Number(row.revision) + 1, ...(presetId ? { presetId } : {}) }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    return {
      read,
      edit,
      close: () => db.close(),
      hasTerrainBindings(modelId: number) {
        read()
        return boundTerrainModels.has(modelId)
      },
      hasBindings(modelId: number, versionId: number, assetSource?: VegetationAssetSource) {
        read()
        return bound.has(vegetationModelKey({ modelId, versionId, assetSource }))
      },
      resolve(modelId: number, versionId: number, assetSource?: VegetationAssetSource) {
        read()
        return structuredClone(views.get(vegetationModelKey({ modelId, versionId, assetSource })) ?? null)
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
