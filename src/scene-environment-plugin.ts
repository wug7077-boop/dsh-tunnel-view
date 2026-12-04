import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { asRecord, HttpDomainError } from './domain-error.js'
import { readBackground, readLighting, type SceneBaseline, type SceneFog, type SceneShadow,
  type SceneEnvironmentView, type SceneVignette } from './scene-baseline.js'
import { environmentService, type PresetReference, type PresetReferenceProvider,
  type SceneEnvironmentService } from './scene-environment-contract.js'
import { serializeSceneWrite } from './scene-config-write.js'

import { openEnvironmentStore } from './environment-store.js'
import { registerEnvironmentPresetAdmin } from './environment-preset-admin.js'
import { formalContainerDirectoryService, formalLightingZone } from './formal-scene-contract.js'

export const name = 'dsh-tunnel-view-environment'
export { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'

function merge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const replacements = Object.entries(override).map(([key, value]) => [
    key,
    key !== 'direction' && value !== null && typeof value === 'object' && !Array.isArray(value)
      ? merge(asRecord(Object.hasOwn(base, key) ? base[key] : undefined), asRecord(value))
      : value,
  ])
  return { ...base, ...Object.fromEntries(replacements) }
}

function hex(value: unknown) {
  if (typeof value !== 'string') return value
  const rgb = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/.exec(value)?.slice(1).map(Number)
  return rgb?.every(n => n <= 255) ? '#' + rgb.map(n => n.toString(16).padStart(2, '0')).join('') : value
}

async function loadCatalog(file: string, editableFile?: string) {
  let bytes
  try {
    if (editableFile) {
      try { bytes = await readFile(editableFile, 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    bytes ??= await readFile(file, 'utf8')
  } catch {
    throw new HttpDomainError(503, '无法读取完整环境预设清单。')
  }
  let raw: Record<string, unknown>
  try { raw = asRecord(JSON.parse(bytes)) }
  catch { throw new HttpDomainError(503, '环境预设清单的 JSON 格式无效。') }
  const { defaultId, presets } = raw
  if (typeof defaultId !== 'string' || !Array.isArray(presets)) {
    throw new HttpDomainError(503, '完整环境预设清单格式无效。')
  }
  const entries = new Map<string, { identity: { id: string; name: string; revision: number }; config: Record<string, unknown>; updatedAt?: string }>()
  for (const row of presets) {
    const { id, name, revision, config: original, updatedAt } = asRecord(row)
    const config = asRecord(original)
    if (typeof id !== 'string' || !id || entries.has(id) || typeof name !== 'string' || !name ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
        ![1, 2].includes(Number(config.schemaVersion))) {
      throw new HttpDomainError(503, '预设编号、修订或配置版本无效。')
    }
    entries.set(id, { identity: { id, name, revision }, config, updatedAt: typeof updatedAt === 'string' ? updatedAt : undefined })
  }
  if (!entries.has(defaultId)) throw new HttpDomainError(503, '缺少默认环境预设。')
  return { defaultId, entries }
}

function readShadow(value: unknown): SceneShadow {
  const fields = asRecord(value)
  const { canvasEnabled, castEnabled, modelReceiveShadow } = fields
  const number = (key: string) => {
    const n = fields[key]
    if (typeof n === 'number' && Number.isFinite(n)) return n
    throw new HttpDomainError(503, `环境预设阴影参数无效：${key}。`)
  }
  const near = number('near'), far = number('far')
  const left = number('left'), right = number('right'), bottom = number('bottom'), top = number('top')
  const mapSize = number('mapSize'), radius = number('radius'), modelShadowStrength = number('modelShadowStrength')
  if (typeof canvasEnabled !== 'boolean' || typeof castEnabled !== 'boolean' ||
      typeof modelReceiveShadow !== 'boolean' || near <= 0 || far <= near || left >= right || bottom >= top ||
      ![256, 512, 1024, 2048, 4096].includes(mapSize) || radius < 0 || modelShadowStrength < 0 || modelShadowStrength > 1) {
    throw new HttpDomainError(503, '环境预设阴影开关、投影范围或强度无效。')
  }
  return { canvasEnabled, castEnabled, modelReceiveShadow, modelShadowStrength, mapSize, near, far,
    left, right, bottom, top, radius, bias: number('bias'), normalBias: number('normalBias') }
}

function readFog(config: Record<string, unknown>): SceneFog | undefined {
  const atmosphere = asRecord(config.atmosphere)
  const fog = asRecord(atmosphere.fog)
  if (config.enabled !== true || atmosphere.enabled !== true || fog.enabled !== true) return undefined
  const desert = asRecord(atmosphere.ambience).biome === 'desert'
  const invalid = () => new HttpDomainError(503, '环境预设的雾模式或参数无效。')
  if (fog.mode === 'linear') {
    if (typeof fog.distance !== 'number' || !Number.isFinite(fog.distance) || fog.distance <= 0) throw invalid()
    const far = Math.max(fog.distance, 1)
    return { mode: 'linear', color: desert ? '#d8be95' : '#c6dcec', near: far * 0.5, far }
  }
  if (fog.mode !== 'mountain') throw invalid()
  const mountain = asRecord(fog.mountain)
  const height = asRecord(mountain.height)
  const tint = asRecord(mountain.sunTint)
  const number = (n: unknown, min = 0, max = Infinity) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) throw invalid()
    return n
  }
  const color = mountain.color == null ? (desert ? '#dcc6a0' : '#c6dcec') : hex(mountain.color)
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color) ||
      typeof height.enabled !== 'boolean' || typeof tint.enabled !== 'boolean') throw invalid()
  return {
    mode: 'mountain', color, start: number(mountain.start), density: number(mountain.density),
    maxOpacity: number(mountain.maxOpacity, 0, 1),
    height: { enabled: height.enabled, base: number(height.base, -Infinity), falloff: number(height.falloff, 1e-6) },
    sunTint: { enabled: tint.enabled, strength: number(tint.strength, 0, 1), power: number(tint.power) },
  }
}

