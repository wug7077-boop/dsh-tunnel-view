/**
 * `ai-hub-diagnostics` · **写前文本脱敏**（设计 `2026-10-02-unified-diagnostics-and-logging-design.md` §7.3：
 * 「入盘前必须去除令牌、Authorization、Cookie、签名 URL 参数、数据库口令和敏感正文」）。
 *
 * ## 为什么不直接复用 `shared/write-redaction.ts` 的 `redactForStorage`（依据）
 * - `redactForStorage` 是**值级**脱敏：字符串只要**命中秘密形态**就**整体替换**为 `MASK`
 *   （`write-redaction.ts:88-97`）。对**结构化属性**（`attributes`）这正是想要的 ⇒ 本域复用它；
 * - 但对**自由文本**（`message`/`stack`/`cause`/`componentStack`），一条「请求失败：token=abc123secret」
 *   的消息会**整条**变成 `***REDACTED***`，诊断正文被一并抹掉 ⇒ 违背诊断事件「脱敏后仍可下钻」的用途
 *   （设计 §7.1：选中问题后要能看到「错误摘要、堆栈/组件栈」）。
 * - 故按切片规格授权：**自由文本走共享 `redactText`（只摘除命中片段，保留其余正文）**，
 *   **结构化属性复用 `redactForStorage`**（两分支都在 `index.ts` 的 ingest 里组装）。
 *
 * ## 规则集依据（不新造第二套秘密形态）
 * 片段模式与 `shared/output-disclosure.ts` 的 `SECRET_SHAPES`（`output-disclosure.ts:236-243`）**同族对齐**：
 * token 系键值 / `Bearer` 凭据 / 密码系键值 / DSN `user:pass@host` / JWT 形态，另按设计 §7.3 增列
 * `Cookie` 键值。遮罩替换文本**复用同一常量** `MASK`（`output-disclosure.ts:31`），不另立标记。
 * 与 SECRET_SHAPES 的差异共两处，均有明确依据：
 * ① **方向性收窄**：`SECRET_SHAPES` 的「长 base64 形态」不纳入片段摘除——堆栈里的哈希/编码
 *    片段误报率过高，宁可交由值级分支（`attributes`）兜底，也不在正文里大面积误遮；
 * ② **方向性放宽**：键名与分隔符之间放行引号——`SECRET_SHAPES` 的 `s?\s*[=:]\s*\S+` 只做
 *    **布尔检测**（引号导致失配也不影响它别的用途），而替换语义必须真匹配 `"password":"x"`
 *    这类嵌入 JSON 键值（独立复审 medium 实证缺口），否则原样落盘违背设计 §7.3。
 */

/** 遮罩文本与旧仓库 `dsh-plugin/src/shared/output-disclosure.ts` 的 `MASK` 同值；该模块未随迁移带入，故在此就地声明。 */
const MASK = '***REDACTED***'

/**
 * 秘密值的**终止符集**：空白或常见分隔标点（含中文标点）。
 * ⚠️ 这是对 `SECRET_SHAPES` 判据的一处**必要方向性差异**：`SECRET_SHAPES` 用 `\S+` 做
 * **布尔检测**（吃多吃少不影响判定），而本函数拿同一模式做**替换**——`\S+` 会把
 * `token=abc，请重试` 里无空格的后续正文一并吞掉（实测缺陷），故值片段在分隔标点处即止。
 */
