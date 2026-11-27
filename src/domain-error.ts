/**
 * 带 HTTP 状态码的领域错误：插件用它说明可以直接展示给用户的原因，接口层据此回传状态码。
 */
export class HttpDomainError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
  }
}

/** 把未知值收窄为普通对象；null、数组和其余非对象值一律得到空对象。 */
export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}