function readVignette(background: Record<string, unknown>, enabled: boolean): SceneVignette | undefined {
  const { enabled: vignetteOn, color, topOpacity, bottomOpacity, topReach, bottomReach } = asRecord(background.vignette)
  if (!enabled || !vignetteOn) return undefined
  const range = (value: unknown, max: number): value is number => typeof value === 'number' && value >= 0 && value <= max
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color) || !range(topOpacity, 1) ||
      !range(bottomOpacity, 1) || !range(topReach, 100) || !range(bottomReach, 100)) {
    throw new HttpDomainError(503, '环境预设的暗角颜色、强度或范围无效。')
  }
  return { color, topOpacity, bottomOpacity, topReach, bottomReach }
}

function resolvePreset(raw: Record<string, unknown>, view: SceneEnvironmentView, override: Record<string, unknown>) {
  const appearance = merge(asRecord(raw.appearance), asRecord(override.appearance))
  const mode = appearance.mode === 'follow-ui' ? view.theme : appearance.mode
  const variant = mode === 'dark' || mode === 'light' ? appearance[mode] : undefined
  const config = merge(merge(raw, asRecord(variant)), override)
  const bg = asRecord(config.background)
  const zone = asRecord(asRecord(asRecord(config.lighting).zones)[view.zone])
  const ambient = asRecord(zone.ambient)
  const hemisphere = asRecord(zone.hemisphere)
  const directional = asRecord(zone.directional)
  const direction = asRecord(directional.direction)
  const azimuth = Number(direction.azimuth) * Math.PI / 180
  const elevation = Number(direction.elevation) * Math.PI / 180
  const offset = direction.mode === 'offset' && Array.isArray(direction.offset) && direction.offset.length === 3
    ? direction.offset.map(Number) : undefined
  const distance = offset && Math.hypot(...offset)
  const unit = direction.mode === 'angles'
    ? [Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth)]
    : offset && distance ? offset.map(value => value / distance) : undefined
  const desert = asRecord(asRecord(config.atmosphere).ambience).biome === 'desert'
  const lighting = readLighting({
    enabled: config.enabled,
    ambient: { ...ambient, color: hex(ambient.color) },
    hemisphere: { ...hemisphere, skyColor: hex(hemisphere.skyColor), groundColor: hex(hemisphere.groundColor) },
    directional: { ...directional, color: hex(directional.color ?? (desert ? '#ffe6b8' : '#fff4e6')), direction: unit, distance },
  })!
  const bgEnabled = config.enabled === true && bg.enabled === true
  const gradient = asRecord(bg.gradient)
  const radial = asRecord(gradient.radial)
  const background = readBackground(!bgEnabled ? { mode: 'transparent' }
    : bg.mode === 'gradient' ? {
      ...radial, mode: 'gradient', midColor: radial.midColor ?? undefined,
      gradientType: gradient.type === 'linear' ? 'linear' : undefined,
      radius: gradient.type === 'linear' || radial.radius === 100 ? undefined : radial.radius,
      midOffset: radial.midOffset ?? 65, opacity: gradient.overlayOpacity === 1 ? undefined : gradient.overlayOpacity,
    }
      : { mode: bg.mode, color: hex(bg.color) })
  const atmosphere = asRecord(config.atmosphere)
  const windConfig = asRecord(atmosphere.wind)
  const wind = config.enabled === true && atmosphere.enabled === true && windConfig.enabled === true
    && typeof windConfig.strength === 'number' && Number.isFinite(windConfig.strength)
    && typeof windConfig.speed === 'number' && Number.isFinite(windConfig.speed)
    ? { strength: windConfig.strength, speed: windConfig.speed } : undefined
  const sky = config.enabled === true && atmosphere.enabled === true && asRecord(atmosphere.sky).enabled === true
    ? (desert ? { zenith: '#7a9cc4', horizon: '#dcc6a0' } : { zenith: '#3f6ea8', horizon: '#c6dcec' })
    : undefined
  const audio = asRecord(atmosphere.ambience)
  let ambience: SceneBaseline['ambience']
  if (config.enabled === true && atmosphere.enabled === true && audio.enabled === true) {
    if (typeof audio.volume !== 'number' || !(audio.volume >= 0 && audio.volume <= 1)) {
      throw new HttpDomainError(503, '环境预设音量应在 0 到 1 之间。')
    }
    ambience = { biome: desert ? 'desert' : 'temperate', volume: audio.volume }
  }
  const clouds = asRecord(atmosphere.cloud)
  let cloud: SceneBaseline['cloud']
  if (config.enabled === true && atmosphere.enabled === true && clouds.enabled === true) {
    const { count, altitude } = clouds
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 512 ||
        typeof altitude !== 'number' || !Number.isFinite(altitude) || altitude < 0) {
      throw new HttpDomainError(503, '环境预设云量或高度无效。')
    }
    cloud = { count, altitude }
  }
  return { lighting, background, shadow: readShadow(zone.shadow), fog: readFog(config), sky,
    vignette: readVignette(bg, bgEnabled), ambience, cloud, wind }
}

