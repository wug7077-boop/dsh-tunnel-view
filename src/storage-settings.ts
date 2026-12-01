import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { asRecord, HttpDomainError } from './domain-error.js'

export interface StorageSettings {
  databaseUrl: string
  objectStore: { endPoint: string; port: number; useSSL: boolean; accessKey: string; secretKey: string; bucket: string }
}

export async function readStorageSettings(file: string): Promise<StorageSettings> {
  if (!isAbsolute(file)) throw new HttpDomainError(503, '存储配置须使用绝对路径。')
  const value = asRecord(JSON.parse(await readFile(file, 'utf8')))
  const objects = asRecord(value.objectStore)
  const { databaseUrl } = value
  const { endPoint, port, useSSL, accessKey, secretKey, bucket } = objects
  if (typeof databaseUrl !== 'string' || !/^postgres(?:ql)?:\/\//.test(databaseUrl) ||
      typeof endPoint !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof useSSL !== 'boolean' || typeof accessKey !== 'string' || typeof secretKey !== 'string' ||
      typeof bucket !== 'string' || !bucket.trim()) throw new HttpDomainError(503, '数据库或对象库配置不完整。')
  return { databaseUrl, objectStore: { endPoint, port, useSSL, accessKey, secretKey, bucket } }
}
