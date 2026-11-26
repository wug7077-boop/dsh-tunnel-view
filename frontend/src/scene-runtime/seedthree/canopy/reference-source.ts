import type * as THREE from 'three'
import { REFERENCE_TREE_SEEDS, REFERENCE_TREE_CONTROLS } from './reference-recipe.js'

/** 与 reference-forest-grass.html 同源的团簇阔叶冠；近、中、旧远卡不消费本参数。 */
export const REFERENCE_OUTER_RING_SOURCE_VERSION = 'reference-white-oak-p2'
export const REFERENCE_OUTER_RING_VARIANT_COUNT = 4
export const REFERENCE_OUTER_RING_CONTROLS = REFERENCE_TREE_CONTROLS

export function referenceOuterRingSourceSpec(variant: number) {
  const index =
    ((Math.trunc(Number.isFinite(variant) ? variant : 0) % REFERENCE_OUTER_RING_VARIANT_COUNT) +
      REFERENCE_OUTER_RING_VARIANT_COUNT) %
    REFERENCE_OUTER_RING_VARIANT_COUNT
  return {
    species: 'whiteOak',
    seed: REFERENCE_TREE_SEEDS[index]!,
    controls: { ...REFERENCE_OUTER_RING_CONTROLS },
    lod: { meshQuality: 0.35 },
    level: 'LOD0' as const,
    sourceKey: `s3canopy-reference|${REFERENCE_OUTER_RING_SOURCE_VERSION}|variant=${index}`,
  }
}

/**
 * vendor 仍只经 engine 门面调用。回调负责原有纹理加载及资源所有权，外环仅返回
 * 专用源键与完整 LOD0 树形，不把近环 exemplar 缓存键误当本资产键。
 */
export async function createReferenceOuterRingSource(
  variant: number,
  createTree: (
    spec: ReturnType<typeof referenceOuterRingSourceSpec>,
  ) => Promise<{ source: THREE.Object3D; release: () => void } | null>,
): Promise<{ source: THREE.Object3D; sourceKey: string; release: () => void } | null> {
  const spec = referenceOuterRingSourceSpec(variant)
  const result = await createTree(spec)
  if (!result) return null
  return { ...result, sourceKey: spec.sourceKey }
}
