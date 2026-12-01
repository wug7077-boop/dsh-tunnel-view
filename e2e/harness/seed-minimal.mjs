// 最小种子：线路快照、验证基线与合成 GLB，以及经公开接口写入空间、模型和绑定的助手。
// 数据只在内存和本轮临时数据目录内生成，不读取调用者的任何目录。
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 双线单体。右线供线路菜单及正式场景回归，左右线共同供装配管理回归。 */
export const tunnel = { id: 2, name: '田东隧道' }
export const line = { tagId: 6035, name: '田东隧道右线' }
export const segments = [
  { tagId: 86001, name: 'YK8_000-010', offsetZ: 300 },
  { tagId: 86002, name: 'YK8_010-020', offsetZ: 310 },
]
export const leftLine = { tagId: 7035, name: '田东隧道左线' }
export const leftSegments = [
  { tagId: 86101, name: 'ZK8_000-010', offsetZ: 300 },
  { tagId: 86102, name: 'ZK8_008-022', offsetZ: 310, length: 14 },
]
const modelName = 'E2E 最小模型'
export const verificationModelId = 'e2e-minimal'

/** 段的参考点是段中点：K8+005 对应 z=300，桩号沿 z 正向递增。参考点落在 s0「恩上大桥」视角的目标附近，模型在那里可见。 */
export function lineSnapshot(route = line, members = segments, offsetX = 84) {
  return {
    schemaVersion: 1, lineTagId: route.tagId, name: route.name,
    segments: members.map(({ tagId, name, offsetZ, length = 10 }) => ({
      tagId, name, length, lengthSource: 'override',
      positioning: { tagId, ok: true, source: 'explicit', axis: 'z', offsetX, offsetY: 70, offsetZ,
        rotation: [0, 0, 0], anchorPath: [tagId], conflicts: [] },
    })),
    mileage: {
      thresholds: { mismatchMeters: 1 },
      calibration: { axis: 'z', originAxisValue: 300, originChainage: 8005, increasesToward: 'positive',
        source: 'surveyed', revision: 'e2e-1' },
    },
  }
}

/** 在本轮数据目录生成宿主启动前必须就位的输入，返回装配条目要引用的路径。 */
export async function writeSeed(dataDir, repoRoot) {
  const target = name => join(dataDir, name)
  await mkdir(join(dataDir, 'lines'), { recursive: true })
  const lines = [lineSnapshot(), lineSnapshot(leftLine, leftSegments, 102)]
  const lineFiles = lines.map(snapshot => target('lines/line-' + snapshot.lineTagId + '.json'))
  await Promise.all(lines.map((snapshot, index) => writeFile(lineFiles[index], JSON.stringify(snapshot) + '\n')))
  // 环境预设与场景目录取仓库夹具的副本。验证基线沿用夹具镜头，模型改用本轮合成的 GLB。
  for (const [source, name] of [
    ['scene-verification/environment-presets.json', 'environment/environment-presets.json'],
    ['scene-stage/catalog.json', 'stage/catalog.json'],
  ]) {
    await mkdir(dirname(target(name)), { recursive: true })
    await copyFile(join(repoRoot, 'fixtures', source), target(name))
  }
  const baseline = JSON.parse(await readFile(join(repoRoot, 'fixtures/scene-verification/baseline-v2.json'), 'utf8'))
  const glb = minimalGlb()
  const file = 'e2e-minimal.glb'
  await mkdir(target('verification'), { recursive: true })
  await writeFile(target('verification/' + file), glb)
  await writeFile(target('verification/baseline-v2.json'), JSON.stringify({
    ...baseline,
    version: 'e2e-minimal-v1',
    source: { kind: 'synthetic' },
    model: {
      id: verificationModelId, name: modelName, file,
      sha256: createHash('sha256').update(glb).digest('hex'),
      position: baseline.model.position, rotation: [0, 0, 0],
      // 缩到原镜头取景范围，正式大屏仍用未缩放的同一份 GLB。
      scale: [0.35, 0.16, 0.35],
    },
  }) + '\n')
  for (const name of ['management', 'runs', 'stage/editable', 'environment/editable', 'audio', 'vegetation', 'image-adjustments', 'formal']) {
    await mkdir(target(name), { recursive: true })
  }
  return {
    lines: lineFiles,
    management: target('management'),
    formalEnvironment: target('formal/environment.json'),
    formalSpaces: target('formal/spaces.json'),
    baseline: target('verification/baseline-v2.json'),
    runs: target('runs'),
    stage: target('stage/catalog.json'),
    stageEditable: target('stage/editable/catalog.json'),
    environment: target('environment/environment-presets.json'),
    environmentEditable: target('environment/editable/presets.json'),
    audio: target('audio'),
    vegetation: target('vegetation/vegetation.sqlite'),
    imageAdjustments: target('image-adjustments/settings.sqlite'),
  }
}

