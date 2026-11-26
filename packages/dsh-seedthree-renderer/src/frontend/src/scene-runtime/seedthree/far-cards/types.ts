import type * as THREE from 'three'

/**
 * 远卡资产契约。本模块**只放类型与纯函数**（缓存键 / 描述符构造），
 * 不 import 任何运行时模块；THREE 仅以 `import type` 引入。
 */

/** 远卡画质档（方案 §7.1 持久化配置取值；legacy = 现有含光贴图三交叉卡） */
export type FarCardQuality = 'legacy' | 'low' | 'balanced'

/**
 * 烘焙描述符：**全部字段**参与缓存键——不同画质、裁剪阈值、通道或
 * 像素算法版本不得命中同一旧缓存。
 */
export interface FarCardBakeDescriptor {
  /** 源 exemplar 缓存键（同源不同画质仍需区分，故必须与画质等字段一起参与键） */
  sourceKey: string
  /** 烘焙管线版本（几何/像素链路变化时 bump） */
  pipelineVersion: string
  quality: FarCardQuality
  /** 单方向捕获分辨率（正方形边长，texel） */
  captureResolution: number
  /** 方向集版本（捕获方向数量与排布） */
  directionSetVersion: string
  /** cutout 裁剪阈值（0..1） */
  alphaCutoff: number
  /** 边缘策略版本（RGB 扩张 / 预乘纠正） */
  edgePolicyVersion: string
  /** mip 策略版本（Alpha 加权过滤 / 覆盖率保持） */
  mipPolicyVersion: string
  /** 通道布局版本（底色/法线/AO 的排布与色彩空间） */
  channelLayoutVersion: string
}

/** 单视角元数据：方向基与图集 UV 矩形 */
export interface FarCardView {
  direction: [number, number, number]
  right: [number, number, number]
  up: [number, number, number]
  origin: [number, number, number]
  extent: [number, number]
  uvRect: [number, number, number, number]
}

/** 共享不可变烘焙资产（纹理可跨视口共享；材质必须视口私有，见 §7.3） */
export interface FarCardAsset {
  key: string
  descriptor: FarCardBakeDescriptor
  textures: readonly THREE.Texture[]
  views: readonly FarCardView[]
  pivot: THREE.Vector3
  bounds: THREE.Box3
  estimatedGpuBytes: number
  estimatedCpuBytes: number
  /** 近环源的线性透光色；像素权重来自数据图 A，树皮为零。 */
  leafTransmissionColor?: readonly [number, number, number]
}

/** 烘焙请求（取消语义见 §7.4：每次捕获/像素批次检查 signal） */
export interface FarCardBakeRequest {
  source: THREE.Object3D
  descriptor: FarCardBakeDescriptor
  signal: AbortSignal
}

/** descriptor 字段顺序 = 缓存键唯一权威；新增字段必须同时改这里（否则键不完整） */
export const FAR_CARD_DESCRIPTOR_KEYS: readonly (keyof FarCardBakeDescriptor)[] = [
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

/** 契约版本常量（§10「像素/画质版本契约」唯一来源；改动像素链路时 bump 对应字段） */
export const FAR_CARD_CONTRACT_VERSIONS = {
  pipeline: 's3far-p1',
  directionSet: 'dir-1',
  edgePolicy: 'edge-p1',
  mipPolicy: 'mip-p1',
  channelLayout: 'rgba-straight-linear-alpha',
} as const

/** 稳定缓存键：`s3far|<字段>=<值>|...`（descriptor 全字段；顺序固定 = 同值必同键） */
export function farCardCacheKey(d: FarCardBakeDescriptor): string {
  return ['s3far', ...FAR_CARD_DESCRIPTOR_KEYS.map(k => `${k}=${String(d[k])}`)].join('|')
}

/** 构造 descriptor（未给字段回退契约版本常量；仅用于减少调用点重复，不含业务判断） */
export function makeFarCardDescriptor(
  base: Pick<FarCardBakeDescriptor, 'sourceKey' | 'quality'> & Partial<FarCardBakeDescriptor>,
): FarCardBakeDescriptor {
  return {
    sourceKey: base.sourceKey,
    quality: base.quality,
    pipelineVersion: base.pipelineVersion ?? FAR_CARD_CONTRACT_VERSIONS.pipeline,
    captureResolution: base.captureResolution ?? 512,
    directionSetVersion: base.directionSetVersion ?? FAR_CARD_CONTRACT_VERSIONS.directionSet,
    alphaCutoff: base.alphaCutoff ?? 0.25,
    edgePolicyVersion: base.edgePolicyVersion ?? FAR_CARD_CONTRACT_VERSIONS.edgePolicy,
    mipPolicyVersion: base.mipPolicyVersion ?? FAR_CARD_CONTRACT_VERSIONS.mipPolicy,
    channelLayoutVersion: base.channelLayoutVersion ?? FAR_CARD_CONTRACT_VERSIONS.channelLayout,
  }
}
