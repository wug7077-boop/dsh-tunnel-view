import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { inspectGlbStream } from '../glb-inspect.js'
import type { GlbDeliveryManager, GlbRequestedVariant } from '../glb-delivery.js'
import { allowOrigin, sendPrivateFile } from '../web-resource.js'
import { failure, label, newId, now, type Catalog, type Model, type Resource, type State } from './store.js'

const assetUrl = '/twin/api/model-versions/assets/'
const maxSize = 512 * 1024 * 1024
const defaultTransform = { upAxis: 'y', forwardAxis: 'z', scale: 1, offset: [0, 0, 0] as [number, number, number] }

export function reserve(state: State, model: Model, input: Record<string, unknown>) {
  const fileName = label(input.fileName, '文件名')
  if (!/\.glb$/i.test(fileName)) failure(400, '请选择 GLB 模型。')
  const size = Number(input.fileSize)
  if (!Number.isSafeInteger(size) || size < 20 || size > maxSize) failure(400, '模型文件大小无效，单文件上限为 512 MB。')
  const existing = state.resources.filter(row => row.modelId === model.id)
  let sequence = existing.length + 1
  while (existing.some(row => row.version === 'v' + sequence)) sequence++
  const version = input.version ? label(input.version, '版本') : 'v' + sequence
  if (existing.some(row => row.version === version)) failure(409, '该模型已有同名版本。')
  const resource: Resource = { id: newId(state), modelId: model.id, version, notes: typeof input.notes === 'string' ? input.notes : null,
    fileSize: size, fileToken: randomUUID(), uploadToken: randomUUID(), createdAt: now(), transform: { ...defaultTransform } }
  state.resources.push(resource)
  return { id: resource.id, version, modelId: model.id, versionId: resource.id,
    uploadUrl: assetUrl + resource.id + '?upload=' + resource.uploadToken, objectKey: 'glb/' + resource.id, expiresIn: 0 }
}

export const downloadUrl = (id: number) => assetUrl + id

export function versionWire(resource: Resource, model: Model) {
  return { id: resource.id, modelId: model.id, modelVersionId: resource.id, version: resource.version,
    isCurrent: model.currentVersionId === resource.id, filePath: resource.objectKey ?? 'glb/' + resource.id, fileSize: resource.fileSize,
    available: Boolean(resource.sha256 && !resource.uploadToken), notes: resource.notes, createdAt: resource.createdAt, modelTransform: resource.transform,
    lodLevel: 0, chainageStart: null, chainageEnd: null, sha256: resource.sha256 ?? null }
}

export async function acceptAsset(catalog: Catalog, id: number, token: string | null, req: IncomingMessage) {
  allowOrigin(req)
  const state = await catalog.read()
  const resource = state.resources.find(row => row.id === id)
  if (!resource?.uploadToken || resource.uploadToken !== token) return failure(404, '上传地址已失效。')
  const exact = resource.fileSize
  const destination = catalog.asset(resource.fileToken)
  const temporary = destination + '.' + randomUUID()
  const hash = createHash('sha256')
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      size += chunk.length
      if (size > exact) return next(new Error('文件大小超出声明值。'))
      hash.update(chunk)
      next(null, chunk)
    },
  })
  try {
    await mkdir(dirname(destination), { recursive: true })
    try {
      await pipeline(req, counter, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    } catch (error) {
      if (size > exact) return failure(413, '文件大小超出声明值。')
      throw error
    }
    if (size !== exact) return failure(400, '文件大小与声明值不一致，请重新上传。')
    const geometry = await inspectGlb(temporary, size)
    const digest = hash.digest('hex')
    await catalog.write(draft => {
      const row = draft.resources.find(item => item.id === id)
      if (!row || row.uploadToken !== token || row.sha256) return failure(409, '该版本已上传或已失效。')
      geometry.meshes.forEach(mesh => { mesh.id = newId(draft) })
      Object.assign(row, geometry, { sha256: digest })
      return catalog.publishAsset(row, temporary)
    })
    return { sha256: digest, fileSize: exact }
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function inspectGlb(file: string, size: number) {
  return inspectGlbStream(createReadStream(file), size)
}

export { inspectGlbStream } from '../glb-inspect.js'

export async function sendAsset(
  catalog: Catalog,
  resource: Resource,
  req: IncomingMessage,
  res: ServerResponse,
  options: { delivery?: GlbDeliveryManager; wantOptimized?: boolean; requestedVariant?: GlbRequestedVariant } = {},
) {
  if (!resource.sha256 || resource.uploadToken) return failure(404, resource.objectKey ? '旧对象库缺少该资源文件。' : '该版本尚未确认上传。')
  const openOriginal = () => catalog.openAsset(resource).catch(error => {
    if (['ENOENT', 'NoSuchKey', 'NotFound'].includes((error as NodeJS.ErrnoException).code ?? '')) return failure(404, '模型文件缺失。')
    throw error
  })
  const requestedVariant: GlbRequestedVariant = options.requestedVariant ?? (options.wantOptimized ? 'optimized' : 'original')
  const metadataOnly = req.method === 'HEAD'
  if (options.delivery && requestedVariant !== 'original') {
    const resolved = await options.delivery.resolveForDelivery({
      sha256: resource.sha256,
      size: resource.fileSize,
      openOriginal,
      requestedVariant,
      metadataOnly,
    })
    await sendPrivateFile(req, res, resolved.stream, {
      type: 'model/gltf-binary',
      size: resolved.size,
      sha256: resolved.sha256,
      headers: resolved.headers,
    })
    return
  }
  const file = metadataOnly ? null : await openOriginal()
  await sendPrivateFile(req, res, file, {
    type: 'model/gltf-binary',
    size: resource.fileSize,
    sha256: resource.sha256,
    headers: { 'x-glb-variant': 'original', 'x-glb-source-sha256': resource.sha256.toLowerCase() },
  })
}

export function confirm(resource: Resource) {
  if (!resource.sha256) return failure(409, '模型文件尚未完成上传。')
  delete resource.uploadToken
  return { fileSize: resource.fileSize }
}

export function publish(resource: Resource, model: Model) {
  if (resource.modelId !== model.id) return failure(404, '该版本不属于所选模型。')
  if (!resource.sha256 || resource.uploadToken) return failure(409, '请先上传并确认模型版本。')
  model.currentVersionId = resource.id
  model.revision++
}
