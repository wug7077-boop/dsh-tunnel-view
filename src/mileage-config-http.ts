import type { Context } from '@deepseek-ai/cordis'
import { HttpDomainError } from './domain-error.js'
import { applyMileageOverride, type LineBaseline } from './line-snapshot.js'
import { projectLinearSpans, type LinearSpanPayloadDto, type ProjectLinearSpanInput } from './linear-span.js'
import {
  buildMileageDiagnostics, MileageValidationError, normalizeCalibration, parseMileageExpectRevision,
  validateMileageConfigDraft, validateMileageConfigWrite, type MileageConfigDraft,
} from './mileage.js'
import { MileageRevisionConflict, type MileageConfigRow, type MileageConfigStore } from './mileage-config-store.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'

const path = '/twin/api/mileage-config'

function configOf(input: ProjectLinearSpanInput) {
  return {
    calibration: normalizeCalibration(input.mileage?.calibration),
    thresholds: input.mileage?.thresholds ?? null,
  }
}

function projectMileage(input: ProjectLinearSpanInput) {
  const line = projectLinearSpans({ ...input, mileage: input.mileage ?? null })
  // 布局冲突会让段投影提前返回；标定页仍须报告与段序无关的线路级缺源诊断。
  if (!line.ok && !normalizeCalibration(input.mileage?.calibration)) {
    line.diagnostics.push(...buildMileageDiagnostics({
      lineTagId: input.lineTagId, calibration: null,
      thresholds: input.mileage?.thresholds ?? { mismatchMeters: 0 }, segments: [],
    }).diagnostics)
  }
  return line
}

function view(base: LineBaseline, row: MileageConfigRow | null, editable: boolean) {
  const input = applyMileageOverride(base.projectionInput, row)
  const config = configOf(input)
  const line = projectMileage(input)
  return {
    lineTagId: input.lineTagId, lineName: base.name,
    editable, source: row ? 'store' : 'snapshot', revision: row?.revision ?? 0, updatedAt: row?.updatedAt ?? null,
    ...config, available: config.calibration !== null, snapshotBaseline: configOf(base.projectionInput),
    diagnostics: line.diagnostics.filter(item => item.code.startsWith('mileage-')),
  }
}

function summary(line: LinearSpanPayloadDto) {
  const validSpanCount = line.spans.filter(span => span.mileage !== null).length
  const count = (code: string) => line.diagnostics.filter(item => item.code === code).length
  return {
    status: !line.ok ? 'layout-conflict' : validSpanCount ? 'ready' : 'mileage-unavailable',
    validSpanCount, totalSpanCount: line.spans.length,
    mismatchCount: count('mileage-mismatch'), gapCount: count('mileage-gap'),
    unparsedCount: count('mileage-name-unparsed'), absentCount: count('mileage-source-absent'),
    diagnostics: line.diagnostics.filter(item => item.code.startsWith('mileage-')).slice(0, 10),
  }
}

function mismatches(line: LinearSpanPayloadDto) {
  return new Map(line.diagnostics.filter(item => item.code === 'mileage-mismatch').map(item => [item.tagId, item.actual]))
}

