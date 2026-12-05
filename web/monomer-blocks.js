// 纯领域分组与编码工具（可独立在单测中运行）+ 同源大屏实时聚焦桥接。

export function formatStation(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '暂无桩号'
  const normalized = Math.round(value * 1000) / 1000
  const sign = normalized < 0 ? '-' : ''
  const abs = Math.abs(normalized)
  const km = Math.floor(abs / 1000)
  const [meters, fraction] = (abs - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `${sign}K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

export function formatIntervalCompact(start, end) {
  if (start === null || start === undefined || end === null || end === undefined) return '待标定'
  return `${formatStation(start)}–${formatStation(end)}`
}

export function parseChainageText(raw) {
  const cleaned = String(raw ?? '').trim()
  if (!cleaned) return null
  const plusDecimal = cleaned.match(/^(?:[A-Za-z]{1,2})?[Kk]?(\d+)\+(\d{3}\.\d+)$/)
  if (plusDecimal) {
    const meters = Number(plusDecimal[1]) * 1000 + Number(plusDecimal[2])
    return Number.isFinite(meters) && meters <= Number.MAX_SAFE_INTEGER ? Math.round(meters * 1000) / 1000 : null
  }
  const plus = cleaned.match(/^(?:[A-Za-z]{1,2})?[Kk]?(\d+)\+(\d{1,3})$/)
  if (plus) {
    const meters = Number(plus[1]) * 1000 + Number(plus[2].padEnd(3, '0'))
    return Number.isSafeInteger(meters) ? meters : null
  }
  const plainDecimal = cleaned.match(/^(?:[A-Za-z]{1,2})?[Kk]?(\d+\.\d+)$/)
  if (plainDecimal) {
    const meters = Number(plainDecimal[1])
    return Number.isFinite(meters) && meters <= Number.MAX_SAFE_INTEGER ? Math.round(meters * 1000) / 1000 : null
  }
  const plain = cleaned.match(/^(?:[A-Za-z]{1,2})?[Kk]?(\d+)$/)
  if (plain) {
    const meters = Number(plain[1])
    return Number.isSafeInteger(meters) ? meters : null
  }
  return null
}

export function detectLinePrefix(lineName = '', spans = []) {
  for (const span of spans) {
    const match = String(span?.name ?? '').toUpperCase().match(/\b([A-Z]{1,2}K)\d/)
    if (match) return match[1]
  }
  const text = String(lineName ?? '')
  if (text.includes('左')) return 'ZK'
  if (text.includes('右')) return 'YK'
  if (text.includes('东')) return 'EK'
  if (text.includes('西')) return 'WK'
  return 'K'
}

export function formatRangeCode(prefix, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return ''
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const km1 = Math.floor(lo / 1000)
  const m1 = String(Math.round(lo - km1 * 1000)).padStart(3, '0')
  const km2 = Math.floor(hi / 1000)
  const m2 = String(Math.round(hi - km2 * 1000)).padStart(3, '0')
  if (km1 === km2) return `${prefix}${km1}_${m1}-${m2}`
  return `${prefix}${km1}_${m1}-${km2}_${m2}`
}

/** 表格工程段名称去中文，仅保留纯工程编码（如 YK8_010-020 / ZK6_690-700）。 */
export function extractSegmentCode(rawName, span, prefix = 'K') {
  const raw = String(rawName ?? '').trim()
  const codeMatch = raw.match(/[A-Za-z]{0,2}[Kk]\d+[+_]\d+(?:[-~_][A-Za-z0-9_+.]+)?/)
  if (codeMatch) return codeMatch[0].toUpperCase()
  const asciiOnly = raw.replace(/[\u4e00-\u9fff（）()【】《》，。、；：！？\s]+/g, '').trim()
  if (asciiOnly && /[A-Za-z0-9]/.test(asciiOnly) && !/^#?\d+$/.test(asciiOnly)) return asciiOnly
  if (span?.mileage && Number.isFinite(span.mileage.start) && Number.isFinite(span.mileage.end)) {
    return formatRangeCode(prefix, span.mileage.start, span.mileage.end)
  }
  return `SEG_${span?.tagId ?? '0'}`
}

function spanLengthMeters(span, lengths) {
  const info = lengths?.[span.tagId]
  if (info && Number.isFinite(info.length) && info.length > 0) return info.length
  if (span.mileage && Number.isFinite(span.mileage.start) && Number.isFinite(span.mileage.end)) {
    const diff = Math.abs(span.mileage.end - span.mileage.start)
    if (diff > 0) return diff
  }
  if (Number.isFinite(span.linearStart) && Number.isFinite(span.linearEnd)) {
    const diff = Math.abs(span.linearEnd - span.linearStart)
    if (diff > 0) return diff
  }
  return 10
}

/**
 * 将生效段序按固定 100 m 切分为百米大段（末节不足 100 m 按实际剩余长度），
 * 每大段内保留原始最小颗粒段（如 10 m 段），所有段名均转为纯工程编码。
 */
export function groupSegmentsIntoBlocks(spans, {
  blockMeters = 100,
  lineTagId = 0,
  lineName = '',
  lengths = {},
  diagnostics = [],
} = {}) {
  const prefix = detectLinePrefix(lineName, spans)
  const issuesByTag = new Map()
  for (const issue of diagnostics) {
    if (issue?.tagId == null) continue
    const list = issuesByTag.get(issue.tagId) ?? []
    list.push(issue)
    issuesByTag.set(issue.tagId, list)
  }

  const blocks = []
  let bucket = []
  let bucketLen = 0
  const epsilon = 0.001

  const flush = () => {
    if (!bucket.length) return
    const seq = blocks.length + 1
    const withMileage = bucket.filter(item => item.mileage)
    const start = withMileage.length ? Math.min(...withMileage.map(item => item.mileage.start)) : null
    const end = withMileage.length ? Math.max(...withMileage.map(item => item.mileage.end)) : null
    const length = Number(bucketLen.toFixed(3))
    const warningCount = bucket.filter(item => item.status === 'warning').length
    const missingCount = bucket.filter(item => item.status === 'missing-mileage').length
    let name
    if (start !== null && end !== null) {
      name = formatRangeCode(prefix, start, end)
    } else if (bucket.length === 1) {
      name = bucket[0].codeName
    } else {
      name = `${prefix}_${Math.round(bucket[0].linearStart ?? 0)}-${Math.round(bucket.at(-1).linearEnd ?? length)}`
    }
    blocks.push({
      seq,
      id: `block-${lineTagId}-${seq}`,
      ref: start !== null && end !== null ? `range:${lineTagId}:${Math.round(start)}-${Math.round(end)}` : `range:${lineTagId}:#${seq}`,
      name,
      start,
      end,
      length,
      subCount: bucket.length,
      warningCount,
      status: warningCount > 0 ? 'warning' : missingCount === bucket.length ? 'missing-mileage' : 'ok',
      segments: bucket.map((item, idx) => ({ ...item, seq: `${seq}.${idx + 1}` })),
    })
    bucket = []
    bucketLen = 0
  }

  for (const span of spans) {
    const segLen = spanLengthMeters(span, lengths)
    const issues = issuesByTag.get(span.tagId) ?? []
    const status = issues.length > 0 ? 'warning' : span.mileage ? 'ok' : 'missing-mileage'
    const item = {
      tagId: span.tagId,
      ref: `segment:${span.tagId}`,
      rawName: span.name ?? '',
      codeName: extractSegmentCode(span.name, span, prefix),
      mileage: span.mileage ?? null,
      start: span.mileage?.start ?? null,
      end: span.mileage?.end ?? null,
      mid: span.mileage?.mid ?? null,
      length: Number(segLen.toFixed(3)),
      lengthSource: lengths?.[span.tagId]?.source ?? null,
      linearStart: span.linearStart ?? null,
      linearEnd: span.linearEnd ?? null,
      positioning: span.positioning ?? null,
      issues,
      status,
    }
    if (bucket.length > 0 && bucketLen + segLen > blockMeters + epsilon) {
      flush()
    }
    bucket.push(item)
    bucketLen += segLen
    if (bucketLen >= blockMeters - epsilon) {
      flush()
    }
  }
  flush()
  return blocks
}

