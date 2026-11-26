/**
 * biome 环境色调单点（灯光收敛批 L1 下沉）：
 * 权威 = 上游环境模块 BIOMES 常量表（vendor VERSION 锁定 + sync 守护）；
 * 本文件是无引擎依赖的单一来源，`engine.ts` 与新环境光照解析
 * （`environment-light-frame.ts`）共用，避免「解析器 → engine」循环依赖。
 * 修正口径保留：上游 BIOMES 未导出（module-private），此处镜像。
 */
export const SEEDTHREE_BIOME_COLORS: Record<
  string,
  { zenith: number; horizon: number; fog: number; sun: number }
> = {
  temperate: { zenith: 0x3f6ea8, horizon: 0xc6dcec, fog: 0xc6dcec, sun: 0xfff4d6 },
  desert: { zenith: 0x7a9cc4, horizon: 0xdcc6a0, fog: 0xd8be95, sun: 0xffeec2 },
}

export const SEEDTHREE_BIOME_COLOR_KEYS = Object.keys(SEEDTHREE_BIOME_COLORS)
