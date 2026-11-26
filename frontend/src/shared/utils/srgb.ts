/**
 * sRGB hex → 线性工作空间（纯函数，零依赖）。
 *
 * 为什么不用 three 的 THREE.Color（2026-09-30 复审 P2 处置）：admin 管理端此前
 * 零 three 引用（当前产物指纹核证无 three 代码）；若 admin 侧任何代码消费本函数的
 * three 实现，会把整个 three 拖进 dist-dsh 包。抽成纯模块后运行时（surface-leaf-color）
 * 与 admin 面板共用，双向隔离。
 *
 * 转换式与 three r0.184 `ColorManagement.SRGBToLinear`（node_modules three/src/
 * math/ColorManagement.js:205-207）**逐常量一致**（IEC 61966-2-1 传递函数），等价性由
 * surface-leaf-color.test.ts 对 `new THREE.Color(hex)` 的逐位断言钉死：
 *   c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4)
 *
 * ⚠️ 语义登记（勿删）：这是**单次规范线性化**。vendor 叶卡基线 leaf-cards.js:140 的
 * `new Color(tint).convertSRGBToLinear()` 在 ColorManagement 生效下属**二次转换**
 * （偏暗历史行为），与本函数不同链、数值不等——树地色差留视觉验收裁决。
 */

/** 单通道 sRGB → 线性（与 three ColorManagement 同式同常量）。 */
function channelSrgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4)
}

/**
 * sRGB hex（#rgb/#rrggbb）→ 线性空间 [r,g,b]（0..1）。
 * #rgb 三位按 three setStyle 同规则展开（每字符重复一次，如 #f0a → #ff00aa）。
 * 非法 hex 抛 TypeError（编程契约错误应尽早暴露；vendor tint 由接线方校验后才传入）。
 */
export function srgbHexToLinear(hex: string): [number, number, number] {
  if (typeof hex !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex.trim())) {
    throw new TypeError(`srgbHexToLinear: 非法 hex 颜色 "${String(hex)}"`)
  }
  const h = hex.trim().slice(1)
  // 6 位每通道 2 字符；3 位每通道 1 字符按 three setStyle 同规则重复展开
  const ch = (i: number) => {
    const raw = h.length === 3 ? h.slice(i, i + 1) + h.slice(i, i + 1) : h.slice(i * 2, i * 2 + 2)
    return channelSrgbToLinear(parseInt(raw, 16) / 255)
  }
  return [ch(0), ch(1), ch(2)]
}