/**
 * 关联工程单体（tunnel）与已加载线路快照（lines）：
 * - 仅展示已配置下属线路/通道的单体（尚未配置线路的单体如恩上大桥自动忽略）；
 * - 资产插件离线或存在未挂单体的独立快照线路时，归入兜底分组确保离线可用。
 */
export function buildMonomerCatalog({ lines = [], roots = null, membersByRoot = new Map() } = {}) {
  const lineMap = new Map(lines.map(line => [Number(line.lineTagId), line]))
  const lineOrder = new Map(lines.map((line, index) => [Number(line.lineTagId), index]))
  const assignedLineIds = new Set()
  const monomers = []

  if (Array.isArray(roots) && roots.length > 0) {
    for (const root of roots) {
      if (root?.ref?.kind !== 'tunnel') continue
      const children = membersByRoot.get(root.ref.id) ?? []
      const configuredLines = []
      for (const child of children) {
        if (child?.ref?.kind !== 'line') continue
        const matched = lineMap.get(Number(child.ref.id))
        if (!matched) continue
        assignedLineIds.add(Number(matched.lineTagId))
        configuredLines.push({
          ...matched,
          name: child.name || matched.name,
          hasEngineeringObject: true,
        })
      }
      // 未配置线路/通道的单体忽略显示，待补齐线路后自动加载
      if (configuredLines.length === 0) continue
      configuredLines.sort((a, b) => (lineOrder.get(Number(a.lineTagId)) ?? 0) - (lineOrder.get(Number(b.lineTagId)) ?? 0))
      monomers.push({
        id: root.ref.id,
        ref: `tunnel:${root.ref.id}`,
        name: root.name,
        hasEngineeringObject: true,
        lines: configuredLines,
      })
    }
  }

  const remaining = lines
    .filter(line => !assignedLineIds.has(Number(line.lineTagId)))
    .map(line => ({ ...line, hasEngineeringObject: false }))
  if (remaining.length > 0) {
    monomers.push({
      id: 0,
      ref: null,
      name: monomers.length > 0 ? '未归属单体线路' : '已接入线路',
      hasEngineeringObject: false,
      lines: remaining,
    })
  }
  return monomers
}