function preview(input: ProjectLinearSpanInput, draft: MileageConfigDraft) {
  const names = input.segmentNames ?? input.mileage?.names ?? new Map<number, string>()
  const current = projectMileage(input)
  const proposed = projectMileage({ ...input, mileage: { ...draft, names } })
  const before = mismatches(current)
  const after = mismatches(proposed)
  const middle = Math.floor(current.spans.length / 2)
  let changed = 0
  const sampleSpans = current.spans.flatMap((span, i) => {
    const tagId = span.tagId
    const changedMismatch = before.get(tagId) !== after.get(tagId)
    const sampleChange = changedMismatch && changed++ < 10
    if (i !== 0 && i !== middle && i !== current.spans.length - 1 && !sampleChange) return []
    const currentRange = span.mileage
    const draftRange = proposed.spans[i].mileage
    return [{
      tagId, name: names.get(tagId) ?? `段 #${tagId}`, currentRange, draftRange,
      deltaMidMeters: currentRange && draftRange ? draftRange.mid - currentRange.mid : null,
    }]
  })
  const currentIssues = current.diagnostics.filter(item => item.code.startsWith('mileage-'))
  const draftIssues = proposed.diagnostics.filter(item => item.code.startsWith('mileage-'))
  const currentSet = new Set(currentIssues.map(item => JSON.stringify(item)))
  const draftSet = new Set(draftIssues.map(item => JSON.stringify(item)))
  const allAdded = draftIssues.filter(item => !currentSet.has(JSON.stringify(item)))
  const allRemoved = currentIssues.filter(item => !draftSet.has(JSON.stringify(item)))
  return {
    currentSummary: summary(current),
    draftSummary: summary(proposed),
    sampleSpans,
    diagnosticChanges: {
      added: allAdded.slice(0, 20),
      removed: allRemoved.slice(0, 20),
      addedTotal: allAdded.length,
      removedTotal: allRemoved.length,
    },
  }
}

async function externalBaseline(ctx: Context, id: number): Promise<LineBaseline | null> {
  const source = ctx.get('tunnelLineSnapshots')
  if (!source) throw new HttpDomainError(503, '线路数据源尚未接入。')
  const projectionInput = await source.read(id)
  if (!projectionInput) return null
  const name = (await source.list?.())?.find(line => line.lineTagId === id)?.name ?? `线路 #${id}`
  return { name, projectionInput }
}

export function registerMileageConfig(ctx: Context, store?: MileageConfigStore, readBaseline?: (id: number) => LineBaseline | null) {
  return registerProtectedHandler(ctx, path, async (req, res) => {
    const json = (status: number, message: string, data: unknown = null) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: status === 200 ? 0 : status, data, message }))
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const isPreview = url.pathname === path + '/preview'
      if (!isPreview && url.pathname !== path) return json(404, '里程标定接口不存在。')
      const method = req.method ?? 'GET'
      if (!(isPreview ? method === 'POST' : ['GET', 'PUT', 'DELETE'].includes(method))) {
        return json(405, '里程标定接口不支持该操作。')
      }
      if (method === 'GET') allowOrigin(req)
      const body = method === 'GET' ? {} : await readInput(req)
      const ids = url.searchParams.getAll('lineTagId')
      const id = Number(ids[0])
      if (ids.length !== 1 || !/^-?\d+$/.test(ids[0]) || !Number.isSafeInteger(id)) return json(400, '请提供一个整数线路 ID。')
      const base = readBaseline ? readBaseline(id) : await externalBaseline(ctx, id)
      if (!base) return json(404, `未找到线路 #${id}。`)
      if (isPreview || method === 'GET') {
        const row = await store?.get(id) ?? null
        return json(200, 'ok', isPreview
          ? preview(applyMileageOverride(base.projectionInput, row), validateMileageConfigDraft(body))
          : view(base, row, Boolean(store)))
      }
      if (!store) return json(503, '里程标定可写仓储未启用。')
      if (method === 'PUT') {
        const row = await store.put(id, validateMileageConfigWrite(body))
        return json(200, 'ok', view(base, row, true))
      }
      if (Object.keys(body).length !== 1) return json(400, '恢复默认仅接受 expectRevision。')
      await store.delete(id, parseMileageExpectRevision(body.expectRevision))
      json(200, 'ok', view(base, null, true))
    } catch (error) {
      if (error instanceof MileageRevisionConflict) return json(409, error.message, { currentRevision: error.currentRevision })
      if (error instanceof MileageValidationError) return json(400, error.message)
      if (error instanceof HttpDomainError) return json(error.status, error.message)
      json(500, '里程标定操作失败，请检查存储连接。')
    }
  }, 'prefix')
}