export const viewportFixture = {
  initialCamera: { name: '总览', position: [0, 10, 220], target: [0, 30, 0] },
  terrain: { modelId: 2, name: 'E2E 视口地形', position: [100, 0, 55], radius: 12000 },
  pending: { id: 19, modelId: 1, name: 'E2E 待归属摆放', position: [124, 0, -55] },
}

export async function writeViewportSeed(seed, repoRoot) {
  const { initialCamera, terrain, pending } = viewportFixture
  const catalog = JSON.parse(await readFile(join(repoRoot, 'fixtures/formal-scene/catalog.json'), 'utf8'))
  catalog.legacyAssets = []
  catalog.cameraRules = catalog.containers.map(container => ({ owner: { templateId: container.id }, enabled: true,
    params: { presets: [initialCamera, { ...initialCamera, name: '高位', position: [0, 85, 220] }] } }))
  const overview = catalog.containers.find(row => row.id === 'scene-s0')
  overview.definition.assetRefs.meshRefs = [{ modelId: terrain.modelId, meshPattern: 'E2E' }]
  catalog.terrainRules = [{ owner: { templateId: overview.id }, enabled: true, params: {
    enabled: true, mode: 'altitude', radius: terrain.radius, altitude: { enterHeight: 31.5, exitHeight: 28 }, fadeStart: 500, fadeEnd: 1000,
  } }]
  const file = join(dirname(seed.formalSpaces), 'viewport-catalog.json')
  await writeFile(file, JSON.stringify(catalog) + '\n')
  // 存量摆放合法可渲染，但旧数据挂在线路而非工程段下。新摆放走公开 API，无法再创建这种归属。
  await writeFile(join(seed.management, 'catalog.json'), JSON.stringify({
    schemaVersion: 1, nextId: 1_000_000, templates: [], resources: [], spaces: [],
    models: [[pending.modelId, modelName], [terrain.modelId, terrain.name]].map(([id, name]) => ({
      id, name, enabled: true, tagIds: [], createdAt: '2026-01-01T00:00:00.000Z', currentVersionId: null, revision: 1,
    })),
    placements: [{ id: pending.id, name: pending.name, modelId: pending.modelId, spaceId: line.tagId, revision: 1,
      anchor: { kind: 'world', position: pending.position, rotation: [0, 0, 0] } }],
  }) + '\n')
  return file
}

/** 合成一个 30×60×30 米的方柱 GLB：12 个三角形，带位置与法线，缓冲内嵌，约 1 KB。 */
export function minimalGlb(material = {
  name: 'e2e', pbrMetallicRoughness: { baseColorFactor: [0.95, 0.4, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.9 },
  doubleSided: true,
}) {
  const w = 15, h = 60
  const faces = [
    [[0, 0, 1], [[-w, 0, w], [w, 0, w], [w, h, w], [-w, h, w]]],
    [[0, 0, -1], [[w, 0, -w], [-w, 0, -w], [-w, h, -w], [w, h, -w]]],
    [[1, 0, 0], [[w, 0, w], [w, 0, -w], [w, h, -w], [w, h, w]]],
    [[-1, 0, 0], [[-w, 0, -w], [-w, 0, w], [-w, h, w], [-w, h, -w]]],
    [[0, 1, 0], [[-w, h, w], [w, h, w], [w, h, -w], [-w, h, -w]]],
    [[0, -1, 0], [[-w, 0, -w], [w, 0, -w], [w, 0, w], [-w, 0, w]]],
  ]
  const positions = [], normals = []
  for (const [normal, corners] of faces) {
    for (const index of [0, 1, 2, 0, 2, 3]) {
      positions.push(...corners[index])
      normals.push(...normal)
    }
  }
  const floats = values => {
    const bytes = Buffer.alloc(values.length * 4)
    values.forEach((value, index) => bytes.writeFloatLE(value, index * 4))
    return bytes
  }
  const positionBytes = floats(positions), normalBytes = floats(normals)
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0', generator: 'dsh-tunnel-view e2e' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: modelName, mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0, mode: 4 }] }],
    materials: [material],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 36, type: 'VEC3', min: [-w, 0, -w], max: [w, h, w] },
      { bufferView: 1, componentType: 5126, count: 36, type: 'VEC3' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes.length },
      { buffer: 0, byteOffset: positionBytes.length, byteLength: normalBytes.length },
    ],
    buffers: [{ byteLength: positionBytes.length + normalBytes.length }],
  }))
  // JSON 块按规范补空格到 4 字节，BIN 块补零。
  const jsonLength = Math.ceil(json.length / 4) * 4
  const binLength = positionBytes.length + normalBytes.length
  const total = 12 + 8 + jsonLength + 8 + binLength
  const glb = Buffer.alloc(total)
  glb.write('glTF'); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(total, 8)
  glb.writeUInt32LE(jsonLength, 12); glb.write('JSON', 16); json.copy(glb, 20); glb.fill(0x20, 20 + json.length, 20 + jsonLength)
  glb.writeUInt32LE(binLength, 20 + jsonLength); glb.write('BIN\0', 24 + jsonLength)
  positionBytes.copy(glb, 28 + jsonLength); normalBytes.copy(glb, 28 + jsonLength + positionBytes.length)
  return glb
}

