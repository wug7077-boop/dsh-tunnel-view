/**
 * 运维配置类型（独立数据域，2026-08-24）。
 * 服务端权威：dsh-plugin/src/features/ops-config（条目表：group/key/type/value…
 * REST GET/PUT/DELETE /twin/api/ops-config + POST /ops-config/rollback）。
 * 前端权威：本文件（admin 运维配置页）。
 * 预置项 isBuiltin=true 禁止删除（防误删）；type=enum 时 enumOptions 为选项列表。
 */

/** 配置项类型（与服务端 OpsConfigItemType 一致） */
export type OpsConfigItemType = 'string' | 'number' | 'boolean' | 'enum' | 'json'

/** 运维配置项记录（REST 返回形态） */
export interface OpsConfigItem {
  id: number
  group: string
  key: string
  type: OpsConfigItemType
  value: unknown
  description: string
  enumOptions: unknown
  sortOrder: number
  isBuiltin: boolean
  createdAt: string
  updatedAt: string
}

/** 常用分组（新建设置项可选项；net 组 2026-08-25 主机与网络） */
export const OPS_CONFIG_GROUPS = ['docker', 'ports', 'general', 'net', 'custom'] as const

/** docker 组容器配置结构（每条 docker 配置项 = 一个外接容器；服务端 defaults.ts 同源契约） */
export interface DockerContainerConfig {
  /** 连接地址（内网 IP/主机名；缺省或 localhost/127.0.0.1 = 本机容器） */
  host?: string
  /** 镜像地址（如 postgres:16-alpine / minio/minio:latest） */
  image: string
  /** 启动命令（shell 形如 `server /data --console-address :9001`；缺省用镜像默认 Cmd——
   *  新版 minio/minio:latest 默认命令不含 server /data，部署必配，否则打印 USAGE 后退出重启循环） */
  command?: string
  /** 端口映射：外端口 → 容器内端口 */
  portMapping: Record<string, string | number>
  /** 环境变量 */
  env: Record<string, string>
  /** 卷挂载列表（宿主机:容器路径） */
  volumes: string[]
  /** 健康检查命令 */
  healthcheck: string
  /** 重启策略 */
  restartPolicy: string
  /** 启用开关（缺省 true；停用 = 自动停止该容器运行，同镜像条目互斥只能启用一个） */
  enabled?: boolean
}

export const RESTART_POLICY_OPTIONS = ['no', 'on-failure', 'unless-stopped', 'always']

/** 判别 docker 容器配置结构（docker 组 json 项的 value 应为该形态；host 可选） */
export function isDockerContainerConfig(v: unknown): v is DockerContainerConfig {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Record<string, unknown>
  return (
    (c.host === undefined || typeof c.host === 'string') &&
    typeof c.image === 'string' &&
    typeof c.portMapping === 'object' &&
    c.portMapping !== null &&
    typeof c.env === 'object' &&
    c.env !== null &&
    Array.isArray(c.volumes) &&
    typeof c.healthcheck === 'string' &&
    typeof c.restartPolicy === 'string'
  )
}

/** 是否本机容器（host 缺省/localhost/127.0.0.1；导出 compose 仅含本机容器） */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return true
  const h = host.trim().toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

/** 镜像短名（作容器默认名）：postgres:16-alpine → postgres；minio/minio:latest → minio */
export function imageShortName(image: string): string {
  const last = image.split('/').pop() ?? image
  return last.split(':')[0] || 'container'
}
