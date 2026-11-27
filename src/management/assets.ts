import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { allowOrigin } from '../web-resource.js'
import { asRecord } from '../domain-error.js'
import { failure, label, newId, now, type Catalog, type Model, type Resource, type State } from './store.js'

import { compose, emptyBounds, extend, hasBounds, identity, meshBounds, nodeMatrix, type Matrix } from './model-bounds.js'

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
    await catalog.write(draft => {
      const row = draft.resources.find(item => item.id === id)
      if (!row || row.uploadToken !== token || row.sha256) return failure(409, '该版本已上传或已失效。')
      geometry.meshes.forEach(mesh => { mesh.id = newId(draft) })
      Object.assign(row, geometry, { sha256: hash.digest('hex') })
      return catalog.publishAsset(row, temporary)
    })
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function inspectGlb(file: string, size: number) {
  return inspectGlbStream(createReadStream(file), size)
}

export async function inspectGlbStream(source: AsyncIterable<Uint8Array>, size: number) {
  // Only the first JSON chunk describes Mesh identities. Leave geometry and texture bytes unread.
  const header = Buffer.alloc(20)
  let content: Buffer | undefined
  let offset = 0
  for await (const chunk of source) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let start = 0
    if (!content) {
      start = bytes.copy(header, offset, 0, header.length - offset)
      offset += start
      if (offset < header.length) continue
      const length = header.readUInt32LE(12)
      if (header.toString('ascii', 0, 4) !== 'glTF' || header.readUInt32LE(4) !== 2 ||
          header.readUInt32LE(8) !== size || header.readUInt32LE(16) !== 0x4e4f534a ||
          length < 2 || length > size - header.length || length > 32 * 1024 * 1024) return failure(422, 'GLB 模型头无效。')
      content = Buffer.alloc(length)
      offset = 0
    }
    offset += bytes.copy(content, offset, start)
    if (offset === content.length) break
  }
  if (!content || offset !== content.length) return failure(422, 'GLB 模型目录不完整。')
  let doc
  try { doc = asRecord(JSON.parse(content.toString('utf8'))) }
  catch { return failure(422, 'GLB 模型目录无法解析。') }
  const nodes = Array.isArray(doc.nodes) ? doc.nodes.map(asRecord) : []
  const definitions = Array.isArray(doc.meshes) ? doc.meshes.map(asRecord) : []
  const scenes = Array.isArray(doc.scenes) ? doc.scenes.map(asRecord) : []
  const scene = scenes[typeof doc.scene === 'number' ? doc.scene : 0]
  if (nodes.length > 200_000) return failure(422, 'GLB 模型节点数量超过上限。')
  const external = [doc.buffers, doc.images].some(rows => Array.isArray(rows) && rows.some(item => {
    const uri = asRecord(item).uri
    return typeof uri === 'string' && !uri.startsWith('data:')
  }))
  if (external) return failure(422, '请上传内嵌缓冲和纹理的 GLB。')
  const meshes: NonNullable<Resource['meshes']> = []
  const visited = new Set<number>()
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : []
  const bounds = emptyBounds()
  const walk = (siblings: unknown[], prefix: string, depth: number, parent: Matrix) => {
    if (depth > 128) return failure(422, 'GLB 节点层级超过上限。')
    const used = new Map<string, number>()
    for (const index of siblings) {
      if (typeof index !== 'number' || !Number.isInteger(index) || !nodes[index] || visited.has(index)) {
        return failure(422, 'GLB 模型节点树包含无效或重复的引用。')
      }
      visited.add(index)
      const node = nodes[index]
      const matrix = compose(parent, nodeMatrix(node))
      const name = typeof node.name === 'string' && node.name.trim() ? node.name : '节点 ' + index
      const rawPath = name.replaceAll('~', '~0').replaceAll('/', '~1').replaceAll('#', '~2')
      const count = used.get(rawPath) ?? 0
      used.set(rawPath, count + 1)
      const nodePath = prefix + rawPath + (count ? '#' + count : '')
      if (typeof node.mesh === 'number') {
        const definition = definitions[node.mesh]
        if (!definition || !Array.isArray(definition.primitives)) return failure(422, 'GLB 网格索引无效。')
        const boundingBox = meshBounds(definition.primitives, accessors, matrix)
        if (boundingBox) extend(bounds, boundingBox)
        const primitives = definition.primitives.map((value, primitiveIndex) => {
          const primitive = asRecord(value)
          const attributes = asRecord(primitive.attributes)
          const positionIndex = attributes.POSITION
          const position = typeof positionIndex === 'number' ? asRecord(accessors[positionIndex]) : {}
          const indexAccessor = typeof primitive.indices === 'number' ? asRecord(accessors[primitive.indices]) : undefined
          const vertexCount = typeof position.count === 'number' && Number.isSafeInteger(position.count) && position.count > 0
            ? position.count : 0
          const elementCount = typeof indexAccessor?.count === 'number' && Number.isSafeInteger(indexAccessor.count) && indexAccessor.count >= 0
            ? indexAccessor.count : vertexCount
          const mode = typeof primitive.mode === 'number' ? primitive.mode : 4
          const triangleCount = mode === 4 ? Math.floor(elementCount / 3)
            : mode === 5 || mode === 6 ? Math.max(0, elementCount - 2) : 0
          return { gltfNodeIndex: index, gltfMeshIndex: node.mesh as number, primitiveIndex, vertexCount, triangleCount }
        })
        meshes.push({ id: index + 1, name, nodePath, glbNodePath: nodePath,
          primitiveCount: definition.primitives.length, primitives, boundingBox })
      }
      if (Array.isArray(node.children)) walk(node.children, nodePath + '/', depth + 1, matrix)
    }
  }
  if (scene && Array.isArray(scene.nodes)) walk(scene.nodes, '', 0, identity)
  if (!meshes.length) return failure(422, 'GLB 默认场景没有可用的网格。')
  const clips = Array.isArray(doc.animations) ? doc.animations.map((animation, index) => {
    const { name } = asRecord(animation)
    return { index, name: typeof name === 'string' ? name : '' }
  }) : []
  const metadata = hasBounds(bounds) ? {
    boundingBox: { ...bounds, size: bounds.max.map((end, index) => end - bounds.min[index]),
      center: bounds.max.map((end, index) => (end + bounds.min[index]) / 2) },
    nodeCount: visited.size, meshCount: meshes.length,
    materialCount: Array.isArray(doc.materials) ? doc.materials.length : 0,
    namedNodeCount: nodes.filter(node => typeof node.name === 'string' && node.name.trim()).length,
  } : undefined
  return { meshes, clips, metadata }
}

export async function sendAsset(catalog: Catalog, resource: Resource, req: IncomingMessage, res: ServerResponse) {
  if (!resource.sha256 || resource.uploadToken) return failure(404, resource.objectKey ? '旧对象库缺少该资源文件。' : '该版本尚未确认上传。')
  const file = await catalog.openAsset(resource).catch(error => {
    if (['ENOENT', 'NoSuchKey', 'NotFound'].includes((error as NodeJS.ErrnoException).code ?? '')) return failure(404, '模型文件缺失。')
    throw error
  })
  res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': resource.fileSize, 'cache-control': 'private, no-store',
    etag: '"' + resource.sha256 + '"' })
  if (req.method === 'HEAD') { file.destroy(); res.end(); return }
  await pipeline(file, res)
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
