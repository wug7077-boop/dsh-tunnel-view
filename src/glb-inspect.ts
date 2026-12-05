import { asRecord, HttpDomainError } from './domain-error.js'

const failure = (status: number, message: string): never => { throw new HttpDomainError(status, message) }
type Vector = [number, number, number]
export type Matrix = number[]
export type Bounds = { min: Vector; max: Vector }
const identity: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

function nodeMatrix(node: Record<string, unknown>): Matrix {
  if (numericArray(node.matrix, 16)) return node.matrix
  const [tx, ty, tz] = numericArray(node.translation, 3) ? node.translation : [0, 0, 0]
  const [x, y, z, w] = numericArray(node.rotation, 4) ? node.rotation : [0, 0, 0, 1]
  const [sx, sy, sz] = numericArray(node.scale, 3) ? node.scale : [1, 1, 1]
  return [
    (1 - 2 * (y*y + z*z))*sx, 2*(x*y + z*w)*sx, 2*(x*z - y*w)*sx, 0,
    2*(x*y - z*w)*sy, (1 - 2*(x*x + z*z))*sy, 2*(y*z + x*w)*sy, 0,
    2*(x*z + y*w)*sz, 2*(y*z - x*w)*sz, (1 - 2*(x*x + y*y))*sz, 0,
    tx, ty, tz, 1,
  ]
}

export function compose(a: Matrix, b: Matrix): Matrix {
  return b.map((_, index) => {
    const row = index % 4
    const col = index - row
    return a[row] * b[col] + a[row + 4] * b[col + 1] + a[row + 8] * b[col + 2] + a[row + 12] * b[col + 3]
  })
}

function numericArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite)
}

function extend(target: Bounds, input: Bounds) {
  for (let axis = 0; axis < 3; axis++) {
    target.min[axis] = Math.min(target.min[axis], input.min[axis])
    target.max[axis] = Math.max(target.max[axis], input.max[axis])
  }
}
const emptyBounds = (): Bounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] })
const hasBounds = (box: Bounds) => box.min.every(Number.isFinite) && box.max.every(Number.isFinite)

const normalizedScale: Record<number, number> = { 5120: 1 / 127, 5121: 1 / 255, 5122: 1 / 32767, 5123: 1 / 65535 }

function accessorBound(value: number, componentType: unknown, normalized: unknown) {
  if (normalized !== true || typeof componentType !== 'number') return value
  const factor = normalizedScale[componentType]
  return factor ? Math.max(-1, value * factor) : value
}

function meshBounds(primitives: unknown[], accessors: unknown[], matrix: Matrix) {
  const bounds = emptyBounds()
  for (const item of primitives) {
    const index = asRecord(asRecord(item).attributes).POSITION
    if (typeof index !== 'number') continue
    const accessor = asRecord(accessors[index])
    const { min, max, componentType, normalized } = accessor
    if (!numericArray(min, 3) || !numericArray(max, 3)) continue
    const lo = min.map(v => accessorBound(v, componentType, normalized))
    const hi = max.map(v => accessorBound(v, componentType, normalized))
    for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) for (const z of [lo[2], hi[2]]) {
      const point = [0, 1, 2].map(row => x*matrix[row] + y*matrix[row+4] + z*matrix[row+8] + matrix[row+12]) as Vector
      extend(bounds, { min: point, max: point })
    }
  }
  return hasBounds(bounds) ? bounds : undefined
}


export interface GlbPrimitive {
  gltfNodeIndex: number
  gltfMeshIndex: number
  primitiveIndex: number
  vertexCount: number
  triangleCount: number
}

export interface GlbMesh {
  id: number
  name: string
  nodePath: string
  glbNodePath: string
  primitiveCount: number
  primitives: GlbPrimitive[]
  boundingBox?: Bounds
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
  const meshes: GlbMesh[] = []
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