/** 经公开 HTTP 接口访问本轮沙箱，不跟随重定向。 */
export async function call(origin, path, { method = 'GET', body, type = 'application/json', redirect = 'error' } = {}) {
  const base = new URL(origin)
  const url = new URL(path, base)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || url.origin !== base.origin) {
    throw new Error(`只接受本轮的回环宿主：${origin}`)
  }
  const response = await fetch(url, {
    method, redirect,
    headers: body === undefined ? undefined : { 'content-type': type },
    body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString('utf8')
  return { status: response.status, headers: response.headers, bytes, text,
    body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null }
}

/** 核对接口状态；不符时带出响应正文，便于定位。 */
export function must(result, status, label) {
  if (result.status !== status) {
    throw new Error(`${label}：期望 ${status}，实际 ${result.status} ${result.text.slice(0, 300)}`)
  }
  return result
}

/** 经公开接口发布合成 GLB，已有发布版本时直接复用。 */
export async function ensurePublishedModel(origin, name = modelName) {
  const models = async () => (await call(origin, '/twin/api/models')).body.data
  let model = (await models()).find(row => row.name === name)
  if (!model?.currentVersion) {
    const bytes = minimalGlb()
    // 不带 modelId 会新建同名模型；已有模型只是尚未发布时，接着给它传版本。
    const reserved = must(await call(origin, '/twin/api/models/presign-upload', { method: 'POST',
      body: { modelId: model?.id, name, fileName: 'e2e-minimal.glb', fileSize: bytes.length } }), 200, '申请上传').body.data
    must(await call(origin, reserved.uploadUrl, { method: 'PUT', body: bytes, type: 'model/gltf-binary' }), 204, '上传模型')
    must(await call(origin, `/twin/api/models/${reserved.versionId}/confirm`, { method: 'PUT' }), 200, '确认版本')
    must(await call(origin, `/twin/api/models/${reserved.versionId}/publish`, { method: 'PUT' }), 200, '发布版本')
    model = (await models()).find(row => row.name === name)
  }
  return model
}

/** 经公开接口发布并摆放最小模型；沙箱里已有同一模型与摆放时直接复用。 */
export async function ensureModel(origin) {
  must(await call(origin, '/twin/api/spaces/import', { method: 'POST' }), 200, '导入空间')
  const model = await ensurePublishedModel(origin)
  const placements = () => call(origin, '/twin/api/spaces/placements')
  let placement = (await placements()).body.data.find(row => row.modelId === model.id)
  if (!placement) {
    placement = must(await call(origin, '/twin/api/spaces/placements', { method: 'POST', body: {
      name: modelName + '摆放', spaceId: segments[0].tagId, modelId: model.id,
      anchor: { kind: 'chainage', lineId: line.tagId, metres: 8005, lateral: 0, vertical: 0, heading: 0 },
    } }), 200, '摆放模型').body.data
  }
  if (placement.positioning.status !== 'resolved') throw new Error(`摆放未解析：${placement.positioning.message}`)
  return { model, placement }
}

/** 删除全部摆放，正式场景目录回到没有可绘模型的状态。 */
export async function clearPlacements(origin) {
  for (const row of (await call(origin, '/twin/api/spaces/placements')).body.data) {
    const path = row.metaModelId ? `/twin/api/meta-models/instances/${row.id}` : `/twin/api/spaces/placements/${row.id}`
    must(await call(origin, path, { method: 'DELETE', body: { expectRevision: row.revision } }), 200, '删除摆放')
  }
}

export const readScene = async (origin, layout) =>
  (await call(origin, '/twin/api/formal-scene?layout=' + layout)).body
export const readBindings = async origin => (await call(origin, '/twin/api/formal-scene/containers')).body

/** 以当前修订保存正式容器的空间绑定；spaceIds 为 null 时恢复原场景范围。 */
export async function bindSpaces(origin, containerId, spaceIds) {
  const { revision } = await readBindings(origin)
  return call(origin, '/twin/api/formal-scene/containers', { method: 'POST', body: { id: containerId, spaceIds, expectRevision: revision } })
}

export const imageSettings = async origin => (await call(origin, '/twin/api/image-adjustments')).body

/** 保存一个容器的图像调整并返回新的设置快照；修订是全局的，每次保存都取当前值。 */
export async function saveImageSettings(origin, containerId, settings) {
  const { revision } = await imageSettings(origin)
  return must(await call(origin, '/twin/api/image-adjustments', { method: 'POST',
    body: { containerId, revision, ...settings } }), 200, '保存图像调整').body
}