export const shadowComparisonId = 'verify-shadow-off'

function service(ctx: Context, store: Awaited<ReturnType<typeof openEnvironmentStore>>, { shadowComparison, fogComparison, skyComparison, appearanceComparison, ambienceAssetsDir,
  ambienceComparison, cloudComparison, sunTintComparison }: EnvironmentConfig): SceneEnvironmentService {
  const originals = store.originals
  const directory = () => ctx.get(formalContainerDirectoryService, false)
  async function formalState() {
    const online = directory()
    const before = await store.snapshot()
    const live = await online?.listContainers() ?? []
    const observed = online && await store.observe(live, before.versions)
    const snapshot = observed ? await store.snapshot() : before
    const active = new Map(live.map(row => [row.id, row]))
    const matches = (row: typeof snapshot.bindings[number]) =>
      active.has(row.id) && active.get(row.id)?.generation === row.generation
    const bindings = snapshot.bindings.filter(matches)
    const byId = new Map(bindings.map(row => [row.id, row]))
    const rows: PresetReference[] = live.map(({ id, name, templateKind }) => ({
      id, name, zone: formalLightingZone(templateKind), presetId: null, enabled: true, ...byId.get(id),
      revision: Number(snapshot.versions.get(id)?.revision ?? 1), kind: 'formal', editable: true,
    }))
    const orphans = snapshot.bindings.filter(row => !matches(row))
      .map(row => ({ ...row, kind: 'formal', name: row.id, editable: false }))
    return { revision: snapshot.revision, active, bindings, rows, orphans }
  }
  async function saveFormal(id: string, preset: string | null, enabled: boolean, expected: unknown, catalogRevision: boolean) {
    const online = directory()
    if (!online || !await online.hasContainer(id)) throw new HttpDomainError(404, '找不到正式场景容器。')
    const { active } = await formalState()
    const owner = active.get(id)
    if (!owner || directory() !== online) throw new HttpDomainError(404, '找不到正式场景容器。')
    const save = () => store.bind(id, owner.generation, preset, enabled, expected, catalogRevision, async () => {
      const live = (await online.listContainers()).find(row => row.id === id)
      if (!live || directory() !== online) throw new HttpDomainError(404, '找不到正式场景容器。')
      if (live.generation !== owner.generation) throw new HttpDomainError(409, '容器已重建，请刷新后重试。')
    })
    return online.withBindingWrite ? online.withBindingWrite(save) : save()
  }
  // 各插件登记的容器目录。在线与离线目录分开汇总，同一 id 有在线目录时只认在线的。
  const providers: PresetReferenceProvider[] = []
  const onlineStage = () => providers.find(p => p.id === 'stage' && !p.offline)
  async function readProviders(selected: PresetReferenceProvider[]) {
    // 字段顺序沿用预设管理页原先收到的行结构。
    const rows = await Promise.all(selected.map(async provider =>
      (await provider.listBindings()).map(({ id, name, enabled, presetId, href, revision, editable }) =>
        ({ id, name, enabled, presetId, ...(href && { href }), kind: provider.id, revision, editable }))))
    return rows.flat()
  }
  async function references(presetId?: string): Promise<PresetReference[]> {
    const online = providers.filter(row => !row.offline)
    const live = new Set(online.map(row => row.id))
    const active = [...online, ...providers.filter(row => row.offline && !live.has(row.id))]
    const formal = await formalState()
    const savedStage = await store.stageReferences(onlineStage())
    const provided = await readProviders(active.filter(p => !p.catalogSource))
    const durable = savedStage.filter(row => !provided.some(p =>
      p.kind === row.kind && p.id === row.id && p.presetId === row.presetId))
    return [...formal.rows, ...formal.orphans, ...await store.pendingReferences(), ...provided, ...durable]
      .filter(row => presetId === undefined || row.presetId === presetId)
  }

  async function save(input: Record<string, unknown>) {
    const { action, id, expectRevision } = input
    if (action !== 'create' && action !== 'update' && action !== 'copy') {
      throw new HttpDomainError(400, '请选择新建、保存或复制预设。')
    }
    const { entries } = await originals()
    const existing = typeof id === 'string' ? entries.get(id) : undefined
    if (action !== 'create') {
      if (!existing) throw new HttpDomainError(404, '找不到该环境预设。')
      if (existing.identity.revision !== expectRevision) {
        throw new HttpDomainError(409, '预设修订已更新。草稿未保存，请核对最新修订。')
      }
    }
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 120) throw new HttpDomainError(400, '预设名称须为 1 到 120 个字符。')
    const config = action === 'copy' ? existing!.config : asRecord(input.config)
    const invalidKey = (value: unknown): boolean => value !== null && typeof value === 'object' &&
      Object.entries(value).some(([key, child]) => ['__proto__', 'prototype', 'constructor'].includes(key) || invalidKey(child))
    if (![1, 2].includes(config.schemaVersion as number) || invalidKey(config)) {
      throw new HttpDomainError(400, '预设配置结构或版本无效。')
    }
    for (const zone of ['overview', 'detail'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        try {
          resolvePreset(config, { zone, theme }, {})
        } catch (error) {
          throw new HttpDomainError(400, error instanceof HttpDomainError ? error.message : '预设配置无法解析。')
        }
      }
    }
    const update = action === 'update'
    return store.save({ id: update ? existing!.identity.id : randomUUID(), name,
      revision: update ? existing!.identity.revision + 1 : 1 }, config, existing?.identity)
  }
  async function readCatalog() {
    const catalog = await originals()
    if (shadowComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      catalog.entries.set(shadowComparisonId, {
        identity: { id: shadowComparisonId, name: '验收对照 · 关闭太阳阴影', revision: identity.revision },
        config: merge(config, { lighting: { zones: { overview: { shadow: { canvasEnabled: false } } } } }),
      })
    }
    if (fogComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      const id = 'verify-near-fog'
      catalog.entries.set(id, {
        identity: { id, name: '验收对照 · 近距山地雾', revision: identity.revision },
        config: merge(config, { atmosphere: { fog: { mountain: { start: 0 } } } }),
      })
      catalog.entries.set('verify-near-linear-fog', {
        identity: { id: 'verify-near-linear-fog', name: '验收对照 · 近距线性雾', revision: identity.revision },
        config: merge(config, { atmosphere: { fog: { mode: 'linear', distance: 40 } } }),
      })
    }
    if (skyComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      const id = 'verify-sky-off'
      catalog.entries.set(id, {
        identity: { id, name: '验收对照 · 关闭天空', revision: identity.revision },
        config: merge(config, { atmosphere: { sky: { enabled: false } } }),
      })
    }
    if (appearanceComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      const id = 'verify-vignette'
      catalog.entries.set(id, {
        identity: { id, name: '验收对照 · 背景暗角', revision: identity.revision },
        config: merge(config, {
          background: { vignette: { enabled: true } },
          lighting: { zones: { detail: { directional: { intensity: 2 } } } },
        }),
      })
    }
    if (ambienceComparison && ambienceAssetsDir) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      for (const [biome, label, volume] of [['temperate', '温带', 0.6], ['desert', '沙漠', 0.3]] as const) {
        const id = 'verify-ambience-' + biome
        catalog.entries.set(id, {
          identity: { id, name: '验收对照 · ' + label + '环境声', revision: identity.revision },
          config: merge(config, { atmosphere: { ambience: { enabled: true, biome, volume } } }),
        })
      }
    }
    if (cloudComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      const id = 'verify-clouds'
      catalog.entries.set(id, {
        identity: { id, name: '验收对照 · 低空体积云', revision: identity.revision },
        config: merge(config, { atmosphere: { cloud: { enabled: true, count: 8, altitude: 102 } } }),
      })
    }
    if (sunTintComparison) {
      const { identity, config } = catalog.entries.get(catalog.defaultId)!
      for (const [suffix, label, enabled, sunEnabled] of [
        ['off', '关闭染色', false, true],
        ['on', '开启染色', true, true],
        ['sun-off', '关闭太阳', true, false],
      ] as const) {
        const id = 'verify-sun-tint-' + suffix
        const zone = {
          directional: { enabled: sunEnabled, color: '#ff8140', direction: { mode: 'angles', azimuth: 205, elevation: -16 } },
          shadow: { canvasEnabled: false },
        }
        catalog.entries.set(id, {
          identity: { id, name: '验收对照 · 山地雾' + label, revision: identity.revision },
          config: merge(config, {
            lighting: { zones: { overview: zone, detail: zone } },
            atmosphere: { fog: { mountain: { start: 0, density: 0.012, sunTint: { enabled, strength: 0.85, power: 4 } } } },
          }),
        })
      }
    }
    return catalog
  }
  return {
    async listOriginals() {
      const { defaultId, entries } = await originals()
      return { defaultId, presets: [...entries.values()].map(entry => entry.identity), editable: true }
    },
    async readOriginal(id: string, zone?: string, theme?: string) {
      if ((zone && zone !== 'overview' && zone !== 'detail') || (theme && theme !== 'light' && theme !== 'dark')) {
        throw new HttpDomainError(400, '环境验证的灯光区域或主题无效。')
      }
      const { defaultId, entries } = await originals()
      const entry = entries.get(id)
      if (!entry) throw new HttpDomainError(404, '找不到该环境预设。')
      const view: SceneEnvironmentView = { zone: zone === 'detail' ? zone : 'overview', theme: theme === 'dark' ? theme : 'light' }
      return { ...entry.identity, original: entry.config, resolved: resolvePreset(entry.config, view, {}), view, isDefault: id === defaultId }
    },
    saveOriginal: save,
    formalImportComplete: store.importComplete,
    importFormalBindings: store.importBindings,
    readFormalSnapshot: formalState,
    async formalBindings() {
      return (await formalState()).bindings.map(({ generation: _, ...row }) => row)
    },
    saveFormalBinding: (id, preset, expected) => saveFormal(id, preset, true, expected, true),
    registerStageSource: store.registerStageSource,
    withStageWrite: store.withStageWrite,
    cleanupContainerBinding: store.cleanup,
    async cleanupOrphanBindings() {
      const online = directory()
      if (!online) throw new HttpDomainError(503, '正式容器目录未上线。')
      for (const row of await this.orphanBindings()) {
        if (directory() !== online) throw new HttpDomainError(503, '正式容器目录已下线。')
        const live = (await online.listContainers()).find(c => c.id === row.id)
        if (!live || live.generation !== row.generation) await store.cleanup(row.id, row.revision)
      }
    },
    async orphanBindings() {
      if (!directory()) throw new HttpDomainError(503, '正式容器目录未上线。')
      return (await formalState()).orphans
    },
    async deleteOriginal(id, revision) {
      return serializeSceneWrite(async () => {
        const { defaultId, entries } = await originals()
        const selected = entries.get(id)
        if (!selected) throw new HttpDomainError(404, '找不到该环境预设。')
        if (selected.identity.revision !== revision) throw new HttpDomainError(409, '预设修订已更新，请刷新后重试。')
        const refs = await references(id)
        if (refs.length) throw new HttpDomainError(409, '预设仍被场景容器引用：' + refs.map(item => item.name).join('、'))
        if (id === defaultId) throw new HttpDomainError(409, '场景默认预设须保留。')
        return store.remove(id, selected.identity.revision, onlineStage)
      })
    },
    registerReferenceProvider(provider) {
      providers.push(provider)
      return () => { const index = providers.indexOf(provider); if (index >= 0) providers.splice(index, 1) }
    },
    async listBindings() {
      return [...(await formalState()).rows, ...await readProviders(providers.filter(row => !row.offline))]
    },
    listReferences(presetId?: string) {
      return references(presetId)
    },
    async saveBinding(kind, containerId, presetId, expectRevision, enabled = true) {
      if (kind === 'formal') return saveFormal(containerId, presetId, enabled, expectRevision, false)
      const provider = providers.find(row => row.id === kind && !row.offline) ?? providers.find(row => row.id === kind)
      if (!provider) throw new HttpDomainError(400, '请选择容器与环境预设。')
      if (!provider.saveBinding) throw new HttpDomainError(503, '该场景容器目录未启用或为只读，无法保存容器绑定。')
      await provider.saveBinding(containerId, presetId, expectRevision)
    },
    async readAudio(biome: string | null) {
      if (biome !== 'temperate' && biome !== 'desert') throw new HttpDomainError(400, '环境声音素材编号无效。')
      if (!ambienceAssetsDir) throw new HttpDomainError(503, '环境声素材目录未配置。')
      try {
        return await readFile(join(ambienceAssetsDir, `wind_${biome}.wav`))
      } catch {
        throw new HttpDomainError(404, '未找到所选环境声素材。')
      }
    },
    async list() {
      const { defaultId, entries } = await readCatalog()
      return { defaultId, presets: [...entries.values()].map(entry => entry.identity) }
    },
    async resolve(id?: unknown, revision?: unknown, zone: unknown = 'overview', theme: unknown = 'light',
      override: Record<string, unknown> = {}) {
      if ((zone !== 'overview' && zone !== 'detail') || (theme !== 'light' && theme !== 'dark')) {
        throw new HttpDomainError(400, '环境验证的灯光区域或主题无效。')
      }
      const { defaultId, entries } = await readCatalog()
      const selected = id ?? defaultId
      const entry = typeof selected === 'string' ? entries.get(selected) : undefined
      if (!entry) throw new HttpDomainError(400, '找不到所选环境预设，请刷新列表。')
      if (revision !== undefined && entry.identity.revision !== revision) {
        throw new HttpDomainError(409, '环境预设修订已变更，请刷新列表。')
      }
      const view = { zone, theme } as SceneEnvironmentView
      const preset = resolvePreset(entry.config, view, override)
      if (preset.ambience && !ambienceAssetsDir) throw new HttpDomainError(503, '当前环境启用了音效，请配置环境声素材目录。')
      return { ...preset, identity: entry.identity, view }
    },
  }
}

