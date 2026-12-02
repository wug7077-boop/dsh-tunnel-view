import { HttpDomainError } from './domain-error.js'
import {
  parseMileageExpectRevision, validateMileageConfigWrite,
  type MileageCalibration, type MileageConfigWrite,
} from './mileage.js'
import { connectPluginStorage, type PluginStorageConfig, type Query, type Row } from './plugin-storage.js'

export interface MileageConfigRow {
  lineTagId: number
  calibration: MileageCalibration | null
  mismatchMeters: number
  revision: number
  updatedAt: string
}

export class MileageRevisionConflict extends HttpDomainError {
  constructor(readonly currentRevision: number) {
    super(409, currentRevision === 0 ? '当前已使用只读快照基线。' : '标定已变更，请核对最新修订后再提交。')
  }
}

function fromRow(row: Row): MileageConfigRow {
  return {
    lineTagId: Number(row.line_tag_id),
    calibration: typeof row.calibration === 'string' ? JSON.parse(row.calibration) : row.calibration as MileageCalibration | null,
    mismatchMeters: Number(row.mismatch_meters),
    revision: Number(row.revision),
    updatedAt: String(row.updated_at),
  }
}

export type MileageConfigStore = Awaited<ReturnType<typeof openMileageConfigStore>>

export async function openMileageConfigStore(config: PluginStorageConfig) {
  const storage = await connectPluginStorage(config)
  const table = storage.remote ? 'tunnel_view.mileage_calibrations' : 'mileage_calibrations'
  async function createTable() {
    await storage.transaction(async q => {
      if (storage.remote) {
        const [state] = await q("SELECT to_regnamespace('tunnel_view') IS NOT NULL AS existing_schema, to_regclass(?) IS NOT NULL AS ready", [table])
        if (state.ready) return
        if (!state.existing_schema) await q('CREATE SCHEMA IF NOT EXISTS tunnel_view')
      }
      await q(`CREATE TABLE IF NOT EXISTS ${table} (
        line_tag_id BIGINT PRIMARY KEY NOT NULL, calibration ${storage.remote ? 'JSONB' : 'TEXT'},
        mismatch_meters DOUBLE PRECISION NOT NULL CHECK (mismatch_meters >= 0),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0), updated_at TEXT NOT NULL
      )`)
    })
  }
  try {
    try {
      await createTable()
    } catch (error) {
      // 并行首次启动可能在 PostgreSQL 的模式、类型或关系唯一索引上冲突，在新事务中确认表已就绪。
      if (!storage.remote || !['23505', '42P06', '42P07', '42710'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await createTable()
    }
  } catch (error) {
    await storage.close()
    throw error
  }

  async function conflict(q: Query, lineTagId: number): Promise<never> {
    const [current] = await q(`SELECT revision FROM ${table} WHERE line_tag_id = ?`, [lineTagId])
    throw new MileageRevisionConflict(current ? Number(current.revision) : 0)
  }

  return {
    get(lineTagId: number) {
      return storage.transaction(async q => {
        const [row] = await q(`SELECT * FROM ${table} WHERE line_tag_id = ?`, [lineTagId])
        return row ? fromRow(row) : null
      }, true)
    },
    async put(lineTagId: number, input: MileageConfigWrite) {
      const { calibration, thresholds, expectRevision } = validateMileageConfigWrite(input)
      const values = [calibration === null ? null : JSON.stringify(calibration), thresholds.mismatchMeters, new Date().toISOString()]
      return storage.transaction(async q => {
        const [row] = expectRevision === 0
          ? await q(`INSERT INTO ${table} (calibration, mismatch_meters, updated_at, line_tag_id) VALUES (?, ?, ?, ?)
            ON CONFLICT (line_tag_id) DO NOTHING RETURNING *`, [...values, lineTagId])
          : await q(`UPDATE ${table} SET calibration = ?, mismatch_meters = ?, updated_at = ?, revision = revision + 1
            WHERE line_tag_id = ? AND revision = ? RETURNING *`, [...values, lineTagId, expectRevision])
        return row ? fromRow(row) : conflict(q, lineTagId)
      })
    },
    async delete(lineTagId: number, rawRevision: number) {
      const expectRevision = parseMileageExpectRevision(rawRevision)
      await storage.transaction(async q => {
        const rows = await q(`DELETE FROM ${table} WHERE line_tag_id = ? AND revision = ? RETURNING revision`, [lineTagId, expectRevision])
        if (!rows.length) await conflict(q, lineTagId)
      })
    },
    close: () => storage.close(),
  }
}
