/**
 * 数据库工具域类型（前端权威：@shared/types/db-tools.ts）。
 * 服务端权威：dsh-plugin/src/features/db-tools（REST /twin/api/db-tools/*）。
 * 目标 = 多地址数据库（pg 必填 + minio 可选）；备份集 = PG dump/sql + MinIO 对象镜像 + meta。
 */

/** 目标库（列表脱敏：不含 password/secretKey） */
export interface DbToolsTarget {
  id: string
  name: string
  default: boolean
  pg: {
    host: string
    port: number
    database: string
    user: string
    schema: string
  } | null
  minio: {
    endPoint: string
    port: number
    bucket: string
  } | null
  autoBackup?: { enabled: boolean } | null
}

/** 连通测试结果 */
export interface DbToolsTestResult {
  target: string
  pg: { ok: boolean; version?: string; tableCount?: number; error?: string }
  minio: { ok: boolean; objectCount?: number; error?: string } | null
}

/** 备份集记录（列表形态） */
export interface DbToolsBackupSet {
  name: string
  targetId: string
  source: 'manual' | 'auto'
  mtime: string
  hasDump: boolean
  hasSql: boolean
  objectCount: number
  totalBytes: number
  note: string
}

/** 校验结果（reachable=false = 目标库不可达：missing 必为空，绝不把「连不上」报成「表缺失」） */
export interface DbToolsVerifyResult {
  target: string
  reachable: boolean
  /** 不可达原因（docker 不可用 / 连接失败等；reachable=true 时无此字段） */
  error?: string
  expected: number
  /** 清单活跃表中实际不存在的（真缺失） */
  missing: string[]
  /** 清单中已退役、按保留策略仍在库里的表（不算多余） */
  retainedTables: string[]
  /** 未登记遗留表（null = 未能检测，通常伴随 reachable=false） */
  unexpectedTables: string[] | null
  keyRows: Array<{ table: string; rows: number }>
}

/** 初始化结果（ok = prisma db push 执行成功；reachable = 建表后的表清单核对是否可达） */
export interface DbToolsInitResult {
  ok: boolean
  reachable: boolean
  expected: number
  error?: string
  /** 实际在库的活跃表数（不可达时为 null，不再谎报清单表数） */
  tableCount: number | null
  missing: string[]
  msg: string
}

/** 自动备份状态 */
export interface DbToolsAutoBackupStatus {
  enabled: boolean
  cron: string
  withObjects: boolean
  onlyDefaultTarget: boolean
  formats: string[]
}

/** 备份结果 */
export interface DbToolsBackupResult {
  backupSet: string
  dir: string
  targetId: string
  formats: string[]
  withObjects: boolean
  objectCount: number
  totalBytes: number
  deleted?: string[]
}

/** 恢复结果 */
export interface DbToolsRestoreResult {
  ok: boolean
  preRestore: string
  objectsRestored: number
  counts: Array<{ table: string; rows: number }>
}