interface EnvironmentConfig {
  catalogFile?: string
  stateFile?: string
  storageConfigFile?: string
  environmentBindingsFile?: string
  formalCatalogFile?: string
  editableCatalogFile?: string
  shadowComparison?: boolean
  fogComparison?: boolean
  skyComparison?: boolean
  appearanceComparison?: boolean
  ambienceAssetsDir?: string
  ambienceComparison?: boolean
  cloudComparison?: boolean
  sunTintComparison?: boolean
}

export async function apply(ctx: Context, config: EnvironmentConfig = {}) {
  if (ctx.get(environmentService, false)) throw new Error('环境预设插件已在当前作用域装配，请勿重复挂载。')
  const seed = config.catalogFile ?? fileURLToPath(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url))
  const stateFile = config.stateFile ?? (config.editableCatalogFile ? config.editableCatalogFile + '.sqlite'
    : join(process.env.DSH_HOME ?? join(homedir(), '.local/state/dsh-tunnel-view'), 'environment.sqlite'))
  const store = await openEnvironmentStore({ ...config, stateFile, root: ctx.root }, () => loadCatalog(seed, config.editableCatalogFile))
  try {
    ctx.effect(() => store.close)
  } catch (error) {
    await store.close()
    throw error
  }
  if (ctx.get(environmentService, false)) throw new Error('环境预设插件已在当前作用域装配，请勿重复挂载。')
  const provider = service(ctx, store, config)
  ctx.provide(environmentService, provider)
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'environment', reloadMode: 'hot-update', broadcastChannel: 'tunnel-environment',
    async resolveForLayout(ids, context) {
      const snapshot = await provider.readFormalSnapshot()
      const bindings = new Map(snapshot.bindings.map(row => [row.id, row]))
      const containers = context?.containers ?? new Map((await ctx.get(formalContainerDirectoryService, false)?.listContainers() ?? []).map(row => [row.id, row]))
      const entries = await Promise.all(ids.map(async id => {
        const binding = bindings.get(id)
        const container = containers.get(id)
        if (!container || !binding?.enabled || binding.generation !== container.generation) return [id, {}]
        try {
          const data = await provider.resolve(binding.presetId, undefined, formalLightingZone(container.templateKind))
          return [id, { data, baseline: { ...data, environmentPreset: data.identity, environmentView: data.view } }]
        } catch (error) {
          return [id, { issues: [{ message: error instanceof HttpDomainError ? error.message : '无法应用绑定的环境预设。' }] }]
        }
      }))
      return { byContainer: Object.fromEntries(entries) }
    },
  }))
  await ctx.inject(['webServer'], scope => registerEnvironmentPresetAdmin(scope)).await()
}
