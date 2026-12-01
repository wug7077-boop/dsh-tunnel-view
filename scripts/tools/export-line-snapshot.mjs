import { link, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { loadLineSnapshots } from '../../dist/line-snapshot.js'

function positiveId(text) {
  const id = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`无效的标签 ID ${text}`)
  }
  return id
}

function legacyReader(baseUrl) {
  const base = new URL('/twin/api/', baseUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('旧实例地址须为无内嵌凭据的 HTTP 或 HTTPS 地址')
  }
  return async (path, body) => {
    const response = await fetch(new URL(path, base), {
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    if (!response.ok) throw new Error(`读取 ${path} 失败，HTTP ${response.status}`)
    const result = await response.json()
    if (result.code !== 0 || result.data == null) throw new Error(`读取 ${path} 未返回有效结果`)
    return result.data
  }
}

function confirmedGroups(preview, excluded, layout, tags) {
  const missing = new Set(preview.conflicts.map(conflict => conflict.tagId))
  return excluded.size > 0 &&
    preview.conflicts.length === missing.size &&
    missing.size === excluded.size &&
    preview.conflicts.every(conflict => {
      const tag = tags.get(conflict.tagId)
      return conflict.code === 'segment-missing' && conflict.lineTagId === layout.lineTagId &&
        excluded.has(conflict.tagId) && !layout.segmentIds.includes(conflict.tagId) &&
        tag?.parentId === layout.lineTagId && tag.nodeKind === 'group' &&
        tag.tagClass === 'group' && tag.spaceRole === null && tag.modelCount === 0
    })
}

async function captureLine(read, lineTagId, excluded, referenceIds) {
  const layoutPath = `segment-layout/get/${lineTagId}`
  const [layout, configs, calibration, tags] = await Promise.all([
    read(layoutPath), read('linear-bend/configs'), read('mileage-config'), read('tags'),
  ])
  const config = configs.find(item => item.lineTagId === lineTagId)
  if (layout.lineTagId !== lineTagId || layout.layout !== 'active' || layout.segmentIds.length === 0) {
    throw new Error('线路须有启用的显式段序')
  }

  const lookupTag = new Map(tags.map(tag => [tag.id, tag]))
  const name = lookupTag.get(lineTagId)?.name?.trim()
  if (!name) throw new Error(`线路 #${lineTagId} 缺少有效名称`)
  const [preview, batch] = await Promise.all([
    read('linear-bend/preview', { lineTagId, mode: config?.mode ?? 'bend', params: config?.params ?? {} }),
    read('reference-points/positioning/batch', { tagIds: layout.segmentIds }),
  ])
  if (preview.lineTagId !== lineTagId) throw new Error('线段预览返回了其他线路')
  if (preview.ok) {
    if (excluded.size || preview.source !== 'explicit' ||
        !isDeepStrictEqual(preview.order.map(entry => entry.id), layout.segmentIds)) {
      throw new Error('预览段序或分组排除参数与显式布局不一致')
    }
  } else if (!confirmedGroups(preview, excluded, layout, lookupTag)) {
    const conflicts = preview.conflicts.map(item => `${item.code} #${item.tagId}`).join('、')
    throw new Error(`布局冲突尚未确认，${conflicts || '请核对旧实例的线段预览'}`)
  }

  const positions = new Map(batch.results.map(position => [position.tagId, position]))
  if (positions.size !== layout.segmentIds.length || batch.results.length !== positions.size) {
    throw new Error('批量定位结果与段成员不一致')
  }
  const lengths = new Map(preview.segments.map(item => [item.id, item]))
  const segments = layout.segmentIds.map(tagId => {
    const tag = lookupTag.get(tagId)
    const positioning = positions.get(tagId)
    if (tag?.nodeKind !== 'space' || !positioning?.ok) {
      throw new Error(`段 #${tagId} 的标签身份或定位无效`)
    }
    const row = lengths.get(tagId)
    const length = preview.ok ? row?.length : layout.lengthOverrides[tagId]
    if (!Number.isFinite(length) || length <= 0) {
      throw new Error(`段 #${tagId} 缺少可用段长，请核对显式布局和预览`)
    }
    return { tagId, name: tag.name, length, lengthSource: preview.ok ? row.lengthSource : 'override', positioning }
  })

  for (const tagId of referenceIds) {
    const segment = segments.find(entry => entry.tagId === tagId)
    if (!segment) throw new Error(`线路 #${lineTagId} 未找到段 #${tagId}`)
    const detail = await read(`reference-points/${tagId}`)
    if (!Object.hasOwn(detail, 'referencePoint') || !isDeepStrictEqual(detail.positioning, segment.positioning)) {
      throw new Error(`段 #${tagId} 的参考点查询与批量定位结果不一致，请重试`)
    }
    segment.referencePoint = detail.referencePoint
  }

  const bend = {
    config: config ? { mode: config.mode, params: config.params, enabled: config.enabled } : null,
    centerline: null,
    diagnostics: [],
  }
  if (config?.enabled) {
    const face = await read(`linear-spans?lineTagId=${lineTagId}`)
    if (!face.ok || face.lineTagId !== lineTagId || !isDeepStrictEqual(face.order, layout.segmentIds) ||
        face.spans.length !== segments.length || segments.some((segment, index) => {
          const span = face.spans[index]
          const length = face.lengths[segment.tagId]
          return span.tagId !== segment.tagId || length?.length !== segment.length ||
            length?.source !== segment.lengthSource || !isDeepStrictEqual(span.positioning, segment.positioning)
        })) {
      throw new Error('生效中心线与采集的段序、段长或定位不一致，请核对旧实例')
    }
    bend.centerline = face.centerline
    bend.diagnostics = face.diagnostics.filter(item => item.code.startsWith('bend-'))
  }

  const [lastLayout, lastConfigs, lastCalibration] = await Promise.all([
    read(layoutPath), read('linear-bend/configs'), read('mileage-config'),
  ])
  if (!isDeepStrictEqual(layout, lastLayout) ||
      !isDeepStrictEqual(config, lastConfigs.find(item => item.lineTagId === lineTagId)) ||
      !isDeepStrictEqual(calibration, lastCalibration)) {
    throw new Error('采集期间布局、弯曲配置或里程标定发生变化，请重试')
  }
  return {
    schemaVersion: 1, lineTagId, name, segments, bend,
    mileage: { calibration: calibration.calibration, thresholds: calibration.thresholds },
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'exclude-group': { type: 'string', multiple: true },
      'reference-point': { type: 'string', multiple: true },
    },
  })
  if (positionals.length !== 3) {
    throw new Error('用法 npm run snapshot:export -- <旧实例地址> <线路ID> <输出JSON> [--exclude-group <分组ID>] [--reference-point <段ID>]')
  }
  const [baseUrl, line, output] = positionals
  const lineTagId = positiveId(line)
  const excluded = new Set((values['exclude-group'] ?? []).map(positiveId))
  const referenceIds = new Set((values['reference-point'] ?? []).map(positiveId))
  const file = resolve(output)
  const snapshot = await captureLine(legacyReader(baseUrl), lineTagId, excluded, referenceIds)
  const temp = await mkdtemp(join(dirname(file), '.line-export-'))
  try {
    const staged = join(temp, 'snapshot.json')
    await writeFile(staged, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
    await loadLineSnapshots([staged])
    await link(staged, file)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  console.log(`已导出线路 #${lineTagId} 的 ${snapshot.segments.length} 个段到 ${file}`)
}

main().catch(error => {
  console.error(error.code === 'EEXIST' ? '输出文件已存在，请选用新路径' : error.message)
  process.exitCode = 1
})
