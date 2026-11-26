import * as THREE from 'three'
import { bakeReferenceOuterRingAsset } from './reference-baker'
import { assembleUnitAtlas, type FarCardMipPayload } from '../far-cards/pixels'
import { computeFarCardLayout, box3Like } from '../far-cards/layout'
import {
  bakeHemisphereAtlasUnits,
  type BakerDeps,
  type LowQualityBakeOptions,
} from '../far-cards/baker'
import { estimateAssetGpuBytes } from '../far-cards/quality'
import {
  outerRingCardCacheKey,
  type OuterRingCardAsset,
  type OuterRingCardDescriptor,
} from './types'
import { canopyAtlasUvRect, canopyCaptureViews, canopyGrid } from './layout'

/**
 * 更远环树卡烘焙组装（；交接文档 §三.B）。
 *
 * 捕获/像素链完全复用均衡档已验证实现（`bakeHemisphereAtlasUnits`，均衡档同函数），
 * 差异仅在方向集（canopy 4×4 / 6×4）、分辨率契约与图集网格；资产键 `s3canopy|...`
 * 与旧卡隔离。中性底色不含太阳明暗——调太阳/外观不重烘（§6.1 冻结边界）。
 */

/** canopy 烘焙请求（descriptor/取消语义与旧卡同构：批次间检查 signal） */
export interface OuterRingCardBakeRequest {
  source: THREE.Object3D
  descriptor: OuterRingCardDescriptor
  signal: AbortSignal
}

/** 单元烘焙编排 + 图集组装 → canopy 资产（无 GL 时注入假渲染器 deps 供单测） */
export async function bakeOuterRingCardAsset(
  request: OuterRingCardBakeRequest,
  opts: LowQualityBakeOptions = {},
  deps: BakerDeps = {},
): Promise<OuterRingCardAsset | null> {
  if (request.descriptor.sourceKey.startsWith('s3canopy-reference|')) {
    return bakeReferenceOuterRingAsset(request, opts, deps)
  }
  const { descriptor, signal } = request
  const quality = descriptor.quality
  const grid = canopyGrid(quality)
  const result = await bakeHemisphereAtlasUnits(
    {
      source: request.source,
      signal,
      size: descriptor.captureResolution,
      alphaCutoff: descriptor.alphaCutoff,
      buildViews: layout => canopyCaptureViews(quality, layout, layout.centerXZ),
    },
    opts,
    deps,
  )
  if (!result || signal.aborted) return null
  const { albedoUnits, normalAoUnits } = result
  if (albedoUnits.length !== grid.viewCount || normalAoUnits.length !== grid.viewCount) {
    return null
  }
  const albedoAtlas = assembleUnitAtlas(albedoUnits as FarCardMipPayload[], {
    cols: grid.azimuth,
    rows: grid.elevation,
  })
  const normalAoAtlas = assembleUnitAtlas(normalAoUnits as FarCardMipPayload[], {
    cols: grid.azimuth,
    rows: grid.elevation,
  })

  const toTexture = (
    payload: ReturnType<typeof assembleUnitAtlas>,
    colorSpace: THREE.ColorSpace,
  ): THREE.DataTexture => {
    const base = payload.levels[0]!
    const tex = new THREE.DataTexture(base.data, base.width, base.height)
    tex.mipmaps = payload.levels.map(l => ({ data: l.data, width: l.width, height: l.height }))
    tex.needsUpdate = true
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.generateMipmaps = false
    tex.colorSpace = colorSpace
    return tex
  }
  const albedo = toTexture(albedoAtlas, THREE.SRGBColorSpace)
  const normalAo = toTexture(normalAoAtlas, THREE.NoColorSpace)
  if (signal.aborted) {
    albedo.dispose()
    normalAo.dispose()
    return null
  }

  // 视图元数据：与图集单元一一对应（uvRect = canopyAtlasUvRect）
  const src = request.source
  const box = new THREE.Box3().setFromObject(src)
  const layout = computeFarCardLayout(box3Like(box))
  const center: [number, number, number] = [layout.centerXZ[0], layout.originY, layout.centerXZ[1]]
  const extent = layout.frameSize
  const bases = canopyCaptureViews(quality, layout, layout.centerXZ)
  const views = bases.map((basis, vi) => ({
    direction: [...basis.direction] as [number, number, number],
    right: [...basis.right] as [number, number, number],
    up: [...basis.up] as [number, number, number],
    origin: [...center] as [number, number, number],
    extent: [extent, extent] as [number, number],
    uvRect: canopyAtlasUvRect(quality, vi),
  }))

  const cpuBytes =
    albedoUnits.reduce((s, p) => s + p.mipmaps.reduce((a, m) => a + m.data.byteLength, 0), 0) +
    normalAoUnits.reduce((s, p) => s + p.mipmaps.reduce((a, m) => a + m.data.byteLength, 0), 0)

  return {
    key: outerRingCardCacheKey(descriptor),
    descriptor,
    textures: [albedo, normalAo],
    views,
    pivot: new THREE.Vector3(0, 0, 0),
    bounds: box.clone(),
    estimatedGpuBytes: estimateAssetGpuBytes([
      { width: albedoAtlas.width, height: albedoAtlas.height },
      { width: normalAoAtlas.width, height: normalAoAtlas.height },
    ]),
    estimatedCpuBytes: cpuBytes,
  }
}
