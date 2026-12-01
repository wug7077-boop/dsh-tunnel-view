// Both hosts consume this exact config and camera manifest. The placement seed
// and spacing come from the published red-maple binding, including its sparse fields.
const elements = ['grass', 'shrubs', 'rocks', 'fallenLimbs']
export const referenceEnvironment = {
  zone: 'detail', background: { mode: 'color', color: '#90acbf' },
  lighting: { enabled: true, ambient: { enabled: false },
    hemisphere: { enabled: true, skyColor: '#ffffff', groundColor: '#546341', intensity: 2 },
    directional: { enabled: true, color: '#fff1c2', intensity: 3, direction: [10, 25, 10], followGaze: false } },
  shadow: { canvasEnabled: false, castEnabled: false, modelReceiveShadow: false }, wind: { strength: 0, speed: 1 },
}
export const referenceTarget = [-1.2091465465983333, 117.5, -8.287670532585025]
export const referenceOffsets = { near: [0, 15, 30], mid: [0, 66, 125], far: [0, 100, 245] }
export const referenceSize = { width: 401, height: 320 }

export function previewCases(preset, vocabulary) {
  function configFor(species) {
    const cfg = structuredClone(preset.config)
    cfg.enabled = true
    Object.assign(cfg.trees, { enabled: true, species, speciesMix: [], controls: {}, lod: {},
      farCard: { ...cfg.trees.farCard, quality: 'legacy', lodMetric: 'distance' },
      outerRing: { ...cfg.trees.outerRing, enabled: false } })
    for (const key of elements) cfg[key] = { ...cfg[key], enabled: false }
    cfg.surface = { ...cfg.surface, presetId: null }
    cfg.surfaceCoordination = { ...cfg.surfaceCoordination, enabled: false }
    return cfg
  }
  const cases = vocabulary.species.map(({ key, name }) => ({
    id: key, name, kind: 'species', config: configFor(key), camera: 'near', layer: 'near',
  }))
  function example(id, kind, configure, { layer = 'near', camera = 'near', surfacePreset = null } = {}) {
    const config = configFor('redMaple')
    configure(config)
    cases.push({ id, kind, config, layer, camera, surfacePreset })
  }
  example('mixed-oak-maple', 'mixed', cfg => {
    cfg.trees.speciesMix = ['redMaple', 'whiteOak'].map(species => ({ species, controls: {}, lod: {}, weight: 1 }))
  })
  for (const key of elements) example(key, 'element', cfg => {
    cfg.trees.enabled = false
    cfg[key] = { ...cfg[key], enabled: true, density: key === 'grass' ? 0.25 : 0.035,
      scale: { min: 1.2, max: 2 }, rings: { displayRadius: 220 }, fallback: false }
  }, { layer: 'element' })
  example('far-balanced', 'far', cfg => { cfg.trees.farCard.quality = 'balanced' }, { layer: 'far', camera: 'far' })
  example('outer-standard', 'outer', cfg => {
    cfg.trees.rings = { nearRadius: 35, middleRadius: 70, farRadius: 120 }
    Object.assign(cfg.trees.outerRing, { enabled: true, quality: 'standard', startRadius: 120, endRadius: 1200,
      farFade: { ...cfg.trees.outerRing.farFade, enabled: false } })
  }, { layer: 'far', camera: 'far' })
  const shader = vocabulary.shaders.find(row => row.type === 'minimal')
  if (!shader) throw Error('缺少已迁移的极简科技材质。')
  example('surface-preset', 'surface', cfg => {
    cfg.trees.enabled = false
    cfg.surface.presetId = shader.id
  }, { layer: 'surface', surfacePreset: shader })
  example('surface-coordination', 'surface', cfg => {
    cfg.trees.enabled = false
    cfg.surfaceCoordination = { ...cfg.surfaceCoordination, enabled: true, mode: 'blend',
      mask: { ...cfg.surfaceCoordination.mask, source: 'all' },
      color: { ...cfg.surfaceCoordination.color, source: 'custom', custom: '#527741', strength: 0.8 } }
  }, { layer: 'surface' })
  const ground = { id: 'acceptance-ground', name: '地形地表', type: 'ground', config: {} }
  example('surface-ground', 'surface', cfg => {
    cfg.trees.enabled = false
    cfg.surface.presetId = ground.id
  }, { layer: 'surface', surfacePreset: ground })
  example('missing-whiteoak-normal', 'failure', cfg => { cfg.trees.species = 'whiteOak' })
  example('missing-whiteoak-albedo', 'failure', cfg => { cfg.trees.species = 'whiteOak' })
  return cases
}
