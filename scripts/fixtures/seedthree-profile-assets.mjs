// Local DSH acceptance fixture. The published bindings and the renderer are loaded by the profile itself.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const name = 'seedthree-acceptance-assets'
export const inject = ['webServer']

function pickingModel() {
  const positions = Buffer.from(new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]).buffer)
  return Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ name: 'Pick target', primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: positions.length, uri: 'data:application/octet-stream;base64,' + positions.toString('base64') }],
    bufferViews: [{ buffer: 0, byteLength: positions.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] }],
  }))
}

export async function apply(ctx, { terrainFile }) {
  const terrain = await readFile(terrainFile)
  const marker = pickingModel()
  const rows = [
    { data: terrain, modelId: 1, versionId: 9779, name: '梧桐山地形', contentType: 'model/gltf-binary', position: [0, 0, 0] },
    { data: marker, modelId: 99001, versionId: 99002, placementId: 99003, name: '拾取靶', contentType: 'model/gltf+json', position: [-1.209, 126.5, 24.962] },
  ]
  const assets = rows.map(({ data, ...row }) => {
    const assetKey = createHash('sha256').update(data).digest('hex')
    const url = '/seedthree-acceptance/models/' + row.versionId
    ctx.effect(() => ctx.get('webServer').register({
      kind: 'exact', path: url, auth: 'required',
      resource: async () => new Response(data, { headers: { 'content-type': row.contentType } }),
    }))
    return { ...row, assetKey, bytes: data.length, tagId: 1, url, rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z', scale: 1 } }
  })
  if (assets[0].assetKey !== '9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67')
    throw Error('The acceptance scene requires the released model 1/v9779 GLB')
  ctx.provide('tunnelSceneAssets', {
    listSpaces: async () => [{ id: 1, name: '验收空间', parentId: null }],
    resolve: async queries => queries.map(query => {
      // #8's frozen host asks for legacy terrain mesh prefixes. Keep that adapter
      // scoped to the old query contract; the current host consumes this row as
      // an ordinary historical assets-source model and never receives terrainPattern.
      const meshPrefixes = Array.isArray(query?.meshPrefixes) ? query.meshPrefixes : []
      const legacyPattern = meshPrefixes.find(ref => ref?.modelId === 1 && typeof ref.meshPattern === 'string')?.meshPattern
      return {
        assets: assets.map(asset => asset.modelId === 1 && legacyPattern
          ? { ...asset, terrainPattern: legacyPattern }
          : asset),
        issues: [],
      }
    }),
  })
}