const VALUE_STOP = '[^\\s，。；、）)】」"\'&|;]+'
// 引号内的空格和转义字符都属于同一值；未闭合时遮到行尾，禁止只遮首词。
const QUOTED_VALUE = String.raw`(?:"(?:\\.|[^"\\\r\n])*(?:"|(?=\r?$))|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r?$))|\x60(?:\\.|[^\x60\\\r\n])*(?:\x60|(?=\r?$)))`
// 无法确认闭合边界时整段失败关闭，避免多行秘密的尾部落盘。
const UNTERMINATED_SECRET =
  /(?:\b|_)(?:token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|passwd|pwd|credential|auth|cookie|set[-_]?cookie)s?['"]?\s*[=:]\s*(?:"(?:\\[^\r\n]|\\(?=\r?$)|[^"\\\r\n])*(?=\r?$)|'(?:\\[^\r\n]|\\(?=\r?$)|[^'\\\r\n])*(?=\r?$)|\x60(?:\\[^\r\n]|\\(?=\r?$)|[^\x60\\\r\n])*(?=\r?$))/im
// 文本形式的敏感复合值无法安全识别其跨行范围，整条事件失败关闭。
const COMPOUND_SECRET =
  /(?:\b|_)(?:token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|passwd|pwd|credential|authorization|cookie|set[-_]?cookie)s?['"]?\s*[=:]\s*[[{]/i
const YAML_SECRET_BLOCK =
  /(?:\b|_)(?:token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|passwd|pwd|credential|authorization|cookie|set[-_]?cookie)s?['"]?[ \t]*:[ \t]*(?:(?:&\S+|!\S+)[ \t]+)*[|>]/i

/**
 * 秘密**片段**模式（命中即把命中片段替换为 `MASK`，保留其余正文）。
 * 顺序即执行顺序；全部 `g` 标记（同一文本可能含多处秘密，须全部摘除）。
 *
 * ⓘ 键名与分隔符之间放行引号（`['"]?`）：`"password":"x"` 这类**嵌入自由文本的 JSON 键值**
 *   键名后是引号不是分隔符，不放行则完全失配、原样落盘（独立复审 medium 实证缺口）。
 */
const SECRET_FRAGMENTS: readonly RegExp[] = [
  // HTTP 头可能用缩进行折叠；首行及全部连续续行均不能作为普通文本写出。
  /\b(?:http[-_])?(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie)['"]?[ \t]*[=:][ \t]*[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi,
  // token 系 / 密码系键值对（`token=abc`、`"password":"x"`、`'api_key':'x'`、`api_key: x`）
  new RegExp(
    `(?:\\b|_)(?:token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|passwd|pwd|credential|auth)s?['"]?\\s*[=:]\\s*(?:${QUOTED_VALUE}|${VALUE_STOP})`,
    'gim',
  ),
  // `Authorization: Bearer xxx` / 裸 `Bearer xxx`
  new RegExp(`\\bBearer\\s+${VALUE_STOP}`, 'gi'),
  // Cookie 键值对（设计 §7.3 点名；引号放行同上）
  new RegExp(
    `\\b(?:set[-_]?cookie|cookie)s?['"]?\\s*[=:]\\s*(?:${QUOTED_VALUE}|[^\\r\\n]*)`,
    'gim',
  ),
  // DSN 形态 `scheme://user:pass@host`（只摘到 `@`，保留主机便于定位环境）
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s:/@]+@/gi,
  // JWT 形态（保守：`eyJ` 头 + 两段起即摘；与 SECRET_SHAPES 同判据）
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g,
]

/**
 * 自由文本写前脱敏：把文本中命中的秘密**片段**替换为 `MASK`，其余正文原样保留。
 *
 * - **绝不抛**（写路径不得因脱敏而失败；对齐 `write-redaction.ts` 的「绝不抛」纪律）；
 * - 幂等：对已脱敏文本再跑一遍，`MASK` 自身不会被再次改写；
 * - 返回值与入参比较即可判定「是否发生过改写」（调用方据此登记 `redactedFields`）。
 */
export function redactText(text: string): string {
  let out = text
  try {
    if (UNTERMINATED_SECRET.test(out) || COMPOUND_SECRET.test(out) || YAML_SECRET_BLOCK.test(out))
      return MASK
    out = out.replace(/\bhttps?:\/\/[^\s"'`<>]+/gi, raw => {
      try {
        const url = new URL(raw)
        if (!url.username && !url.password && !url.search && !url.hash) return raw
        url.username = ''
        url.password = ''
        url.search = ''
        url.hash = ''
        return url.toString()
      } catch {
        return MASK
      }
    })
    out = out.replace(/(?<![\w:/])\/\/[^\s"'`<>]+/g, raw => {
      try {
        const url = new URL(`http:${raw}`)
        return `//${url.host}${url.pathname}`
      } catch {
        return MASK
      }
    })
    out = out.replace(/(?<![\w:/])(?:\/(?!\/)|[A-Za-z0-9._~-])[^\s"'`<>]*\?[^\s"'`<>]*/g, raw => {
      try {
        const url = new URL(raw, 'http://relative.invalid')
        return [...url.searchParams.keys()].some(key =>
          /^(?:x-amz-signature|signature|sig)$/i.test(key),
        )
          ? raw.slice(0, raw.indexOf('?'))
          : raw
      } catch {
        return MASK
      }
    })
    for (const pattern of SECRET_FRAGMENTS) {
      out = out.replace(pattern, MASK)
    }
  } catch {
    // 脱敏失败 ⇒ 固定安全摘要，不回退保存原文（设计 §7.3）
    return MASK
  }
  return out
}
