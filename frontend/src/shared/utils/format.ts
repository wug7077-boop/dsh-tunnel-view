import { formatChainage } from './chainage'

/** 格式化文件大小为人类可读 */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`
}

/** 格式化日期 */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

/** 格式化桩号范围 */
export function formatChainageRange(start: number, end: number): string {
  return `${formatChainage(start)} ~ ${formatChainage(end)}`
}
