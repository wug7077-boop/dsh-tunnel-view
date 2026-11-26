/**
 * 地质地表着色器预设配置（GroundTerrainConfig，存 ShaderPreset.config，type='ground'）。
 *
 * 定位：SeedThree 地表材质（纹理数组 splat + SPOM 视差 + 世界坐标 UV）以「着色器预设」
 * 形态接入材质库（P10 2026-08-2x，用户指示「把这些地质材质做成着色器预设里面的一种」）：
 * - 绑定链路 = 标准 MeshMaterialBinding（材质库/Mesh 管理），绑定即替换 mesh 表面材质
 *   （不再做 LOD1/LOD2 距离切换——该语义已按用户拍板删除；无 seedthree 域/表依赖）；
 * - 贴图组映射为本实现定义（非上游词表键）：biome 'temperate' → grass/rock2/3/4、
 *   'desert' → desert_ground/desert_rock2/3/4（词表权威说明：biome 语义沿用 SeedThree
 *   BIOMES 词汇，但本预设为孪生台自建，独立于 seedthree 物种词表）；
 * - 全部响应场景雾（fog: false——B 反馈「远处白色=雾化」修复保留：地表优先展示纹理）。
 *
 * 纯 JSON 类型：零 three/react/UI 依赖（C-019）。
 */
export interface GroundTerrainConfig {
  /** biome：温带（草地+花岗岩碎石）｜荒漠（沙地+砂岩碎岩） */
  biome: 'temperate' | 'desert'
  /** 主贴图平铺边长（m/UV 周期；细节层 = /3，噪声斑块 ≈ 2.5×tile） */
  tileSize: number
  /** 碎石/细节层混合强度（0..1） */
  detailAmount: number
  /** SPOM 视差遮蔽开关（岩石区浮雕；关闭降低 GPU 开销） */
  spom: boolean
}

export const DEFAULT_GROUND_TERRAIN_CONFIG: GroundTerrainConfig = {
  biome: 'temperate',
  tileSize: 12,
  detailAmount: 0.55,
  spom: true,
}

function numOr(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

/** 把任意 JSON（DB 读出/工具入参）归一化为合法 GroundTerrainConfig */
export function normalizeGroundTerrainConfig(raw: unknown): GroundTerrainConfig {
  const r = (raw ?? {}) as Partial<GroundTerrainConfig>
  const d = DEFAULT_GROUND_TERRAIN_CONFIG
  const biome = r.biome === 'desert' ? 'desert' : 'temperate'
  return {
    biome,
    tileSize: Math.max(1, numOr(r.tileSize, d.tileSize)),
    detailAmount: Math.min(1, Math.max(0, numOr(r.detailAmount, d.detailAmount))),
    spom: boolOr(r.spom, d.spom),
  }
}
