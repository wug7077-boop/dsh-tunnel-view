import type * as THREE from 'three'
import type { FarCardView } from '../far-cards/types'

/**
 * 更远环树卡（canopy）资产契约（交接文档 §三.B / 实施方案 §6.1）。
 *
 * 与旧远卡（far-cards/types.ts）**完全隔离**：独立 descriptor 类型、独立缓存键前缀
 * `s3canopy`（旧卡为 `s3far`），不命中旧资产键，也不把 `standard/fine` 追加进旧
 * `FarCardQuality` 枚举。本模块只放类型与纯函数，不 import 运行时模块。
 */

/** 新层画质档（持久化 `trees.outerRing.quality`；与旧三档无交集） */
export type OuterRingCardQuality = 'standard' | 'fine'

/**
 * 烘焙描述符：全部字段参与缓存键（源 exemplar 键、管线版本、方向集版本、通道布局、
 * 分辨率、alpha/边缘/mip 策略、画质档）。任一变化 = 新资产，不得命中旧缓存。
 */
export interface OuterRingCardDescriptor {
  /** 源 exemplar 缓存键（与旧卡 sourceKey 同源字符串；canopy 前缀保证键隔离） */
  sourceKey: string
  pipelineVersion: string
  quality: OuterRingCardQuality
  /** 单方向捕获分辨率（正方形边长，texel）：standard 256 / fine 384 */
  captureResolution: number
  directionSetVersion: string
  alphaCutoff: number
  edgePolicyVersion: string
  mipPolicyVersion: string
  channelLayoutVersion: string
}

/** 共享不可变烘焙资产（纹理跨视口共享；材质必须每桶/每视口私有） */
export interface OuterRingCardAsset {
  key: string
  descriptor: OuterRingCardDescriptor
  textures: readonly THREE.Texture[]
  views: readonly FarCardView[]
  pivot: THREE.Vector3
  bounds: THREE.Box3
  estimatedGpuBytes: number
  estimatedCpuBytes: number
  /** 固定参考页管线：8 方位×3 仰角，单张朝相机卡；画幅和冠高完全沿用示例。 */
  reference?: { span: number; treeHeight: number; cols: 8; rows: 3 }
}

/**
 * 有效主光帧（每帧由 renderer 从场景解析、显式下发给外环材质）：
 * 方向 = 目标点 → 光源（单位向量）；颜色 = 材质线性值；强度非负。
 */
export interface CanopySunFrame {
  direction: [number, number, number]
  color: [number, number, number]
  intensity: number
}

/** 最远环外观参数（= `trees.outerRing.appearance`；范围见共享归一化） */
export interface OuterRingAppearance {
  /** 自然色差（0~0.6；与参考 HTML 同一幅度） */
  variation: number
  /** 树卡密度（0.1~1；稳定整树抽样，两张交叉卡保持一致） */
  density: number
  /** 树冠尺度（0.625~1.5；以树根为锚，调节无需重新烘焙） */
  crownScale: number
  /** 树下投影与树卡受影；光源仍由统一环境配置决定 */
  shadows: boolean
  /** 树冠体积感（0~1.5；体积法线贡献倍率，1 = 均衡档默认） */
  volume: number
  /** 冠内遮蔽强度（0~1；AO 只乘环境项） */
  occlusion: number
  /** 叶片背光透光（0~1；随有效主光实时变化，不烘焙） */
  transmission: number
}

/** descriptor 字段顺序 = 缓存键唯一权威；新增字段必须同时改这里 */
export const OUTER_RING_DESCRIPTOR_KEYS: readonly (keyof OuterRingCardDescriptor)[] = [
  'sourceKey',
  'pipelineVersion',
  'quality',
  'captureResolution',
  'directionSetVersion',
  'alphaCutoff',
  'edgePolicyVersion',
  'mipPolicyVersion',
  'channelLayoutVersion',
]

/**
 * 契约版本（唯一来源；改动 canopy 捕获/像素链路时 bump 对应字段）。
 * 与旧卡契约常量数值独立——同值也不影响键隔离（前缀不同），但语义变化时必须 bump。
 */
export const OUTER_RING_CONTRACT_VERSIONS = {
  /** canopy 首版像素链（复用均衡档验证过的扩色/mip/覆盖率保持，独立版本号） */
  pipeline: 's3canopy-reference-p2',
  /** standard = 4 方位 × 4 仰角（含 82.5° 高俯视层）；fine = 6 方位 × 4 仰角 */
  directionSetStandard: 'canopy-dir-4x4-1',
  directionSetFine: 'canopy-dir-6x4-1',
  edgePolicy: 'edge-p1',
  mipPolicy: 'mip-p1',
  channelLayout: 'atlas-alb-srgb+nao-linear-1',
} as const

/** 稳定缓存键：`s3canopy|<字段>=<值>|...`（与旧卡 `s3far|...` 前缀隔离，永不互撞） */
export function outerRingCardCacheKey(d: OuterRingCardDescriptor): string {
  return ['s3canopy', ...OUTER_RING_DESCRIPTOR_KEYS.map(k => `${k}=${String(d[k])}`)].join('|')
}

/** 构造 descriptor（未给字段回退契约版本常量；仅减少调用点重复，不含业务判断） */
export function makeOuterRingCardDescriptor(
  base: Pick<OuterRingCardDescriptor, 'sourceKey' | 'quality'> & Partial<OuterRingCardDescriptor>,
): OuterRingCardDescriptor {
  return {
    sourceKey: base.sourceKey,
    quality: base.quality,
    pipelineVersion: base.pipelineVersion ?? OUTER_RING_CONTRACT_VERSIONS.pipeline,
    captureResolution: base.captureResolution ?? (base.quality === 'fine' ? 384 : 256),
    directionSetVersion:
      base.directionSetVersion ??
      (base.sourceKey.startsWith('s3canopy-reference|')
        ? 'reference-dir-8x3-p1'
        : base.quality === 'fine'
          ? OUTER_RING_CONTRACT_VERSIONS.directionSetFine
          : OUTER_RING_CONTRACT_VERSIONS.directionSetStandard),
    alphaCutoff:
      base.alphaCutoff ?? (base.sourceKey.startsWith('s3canopy-reference|') ? 0.46 : 0.25),
    edgePolicyVersion:
      base.edgePolicyVersion ??
      (base.sourceKey.startsWith('s3canopy-reference|')
        ? 'reference-linear-inset-004-p1'
        : OUTER_RING_CONTRACT_VERSIONS.edgePolicy),
    mipPolicyVersion:
      base.mipPolicyVersion ??
      (base.sourceKey.startsWith('s3canopy-reference|')
        ? 'reference-no-mips-p1'
        : OUTER_RING_CONTRACT_VERSIONS.mipPolicy),
    channelLayoutVersion:
      base.channelLayoutVersion ??
      (base.sourceKey.startsWith('s3canopy-reference|')
        ? 'reference-linear-alb+nao-p1'
        : OUTER_RING_CONTRACT_VERSIONS.channelLayout),
  }
}
