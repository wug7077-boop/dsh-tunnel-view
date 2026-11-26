/**
 * 风作用域桥（§4.1 风行；独立小模块——far-cards/canopy 烘焙链与 engine 共用，
 * 不引入 engine→baker 循环依赖）。
 *
 * 合同：`runWithSeedthreeWindScope(wind, run)` 在 **同步 render/烘焙** 前把本格风安装到
 * vendor 全局风 uniform，`run` 同步执行完毕后 try/finally 恢复前值（异常也恢复）。
 * **作用域内禁止 await**；离屏异步准备先完成，再进入同步绘制/烘焙。
 * 交错使用（A 风关 / B 风开）各自作用域内各是各的值。
 */
import { setWind as vendorSetWind } from '../../../../vendor/seedthree/src/api/seedthree.js'
import type { WebGLRenderer } from 'three'
import { getSceneEnvironment } from '../environment/registry'

/** 当前全局风值（经公开 setWind() 读取；无参调用 = 取值） */
export function getSeedthreeWind(): { strength: number; speed: number } {
  return vendorSetWind()
}

/** 直写全局风（仅本桥与过渡代码使用；新代码走 runWithSeedthreeWindScope） */
export function applySeedthreeWind(opts?: { strength?: number; speed?: number }): {
  strength: number
  speed: number
} {
  return vendorSetWind(opts)
}

/**
 * 风作用域桥（§4.1「在本格同步 render 与离屏 bake 前安装本格风，try/finally 恢复前值」）。
 * 作用域内禁止 await（异步准备先在作用域外完成，再进同步绘制/烘焙）。
 */
export function runWithSeedthreeWindScope(
  wind: { strength: number; speed: number },
  run: () => void,
): void {
  const prev = vendorSetWind()
  vendorSetWind({ strength: wind.strength, speed: wind.speed })
  try {
    run()
  } finally {
    vendorSetWind(prev)
  }
}

/** 零风（无本格结果/环境关/风关时的安装值） */
export const NEUTRAL_SEEDTHREE_WIND = { strength: 0, speed: 1 }

/**
 * 本格风（按 gl 键控注册面取本格解析结果的 `atmosphere.wind`）：
 * 环境总开关/氛围门/风开关任一关闭 ⇒ 零风；未登记 renderer ⇒ 零风（不回落他格）。
 */
export function seedthreeWindFor(renderer: WebGLRenderer | null | undefined): {
  strength: number
  speed: number
} {
  if (!renderer) return NEUTRAL_SEEDTHREE_WIND
  const config = getSceneEnvironment(renderer)?.resolved?.config ?? null
  const windOn =
    config?.enabled === true &&
    config.atmosphere.enabled === true &&
    config.atmosphere.wind.enabled === true
  return windOn
    ? { strength: config.atmosphere.wind.strength, speed: config.atmosphere.wind.speed }
    : NEUTRAL_SEEDTHREE_WIND
}