export function buildDeepLinkUrl(boardPath, { object, segmentIds }) {
  const origin = typeof location === 'object' && location?.origin ? location.origin : 'http://localhost'
  const url = new URL(boardPath, origin)
  if (Array.isArray(segmentIds) && segmentIds.length > 0) {
    url.searchParams.set('focusSegments', segmentIds.join(','))
  } else if (object?.kind && object?.id) {
    url.searchParams.set('focusObject', `${object.kind}:${object.id}`)
  }
  return `${url.pathname}${url.search}`
}

/** 后台大屏实时聚焦通道：广播聚焦指令、收集在场大屏回执，并在无已打开大屏时提供一键打开深链。 */
export function createStageFocusBridge({
  channelName,
  targetSelect,
  syncPill,
  feedbackBar,
  feedbackText,
  feedbackRef,
  openBoardLink,
  dismissBtn,
}) {
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName) : null
  const pending = new Map()
  const onlineBoards = new Map()
  let counter = 0

  function updateSyncPill() {
    if (!syncPill) return
    const names = [...onlineBoards.values()]
    const textEl = syncPill.querySelector('[data-sync-label]')
    if (names.length > 0) {
      syncPill.dataset.online = 'true'
      if (textEl) textEl.textContent = `大屏在线：${names.join(' / ')}`
    } else {
      syncPill.dataset.online = 'false'
      if (textEl) textEl.textContent = '大屏联动就绪（未检测到已打开大屏）'
    }
  }

  function pingBoards() {
    if (!channel) return
    onlineBoards.clear()
    const requestId = `ping-${Date.now()}-${++counter}`
    channel.postMessage({ type: 'ping', requestId })
    setTimeout(updateSyncPill, 300)
  }

  channel?.addEventListener('message', ({ data }) => {
    if (!data || typeof data !== 'object') return
    if (data.type === 'pong' && data.layoutId) {
      onlineBoards.set(data.layoutId, data.boardName || data.layoutId)
      updateSyncPill()
      return
    }
    if (data.type === 'focus-receipt' && data.requestId && pending.has(data.requestId)) {
      const entry = pending.get(data.requestId)
      entry.receipts.push(data)
      if (data.layoutId) {
        onlineBoards.set(data.layoutId, data.boardName || data.layoutId)
        updateSyncPill()
      }
      entry.render()
    }
  })

  dismissBtn?.addEventListener('click', () => {
    if (feedbackBar) feedbackBar.hidden = true
  })

  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', event => {
      if (!event.persisted) channel?.close()
    }, { once: true })
  }

  pingBoards()

  return {
    ping: pingBoards,
    focus({ object = null, segmentIds = null, refText, label, level }) {
      const targetBoard = targetSelect?.value || 'all'
      const fallbackBoardPath = targetBoard === 'layout-work' ? '/twin/scene-triple' : '/twin/scene-overview'
      const deepLink = buildDeepLinkUrl(fallbackBoardPath, { object, segmentIds })

      if (feedbackBar) {
        feedbackBar.hidden = false
        feedbackBar.dataset.tone = ''
      }
      if (feedbackRef) feedbackRef.textContent = refText
      if (openBoardLink) {
        openBoardLink.href = deepLink
        openBoardLink.hidden = false
      }

      if (!channel) {
        if (feedbackText) feedbackText.textContent = `当前浏览器不支持跨标签页广播，请点击右侧打开大屏聚焦 ${label}。`
        return
      }

      const requestId = `focus-${Date.now()}-${++counter}`
      const entry = {
        receipts: [],
        render() {
          const applied = this.receipts.filter(r => r.status === 'applied')
          if (applied.length > 0) {
            if (feedbackBar) feedbackBar.dataset.tone = ''
            const summary = applied.map(r => `${r.boardName}${r.slotName && r.layoutId === 'layout-work' ? `（${r.slotName}）` : ''} ${r.elapsedMs}ms`).join('、')
            if (feedbackText) feedbackText.textContent = `大屏已响应${level}聚焦 → ${label}（${summary}）`
            return
          }
          const latest = this.receipts.at(-1)
          if (latest) {
            if (feedbackBar) feedbackBar.dataset.tone = 'warning'
            if (feedbackText) feedbackText.textContent = `${latest.boardName}：${latest.message || '当前大屏不含该对象模型。'}`
          }
        },
      }
      pending.set(requestId, entry)
      if (feedbackText) feedbackText.textContent = `正在向大屏发送${level}聚焦指令 → ${label}…`
      channel.postMessage({ type: 'focus-request', requestId, targetBoard, object, segmentIds, label })

      setTimeout(() => {
        const state = pending.get(requestId)
        if (!state) return
        if (state.receipts.length === 0) {
          if (feedbackBar) feedbackBar.dataset.tone = 'warning'
          if (feedbackText) feedbackText.textContent = `未检测到已打开的目标大屏，可点击右侧「打开大屏并聚焦」定位 ${label}。`
        }
        setTimeout(() => pending.delete(requestId), 5000)
      }, 900)
    },
  }
}
