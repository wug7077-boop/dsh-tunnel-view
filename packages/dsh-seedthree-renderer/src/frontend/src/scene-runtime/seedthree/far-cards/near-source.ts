import * as THREE from 'three'
import {
  balancedDirectionFromAngles,
  box3Like,
  FRAME_MARGIN,
  projectBoxHalfExtent,
  type FarCardCaptureView,
} from './layout'
import type { FarCardBakeDescriptor } from './types'
import { NEAR_SOURCE_DATA_LAYOUT, NEAR_SOURCE_OCT_GLSL } from './near-source-data'
import {
  PIXEL_BATCH_SIZE,
  runSyncWork,
  runCooperativeWork,
  type BakeCheckpoint,
  type CooperativeWork,
} from './cooperative-work'

/** p3 保留外置捕获相机；p4 将最高排改为真正天顶并按列保留捕获右轴，
 * 配合显示端逐视图滚转校正，消除穿越天顶时八个斜俯视轮廓之间的跳变。
 * p5 修复真实 SSS 材质分类，捕获恢复树冠法线、叶色与透光；
 * p6 与近中环统一改用真实冠心受光；p7 保留粗 mip 法线集中度，旧图集失效重烘。 */
export const NEAR_SOURCE_CONTRACT = {
  pipelineVersion: 's3far-near-source-p7',
  directionSetVersion: 'dir-near-hemi-8x4-pole-2',
  channelLayoutVersion: NEAR_SOURCE_DATA_LAYOUT,
  mipPolicyVersion: 'mip-near-oct-moment-2',
  defaultCaptureResolution: 256,
} as const
export const NEAR_SOURCE_ELEVATIONS = [0, 30, 60, 90] as const
export const NEAR_SOURCE_GRID = { azimuth: 8, elevation: 4, viewCount: 32 } as const

export function isNearSourceDescriptor(d: FarCardBakeDescriptor): boolean {
  return (
    d.quality === 'balanced' &&
    (d.channelLayoutVersion === NEAR_SOURCE_CONTRACT.channelLayoutVersion ||
      d.channelLayoutVersion === 'atlas-alb-srgb+near-normal-ao-linear-1')
  )
}

export function isPackedNearSourceDescriptor(d: FarCardBakeDescriptor): boolean {
  return d.quality === 'balanced' && d.channelLayoutVersion === NEAR_SOURCE_DATA_LAYOUT
}

/** 一株内透光色必须一致；不同色不能静默套用第一种叶色。 */
export function nearSourceTransmissionColor(root: THREE.Object3D): [number, number, number] {
  let color: [number, number, number] | undefined
  root.traverse(o => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh) return
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!material.userData.seedthreeCanopyLighting) continue
      const c = (material.userData.seedthreeLeafTransmissionColor ?? [0, 0, 0]) as [
        number,
        number,
        number,
      ]
      if (color && c.some((v, i) => Math.abs(v - color![i]!) > 1e-6))
        throw new Error('同株近环源含多种透光色，当前两图契约无法一致表达')
      color = [c[0], c[1], c[2]]
    }
  })
  return color ?? [0, 0, 0]
}

export function nearSourceDirections(): Array<[number, number, number]> {
  return NEAR_SOURCE_ELEVATIONS.flatMap(e =>
    Array.from({ length: NEAR_SOURCE_GRID.azimuth }, (_, i) =>
      balancedDirectionFromAngles(i * 45, e),
    ),
  )
}

export function nearSourceUvRect(i: number): [number, number, number, number] {
  const x = (i % 8) / 8
  const y = Math.floor(i / 8) / 4
  return [x, y, x + 1 / 8, y + 1 / 4]
}

export function nearSourceCaptureViews(
  center: THREE.Vector3,
  extent: number,
  bounds?: THREE.Box3,
): FarCardCaptureView[] {
  const views = nearSourceDirections().map((direction, index) => {
    const forward = new THREE.Vector3(...direction).negate()
    // 天顶方向没有方位，不能用固定 upRef 擅自换掉八列右轴；显示端依该列旋转 UV。
    const az = ((index % NEAR_SOURCE_GRID.azimuth) * Math.PI) / 4
    const right = new THREE.Vector3(Math.cos(az), 0, -Math.sin(az))
    const up = new THREE.Vector3().crossVectors(right, forward).normalize()
    return {
      direction,
      right: right.toArray() as [number, number, number],
      up: up.toArray() as [number, number, number],
      origin: center.toArray() as [number, number, number],
      extent,
      yaw: 0,
    }
  })
  // 旧三方向仅检查水平投影；新增俯视必须覆盖每个 right/up 的完整冠幅。
  if (bounds) {
    const box = box3Like(bounds)
    for (const view of views) {
      extent = Math.max(
        extent,
        2 * FRAME_MARGIN * projectBoxHalfExtent(box, view.right),
        2 * FRAME_MARGIN * projectBoxHalfExtent(box, view.up),
      )
    }
    views.forEach(view => {
      view.extent = extent
    })
  }
  return views
}

