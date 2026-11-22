/**
 * admin 白瓷主题桥（C-057）：antd ConfigProvider token ← css-style-kit 原子 token。
 *
 * 值的唯一来源是 `vendor/porcelain/tokens.json`（kit dist 的机器可读导出）——kit 演进后
 * 走显式同步（见 vendor/porcelain/README.md），本文件不手写色值；语义映射关系（如
 * primary = 珊瑚橙文字档）是 kit 三层层叠（tokens → theme → reference-theme，v0.4 默认）
 * 的人工转录，逐条注明依据。tokens.json 只含 Tier 1 原子层，语义层的 `--color-*`
 * 最终值因此以「原子名 + 层叠出处」形式表达。
 */
import tokensJson from '../../../../web/vendor/porcelain/tokens.json'

type TokenEntry = { name: string; value: string; resolved: string }

// 快照结构校验：变形时报友好错误（广义 fail-fast 不变，仅报错质量）
const rawEntries = tokensJson.tokens
if (!Array.isArray(rawEntries)) {
  throw new Error(
    '白瓷快照结构异常：tokens.json 的 tokens 不是数组（vendor 快照与 kit 源不同步？）',
  )
}

const resolvedByName = new Map<string, string>(
  (rawEntries as TokenEntry[]).map(entry => [entry.name, entry.resolved]),
)

/** 取原子 token 的 resolved 值（字符串原样，色值/字体栈等）；缺失即启动期失败（fail-fast 优于静默错色，快照由 §4b 哈希对账钉住） */
function v(name: string): string {
  const resolved = resolvedByName.get(name)
  if (resolved === undefined)
    throw new Error(`白瓷 token 缺失：${name}（vendor 快照与 kit 源不同步？）`)
  return resolved
}

/** 取原子 token 并解析为像素数；量纲异常即启动期失败（kit 改用非 px 表达时防静默错值） */
function px(name: string): number {
  const resolved = v(name)
  const value = Number.parseFloat(resolved)
  if (!Number.isFinite(value) || value < 1 || value > 100)
    throw new Error(
      `白瓷 token 量纲异常：${name} = ${resolved}（kit 改用非 px 表达？须复核桥映射）`,
    )
  return value
}

export const porcelainAntdToken = {
  // 品牌主色：--color-primary → reference-theme 层 var(--ref-coral-text)（v0.4 参考图品牌橙）
  colorPrimary: v('--ref-coral-text'),
  colorInfo: v('--ref-blue-text'), // --color-info → var(--ref-blue-text)
  colorSuccess: v('--ref-green-text'), // --color-success → var(--ref-green-text)
  colorWarning: v('--ref-amber-text'), // --color-warning → var(--ref-amber-text)
  colorError: v('--ref-danger-text'), // --color-danger → var(--ref-danger-text)
  // 文字：--color-text → var(--ink)；次级取 --color-text-muted 同族的 muted/faint 档
  colorText: v('--ink'),
  colorTextSecondary: v('--muted'),
  colorTextTertiary: v('--faint'),
  // 背景：--color-bg → var(--page)（冰白页面底）；容器/浮层取白瓷白
  colorBgLayout: v('--page'),
  colorBgContainer: v('--white'),
  colorBgElevated: v('--white'),
  // 线：kit --color-border → var(--line)；antd 两档边框就近取 line-strong（实边框）/ line（浅档）。
  // 2026-10-05 桥适配：kit 演进（animation 批同步的 vendor 快照）把 `--line-2` 更名为
  // `--line-strong`（外部 kit 源 dist/tokens.json 同名同值），旧名缺失曾致 admin 启动期 fail-fast 白屏。
  colorBorder: v('--line-strong'),
  colorBorderSecondary: v('--line'),
  borderRadius: px('--radius-md'), // 9px，design-guide 按钮/输入档
  fontFamily: v('--font-sans'),
  fontSize: 14, // = --font-size-sm（0.875rem），antd 基准档
} as const
