import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'
import { lookupChainage, parseChainageExpression } from './chainage.js'
import { normalizeCalibration } from './mileage.js'
import { projectLinearSpans, type ProjectLinearSpanInput } from './linear-span.js'
export type { LineDirectoryEntry, TunnelLineSnapshots } from './line-snapshots-contract.js'

const queryPaths = {
  lines: '/twin/api/lines',
  spans: '/twin/api/linear-spans',
  chainage: '/twin/api/chainage',
  segment: '/twin/api/segment-detail',
  calibration: '/twin/api/mileage-calibration',
  reference: '/twin/api/reference-point',
  bendConfig: '/twin/api/linear-bend-config',
}

function reply(status: number, message: string, data: unknown = null): Response {
  return Response.json(
    { code: status === 200 ? 0 : status, data, message },
    { status, headers: { 'cache-control': 'no-store' } },
  )
}

/** 工程段名优先取布局域段名，其次取里程标定段名，缺省回退内部段编号。 */
function segmentName(snapshot: ProjectLinearSpanInput, tagId: number): string {
  const name = snapshot.segmentNames?.get(tagId) ?? snapshot.mileage?.names.get(tagId)
  return name?.trim() || `段 #${tagId}`
}

function integerParam(params: URLSearchParams, key: string): number | null {
  const values = params.getAll(key)
  const raw = values[0]?.trim() ?? ''
  const value = Number(raw)
  return values.length === 1 && /^-?\d+$/.test(raw) && Number.isSafeInteger(value) ? value : null
}

export function registerLinearSpanQuery(ctx: Context, kind: keyof typeof queryPaths): () => void {
  return registerProtectedResource(ctx, queryPaths[kind], async request => {
    if (kind === 'lines') {
      const source = ctx.get('tunnelLineSnapshots')
      if (!source?.list) return reply(503, '线路目录数据源尚未接入')
      return reply(200, 'ok', await source.list())
    }

    const params = new URL(request.url).searchParams
    const lineTagId = integerParam(params, 'lineTagId')
    if (lineTagId === null) return reply(400, '请提供一个整数线路 ID（lineTagId）')

    let tagId: number | null = null
    if (kind === 'segment' || kind === 'reference') {
      tagId = integerParam(params, 'tagId')
      if (tagId === null || tagId <= 0) return reply(400, '请提供一个正整数段 ID（tagId）')
    }

    let chainage: number | null = null
    if (kind === 'chainage') {
      const expressions = params.getAll('chainage')
      chainage = expressions.length === 1 ? parseChainageExpression(expressions[0]) : null
      if (chainage === null) return reply(400, '请提供一个有效桩号，例如 K6+690 或 6690')
    }

    const source = ctx.get('tunnelLineSnapshots')
    if (!source) return reply(503, '线路数据源尚未接入')
    const snapshot = await source.read(lineTagId)
    if (!snapshot) return reply(404, `未找到线路 #${lineTagId}`)

    if (kind === 'bendConfig') {
      const config = await source.readBendConfig?.(lineTagId)
      if (config === undefined) return reply(503, '线路的弯曲配置尚未采集')
      return reply(200, 'ok', { lineTagId, config })
    }

    if (kind === 'calibration') {
      return reply(200, 'ok', {
        lineTagId,
        calibration: normalizeCalibration(snapshot.mileage?.calibration),
        thresholds: snapshot.mileage?.thresholds ?? null,
      })
    }

    if (kind === 'reference' && tagId !== null) {
      if (!snapshot.knownSegmentIds.includes(tagId)) {
        return reply(404, `线路 #${lineTagId} 未找到段 #${tagId}`)
      }
      const positioning = snapshot.positioning.get(tagId)
      const referencePoint = await source.readReferencePoint?.(lineTagId, tagId)
      if (referencePoint === undefined || !positioning) {
        return reply(503, `段 #${tagId} 的参考点或定位数据尚未采集`)
      }
      return reply(200, 'ok', { referencePoint, positioning })
    }

    const line = projectLinearSpans(snapshot)
    if (!line.ok && (tagId !== null || chainage !== null)) {
      return reply(409, '线路布局存在冲突', { lineTagId, conflicts: line.conflicts })
    }
    if (tagId !== null) {
      const span = line.spans.find(entry => entry.tagId === tagId)
      if (!span) return reply(404, `线路 #${lineTagId} 未找到段 #${tagId}`)
      return reply(200, 'ok', {
        lineTagId,
        name: segmentName(snapshot, tagId),
        ...span,
        length: line.lengths[tagId] ?? null,
        revision: line.revision,
      })
    }
    if (chainage === null) {
      return reply(200, 'ok', { ...line, spans: line.spans.map(span => ({ ...span, name: segmentName(snapshot, span.tagId) })) })
    }

    const { ready, data } = lookupChainage(line, chainage)
    const hits = data.hits.map(hit => ({ ...hit, name: segmentName(snapshot, hit.tagId) }))
    if (!ready) return reply(422, '线路没有可用的段里程')
    if (hits.length === 0) return reply(404, '桩号未命中任何段', { ...data, hits })
    if (hits.length > 1) return reply(409, '桩号命中多个段', { ...data, hits })
    return reply(200, 'ok', { ...data, hits })
  })
}