/** 捕获派生材质只覆盖输出，复用近环材质的底色、裁切与最终着色法线。 */
export function applyNearSourceCapturePass(
  root: THREE.Object3D,
  mode: 'albedo' | 'normal' | 'data',
): () => void {
  const entries: Array<{
    mesh: THREE.Mesh
    original: THREE.Material | THREE.Material[]
    copies: THREE.Material[]
  }> = []
  root.updateMatrixWorld(true)
  const worldNormalToTree = new THREE.Matrix3().setFromMatrix4(root.matrixWorld).transpose()
  try {
    root.traverse(o => {
      const mesh = o as THREE.Mesh
      if (!mesh.isMesh) return
      const original = mesh.material
      const sources = Array.isArray(original) ? original : [original]
      if (sources.some(source => !(source as THREE.MeshStandardMaterial).isMeshStandardMaterial)) {
        throw new Error('近环同源捕获需要已适配的标准材质')
      }
      const copies = sources.map(source => {
        const copy = source.clone() as THREE.MeshStandardMaterial
        const sourceCompile = source.onBeforeCompile
        copy.toneMapped = false
        copy.fog = false
        copy.userData.nearSourceCapturePass = mode
        copy.customProgramCacheKey = () => `${source.customProgramCacheKey()}|near-capture=${mode}`
        copy.onBeforeCompile = (shader, renderer) => {
          sourceCompile.call(copy, shader, renderer)
          const anchor = '#include <opaque_fragment>'
          if (!shader.fragmentShader.includes(anchor)) throw new Error('近环捕获输出锚点缺失')
          shader.uniforms.uCaptureWorldNormalToTree = { value: worldNormalToTree }
          shader.fragmentShader = `uniform mat3 uCaptureWorldNormalToTree;\n${mode === 'data' ? NEAR_SOURCE_OCT_GLSL : ''}\n${shader.fragmentShader}`
          const normal =
            'normalize(uCaptureWorldNormalToTree * inverseTransformDirection(normal, viewMatrix))'
          const leaf =
            source.userData.seedthreeCanopyLighting === true &&
            !!shader.uniforms.seedthreeLeafTransmissionColor
          const mask = shader.uniforms.seedthreeLeafTransmissionMap
            ? 'texture2D(seedthreeLeafTransmissionMap,vMapUv).r'
            : '1.0'
          const transmission = leaf ? `clamp(vSeedthreeLeafThickness * ${mask},0.0,1.0)` : '0.0'
          const output =
            mode === 'albedo'
              ? 'outgoingLight = diffuseColor.rgb;'
              : mode === 'data'
                ? `outgoingLight = vec3(nearEncodeOct(${normal}),${transmission});`
                : `outgoingLight = ${normal} * 0.5 + 0.5;`
          shader.fragmentShader = shader.fragmentShader.replace(anchor, `${output}\n${anchor}`)
        }
        return copy
      })
      entries.push({ mesh, original, copies })
      mesh.material = Array.isArray(original) ? copies : copies[0]!
    })
  } catch (error) {
    for (const entry of entries) {
      entry.mesh.material = entry.original
      entry.copies.forEach(m => m.dispose())
    }
    throw error
  }
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const entry of entries) {
      entry.mesh.material = entry.original
      entry.copies.forEach(m => m.dispose())
    }
  }
}

/** MSAA 法线图读回：从独立覆盖率恢复线性编码，不做 sRGB 解码。 */
export function straightenCapturedNormals(bytes: Uint8Array): Uint8Array {
  return runSyncWork(straightenCapturedNormalsWork(bytes))
}

export function straightenCapturedNormalsCooperative(
  bytes: Uint8Array,
  checkpoint: BakeCheckpoint,
): Promise<Uint8Array | null> {
  return runCooperativeWork(straightenCapturedNormalsWork(bytes), checkpoint)
}

function* straightenCapturedNormalsWork(bytes: Uint8Array): CooperativeWork<Uint8Array> {
  const out = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i += 4) {
    if (i % (PIXEL_BATCH_SIZE * 4) === 0) yield
    const a = bytes[i + 3]!
    if (!a) continue
    for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, Math.round((bytes[i + c]! * 255) / a))
    out[i + 3] = a
  }
  return out
}
