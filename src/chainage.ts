import type { LinearSpanPayloadDto } from './linear-span.js'

export function parseChainageExpression(text: string): number | null {
  const raw = text.trim()
  const plusDecimal = raw.match(/^(?:[ZzYy])?[Kk]?(\d+)\+(\d{3}\.\d+)$/)
  if (plusDecimal) {
    const meters = Number(plusDecimal[1]) * 1000 + Number(plusDecimal[2])
    return Number.isFinite(meters) && meters <= Number.MAX_SAFE_INTEGER ? Math.round(meters * 1000) / 1000 : null
  }
  const plus = raw.match(/^(?:[ZzYy])?[Kk]?(\d+)\+(\d{1,3})$/)
  const plainDecimal = raw.match(/^(?:[ZzYy])?[Kk]?(\d+\.\d+)$/)
  if (plainDecimal) {
    const meters = Number(plainDecimal[1])
    return Number.isFinite(meters) && meters <= Number.MAX_SAFE_INTEGER ? Math.round(meters * 1000) / 1000 : null
  }
  const plain = raw.match(/^(?:[ZzYy])?[Kk]?(\d+)$/)
  // 桩号米位按右侧补零，K6+69 表示 K6+690。
  const meters = plus
    ? Number(plus[1]) * 1000 + Number(plus[2].padEnd(3, '0'))
    : plain ? Number(plain[1]) : NaN
  return Number.isSafeInteger(meters) ? meters : null
}

export function hasUsableMileage(line: LinearSpanPayloadDto): boolean {
  return line.ok && line.spans.some(span => span.mileage !== null)
}

export function lookupChainage(line: LinearSpanPayloadDto, chainage: number) {
  const ready = hasUsableMileage(line)
  const hits = ready ? line.spans.filter(({ mileage }) =>
    mileage !== null && chainage >= mileage.start && chainage <= mileage.end,
  ) : []
  return {
    ready,
    data: { lineTagId: line.lineTagId, chainage, revision: line.revision, hits },
  }
}
