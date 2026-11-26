import * as THREE from 'three'
import { buildAssets } from '../packages/dsh-seedthree-renderer/src/vendor/seedthree/src/api/seedthree.js'
import {
  acquireFarCardAsset, acquireSeedthreeFarCard, bakeTreeCard, degradeSeedthreeMaterials,
  prepareNearSourceCapture, releaseFarCardAsset, releaseSeedthreeFarCard, seedthreeExemplarCacheKey, shouldLoadLeafVariant,
} from '../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/engine'
import {
  bakeBalancedFarCardAsset, bakeFarCardAsset, LOW_QUALITY_CONTRACT, releaseBakeContext,
} from '../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/far-cards/baker'
import { NEAR_SOURCE_CONTRACT } from '../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/far-cards/near-source'
import { makeFarCardDescriptor } from '../packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/far-cards/types'

// Compact capture from the renderer source. Three crossed leaves with the production
// PBR inputs keep software rasterization practical for all 32 balanced capture views.
export async function measureTintAtlases({ presets, textureRoot }) {
  const size = 32
  const assetBase = textureRoot.replace(/\/+$/, '')
  const loader = new THREE.TextureLoader()
  const textures = new Map()
  const geometry = new THREE.PlaneGeometry(2, 2).translate(0, 1, 0)
  const releases = []
  const devices = new Set()
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const context = getContext.call(this, type, ...args)
    if (context && /webgl/i.test(type)) {
      const debug = context.getExtension('WEBGL_debug_renderer_info')
      const device = debug && context.getParameter(debug.UNMASKED_RENDERER_WEBGL)
      if (!/SwiftShader|llvmpipe/i.test(device)) throw Error('Software capture required: ' + device)
      devices.add(device)
    }
    return context
  }

  async function loadTexture(path, { srgb }) {
    if (!shouldLoadLeafVariant(path)) return null
    if (!textures.has(path)) {
      textures.set(path, loader.loadAsync(path).then(texture => {
        texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
        return texture
      }).catch(() => null))
    }
    return textures.get(path)
  }
  async function source(spec) {
    const assets = await buildAssets({ species: spec.species, controls: spec.controls, loadTexture, assetsDir: assetBase })
    if (!assets.leafTexture?.image?.naturalWidth) throw Error('Missing source albedo for ' + spec.species)
    const leaves = new THREE.InstancedMesh(geometry, assets.leafMat, 3)
    leaves.name = 'foliage'
    leaves.setMatrixAt(0, new THREE.Matrix4())
    leaves.setMatrixAt(1, new THREE.Matrix4().makeRotationY(Math.PI / 2))
    leaves.setMatrixAt(2, new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(0, 1, -1))
    leaves.computeBoundingBox()
    const group = new THREE.Group()
    group.add(leaves)
    group.updateMatrixWorld()
    releases.push(() => {
      leaves.dispose()
      for (const value of new Set(Object.values(assets))) if (value?.isMaterial) value.dispose()
    })
    return group
  }
  async function capture(spec, seed, group, quality) {
    const sourceKey = seedthreeExemplarCacheKey({ ...spec, level: 'LOD0', assetBase, sunUuid: 'none' })
    if (quality === 'legacy') {
      const key = sourceKey + '|far'
      const card = await acquireSeedthreeFarCard(key, () => bakeTreeCard(group, 1, { size, degrade: degradeSeedthreeMaterials }))
      if (!card) throw Error('Missing compatibility capture')
      releases.push(() => releaseSeedthreeFarCard(key, card))
      return { key, asset: card, color: [card.texture, card.topTexture] }
    }
    const balanced = quality === 'balanced'
    const contract = balanced ? NEAR_SOURCE_CONTRACT : LOW_QUALITY_CONTRACT
    const descriptor = makeFarCardDescriptor({
      ...contract, quality, captureResolution: size,
      sourceKey: balanced ? sourceKey + '|capture-seed=' + seed : sourceKey,
    })
    const asset = await acquireFarCardAsset(descriptor, request => balanced
      ? bakeBalancedFarCardAsset(request, { prepareSource: src => prepareNearSourceCapture(src, seed) })
      : bakeFarCardAsset(request, { degrade: degradeSeedthreeMaterials }), { source: group })
    if (!asset) throw Error('Missing ' + quality + ' capture')
    releases.push(() => releaseFarCardAsset(asset.key, asset))
    return { key: asset.key, asset, color: balanced ? [asset.textures[0]] : asset.textures, data: balanced ? asset.textures[1] : null }
  }
  function compareColors(a, b) {
    let covered = 0
    let changed = 0
    let alphaDifferences = 0
    for (let t = 0; t < a.color.length; t++) {
      const from = a.color[t].image.data, to = b.color[t].image.data
      for (let i = 0; i < from.length; i += 4) {
        if (from[i + 3] !== to[i + 3]) alphaDifferences++
        if (!from[i + 3]) continue
        covered++
        if ([0, 1, 2].some(k => Math.abs(from[i + k] - to[i + k]) > 1)) changed++
      }
    }
    const dataDifferences = a.data?.image.data.reduce((sum, value, i) => sum + Number(value !== b.data.image.data[i]), 0) ?? 0
    return { covered, changed, alphaDifferences, dataDifferences }
  }
  function previewImage(texture) {
    const { data, width, height } = texture.image
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const image = new ImageData(width, height)
    for (let y = 0; y < height; y++) {
      const start = y * width * 4
      image.data.set(data.subarray(start, start + width * 4), (height - y - 1) * width * 4)
    }
    canvas.getContext('2d').putImageData(image, 0, 0)
    return canvas.toDataURL('image/png').split(',')[1]
  }
  try {
    const inputs = [
      ['original', presets.original], ['warm', presets.singleWarm], ['restored', presets.singleGreen],
      ['cool', presets.mixWarm, 0], ['coolAgain', presets.mixGreen, 0],
      ['mapleWarm', presets.mixWarm, 1], ['mapleRestored', presets.mixGreen, 1],
    ]
    const captures = {}
    for (const [label, config, row] of inputs) {
      const spec = row === undefined ? config.trees : config.trees.speciesMix[row]
      const captureSeed = config.trees.seed + 1 + (row ?? 0)
      const group = await source(spec)
      for (const quality of ['legacy', 'low', 'balanced']) {
        captures[quality] ??= {}
        captures[quality][label] = await capture(spec, captureSeed, group, quality)
      }
    }
    const results = {}
    for (const [quality, sets] of Object.entries(captures)) {
      results[quality] = {
        keys: Object.fromEntries(Object.entries(sets).map(([name, sample]) => [name, sample.key])),
        images: Object.fromEntries(['original', 'warm', 'restored', 'cool', 'mapleWarm', 'mapleRestored'].map(
          name => [name, previewImage(sets[name].color[0])])),
        sameCachedAsset: sets.cool.asset === sets.coolAgain.asset,
        differentCachedAsset: sets.warm.asset !== sets.cool.asset && sets.warm.asset !== sets.restored.asset,
        albedoSizes: sets.warm.color.map(t => [t.image.width, t.image.height]),
        dataSize: sets.warm.data ? [sets.warm.data.image.width, sets.warm.data.image.height] : null,
        comparisons: {
          warmVsOriginal: compareColors(sets.warm, sets.original),
          warmVsCool: compareColors(sets.warm, sets.cool),
          restoredOak: compareColors(sets.original, sets.restored),
          unchangedMixOak: compareColors(sets.cool, sets.coolAgain),
          restoreMaple: compareColors(sets.mapleWarm, sets.mapleRestored),
        },
      }
    }
    return { devices: [...devices], size, results }
  } finally {
    releases.reverse().forEach(release => release())
    for (const entry of textures.values()) (await entry)?.dispose()
    geometry.dispose()
    releaseBakeContext()
    HTMLCanvasElement.prototype.getContext = getContext
  }
}
