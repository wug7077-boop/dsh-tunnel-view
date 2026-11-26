// The four acceptance-only models exist in the new catalog. Freeze their six
// placements and the exact remaining geometry list before opening the browser.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export function matchedPlacementManifest(spec, legacyMembers) {
  const excluded = new Map([
    [1001874, 1001871],
    [1001875, 1001871],
    [1001879, 1001876],
    [1001884, 1001881],
    [1001885, 1001881],
    [1001889, 1001886],
  ])
  if (spec.slots?.length !== 1 || spec.slots[0].baseline.container.id !== 'scene-s0')
    throw Error('Expected original overview')
  const original = spec.slots[0].geometries
  const removed = original.filter((r) => excluded.has(r.placementId))
  const remaining = original.filter((r) => !excluded.has(r.placementId))
  if (
    original.length !== 3675 ||
    remaining.length !== 3669 ||
    new Set(removed.map((r) => r.placementId)).size !== 6 ||
    !removed.every((r) => r.modelId === excluded.get(r.placementId) && r.versionId === r.modelId + 1)
  )
    throw Error('Six approved acceptance placements are not present exactly once')
  const remainingKeys = new Set(remaining.map((r) => r.assetKey))
  const removedKeys = [...new Set(removed.map((r) => r.assetKey))]
  const paths = (keys) => keys.map((key) => spec.assets[key].url).sort()
  const bridgeReplay = []
  if (legacyMembers) {
    const rows = new Map(legacyMembers.map(([key, position]) => [key, position]))
    if (legacyMembers.length !== 3669 || rows.size !== 3669)
      throw Error('Expected the actual 3669-member legacy snapshot')
    for (const [modelId, tagId, x] of [
      [9770, 14260, -30.125],
      [9773, 14261, 30.125],
    ]) {
      const from = remaining.filter((r) => r.modelId === modelId)
      const to = rows.get(modelId + ':' + tagId)
      if (
        from.length !== 1 ||
        from[0].tagId !== 14259 ||
        JSON.stringify(from[0].position) !== '[0,105,120]' ||
        JSON.stringify(to) !== JSON.stringify([x, 105, 320])
      )
        throw Error('Unexpected bridge identity or position')
      const change = { modelId, versionId: from[0].versionId, tagId, position: to }
      bridgeReplay.push(change)
      remaining[remaining.indexOf(from[0])] = { ...from[0], tagId, position: to }
    }
    for (const item of remaining) {
      const key = item.modelId + ':' + (item.tagId ?? item.modelId)
      if (!rows.has(key) || JSON.stringify(rows.get(key)) !== JSON.stringify(item.position))
        throw Error('Legacy position differs after bridge replay: ' + item.modelId)
      rows.delete(key)
    }
  }
  const hash = (rows) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  return {
    placementIds: [...excluded.keys()],
    expectedRemaining: remaining.length,
    before: hash(original),
    after: hash(remaining),
    bridgeReplay,
    sharedPaths: paths(removedKeys.filter((k) => remainingKeys.has(k))),
    exclusivePaths: paths(removedKeys.filter((k) => !remainingKeys.has(k))),
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, specPath, out, memberFile] = process.argv
  if (!out) throw Error('Pass deployment manifest, live overview JSON and output manifest')
  const cfg = JSON.parse(await readFile(base, 'utf8'))
  cfg.old.expectedPlacements = 3669
  cfg.new.expectedMounted = 3669
  cfg.new.expectedPlacements = 3669
  cfg.new.workloadFilter = matchedPlacementManifest(
    JSON.parse(await readFile(specPath, 'utf8')),
    memberFile ? JSON.parse(await readFile(memberFile, 'utf8')) : null,
  )
  await writeFile(out, JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}
