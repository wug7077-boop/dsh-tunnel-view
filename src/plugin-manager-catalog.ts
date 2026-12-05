import { pluginDetailRegistryService } from './plugin-detail-contract.js'

interface PluginPage {
  title: string
  path: string
}

export interface PluginDefinition {
  id: string
  name: string
  entry: string
  runtimeName: string
  layer: '核心' | '业务' | '可选' | '独立渲染' | '兼容'
  summary: string
  services: string[]
  required: string[]
  optional: string[]
  pages: PluginPage[]
  api: string[]
  configuration: string
  /** 允许首次以默认配置启动，或指明应在 Profile 中先完成的装配。 */
  bootstrap: true | string
  exclusiveWith?: string
  /** 由单个宿主托管多个可独立命名的逻辑实例，容器插槽按实例 ID 纯引用；未声明即单例。 */
  multiInstance?: boolean
}

export const pluginDirectory: readonly PluginDefinition[] = [
  {
    id: 'core', name: '线路与业务组合', entry: 'dsh-tunnel-view', runtimeName: 'dsh-tunnel-view', layer: '核心',
    summary: '加载线路快照，提供桩号、段布局、里程标定与诊断，并按 Profile 装配旧组合业务。',
    services: ['tunnelLineSnapshots'], required: ['webServer'], optional: ['tunnelSceneEnvironment', 'tunnelSceneAssets'],
    pages: [
      { title: '线路与桩号查询', path: '/twin/line-query' }, { title: '段布局查看', path: '/twin/segment-layout' },
      { title: '里程标定查看', path: '/twin/mileage-calibration' }, { title: '线路诊断', path: '/twin/line-diagnostics' },
    ],
    api: ['/twin/api/lines', '/twin/api/linear-spans', '/twin/api/chainage', '/twin/api/segment-detail',
      '/twin/api/mileage-calibration', '/twin/api/mileage-config', '/twin/api/reference-point', '/twin/api/linear-bend-config'],
    configuration: 'lineSnapshotFiles / lineSnapshotFile 指定线路快照，mileageStateFile / mileageStorageConfigFile 指定里程标定双驱动存储。modules.assets、modules.formal 与验证配置决定组合装配。',
    bootstrap: '请在 Profile 中配置线路快照及组合模块后装配主插件。', exclusiveWith: 'legacy-bundle',
  },
  {
    id: 'legacy-bundle', name: '旧组合兼容', entry: 'dsh-tunnel-view/legacy-bundle',
    runtimeName: 'dsh-tunnel-view-legacy-bundle', layer: '兼容',
    summary: '兼容旧 Profile 的资产、正式场景及验证组合。线路查询由主插件提供。',
    services: [], required: ['webServer'], optional: ['tunnelSceneEnvironment', 'tunnelSceneAssets'],
    pages: [], api: [],
    configuration: '沿用 management、modules、formalScene、sceneStage 和 sceneVerification。',
    bootstrap: '请在 Profile 中明确选择旧组合，并配置需要装配的模块。', exclusiveWith: 'core',
  },
  {
    id: 'assets', name: '资产与空间管理', entry: 'dsh-tunnel-view/assets', runtimeName: 'dsh-tunnel-assets', layer: '业务',
    summary: '管理元模型、模型版本、Mesh、空间摆放、工程对象、装配归属与业务实例。',
    services: ['tunnelSceneAssets', 'tunnelEngineeringObjects', 'tunnelEngineeringBusiness'],
    required: ['webServer'], optional: ['tunnelLineSnapshots', 'tunnelDictionaries'],
    pages: [
      { title: '元模型管理', path: '/twin/meta-models' }, { title: '模型管理', path: '/twin/models' },
      { title: '空间与对象', path: '/twin/tags' }, { title: '装配管理', path: '/twin/assembly-management' },
      { title: '网格目录', path: '/twin/models#/mesh-manager' },
    ],
    api: ['/twin/api/meta-models', '/twin/api/models', '/twin/api/model-versions', '/twin/api/tags',
      '/twin/api/spaces', '/twin/api/engineering-objects', '/twin/api/business-objects', '/twin/api/assembly-groupings'],
    configuration: 'dataDir 指定数据目录，storageConfigFile 指定对象存储与数据库，spaceSeed 可初始化空间。',
    bootstrap: '请在 Profile 中指定资产数据目录，并核对主插件的 modules.assets，避免重复装配。',
  },
  {
    id: 'formal-scene', name: '正式场景', entry: 'dsh-tunnel-view/formal-scene',
    runtimeName: 'dsh-tunnel-formal-scene', layer: '业务',
    summary: '组装全线大屏、作业三屏和正式容器，提供空间与环境绑定，并向 DSH 对话注册视口操作工具。',
    services: ['tunnelFormalContainerDirectory', 'tunnelFormalEnvironmentBindings', 'tunnelDialogueCapabilities'],
    required: ['webServer', 'tunnelSceneAssets'], optional: ['tunnelTerrain', 'tunnelSceneEnvironment', 'tunnelSceneVegetation',
      'tunnelImageAdjustments', 'tunnelViewportInteraction', 'seedThreeRenderer', 'tools', 'agents', 'tunnelEngineeringObjects', 'tunnelLineSnapshots'],
    pages: [
      { title: '场景容器', path: '/twin/scene-containers' }, { title: '全线大屏', path: '/twin/scene-overview' },
      { title: '作业三屏', path: '/twin/scene-triple' },
    ],
    api: ['/twin/api/formal-scene'],
    configuration: 'catalogFile 指定正式容器目录，environmentBindingsFile 用于迁移历史环境绑定，spaceBindingsFile 用于导入空间绑定。',
    bootstrap: '请在 Profile 中装配资产与场景目录，并核对主插件的 modules.formal，避免重复装配。',
  },
  {
    id: 'scene-verification', name: '场景验证', entry: 'dsh-tunnel-view/scene-verification',
    runtimeName: 'dsh-tunnel-scene-verification', layer: '可选',
    summary: '提供单模型验证、大屏验证容器与布局，保存验证运行、视口事件和回执。',
    services: ['tunnelSceneStageCatalog'], required: ['webServer'], optional: ['tunnelSceneEnvironment'],
    pages: [{ title: '场景验证', path: '/twin/scene-verification' }, { title: '场景大屏', path: '/twin/scene-stage' }],
    api: ['/twin/api/scene-verification/', '/twin/api/scene-stage'],
    configuration: 'sceneVerification 设置 baselineFile、runsDir，sceneStage 设置 catalogFile、editableCatalogFile。',
    bootstrap: '请在 Profile 中配置场景目录、验证基线和回执目录后装配。',
  },
  {
    id: 'environment', name: '环境预设', entry: 'dsh-tunnel-view/environment', runtimeName: 'dsh-tunnel-view-environment', layer: '可选',
    summary: '管理灯光、阴影、雾、云、天空、风场和环境声，删除预设前通过反向引用守卫检查绑定。',
    services: ['tunnelSceneEnvironment'], required: [], optional: ['webServer', 'tunnelFormalContainerDirectory'],
    pages: [], api: ['/twin/api/environment-presets'],
    configuration: '首次从 editableCatalogFile、catalogFile 或随包预设导入。stateFile 与 storageConfigFile 配置独立存储。',
    bootstrap: true, multiInstance: true,
  },
  {
    id: 'image-adjustments', name: '图像调整', entry: 'dsh-tunnel-view/image-adjustments',
    runtimeName: 'dsh-tunnel-image-adjustments', multiInstance: true, layer: '可选',
    summary: '按正式场景容器保存 SMAA 抗锯齿和 Bloom 辉光设置，向视口供给只读快照。',
    services: ['tunnelImageAdjustments'], required: ['webServer'], optional: ['tunnelFormalContainerDirectory'],
    pages: [], api: ['/twin/api/image-adjustments', '/twin/api/image-adjustments/instances', '/twin/api/image-adjustments/bindings/:containerId'],
    configuration: 'storageConfigFile 指定 PostgreSQL，stateFile 指定本地 SQLite。', bootstrap: true,
  },
  {
    id: 'terrain', name: '地形', entry: 'dsh-tunnel-view/terrain', runtimeName: 'dsh-tunnel-terrain', layer: '可选',
    summary: '管理共享 GLB 版本与具名地形实例，向容器提供引用插槽，向视口提供地形与逐面信息。',
    services: ['tunnelTerrain'], required: ['webServer'], optional: ['tunnelFormalContainerDirectory'],
    pages: [], api: ['/twin/api/terrain', '/twin/terrain/assets/viewport-extension.js', '/twin/terrain/assets/config-panel.js', '/twin/terrain/assets/container-panel.js'],
    multiInstance: true, configuration: '在插件配置项管理实例、位姿和远距弯曲，在场景容器选择实例。storageConfigFile 指定远端仓储，stateFile 指定本地 SQLite 文件，maxUploadBytes 调整单文件上限。', bootstrap: true,
  },
  {
    id: 'data-sources', name: '设备数据源', entry: 'dsh-tunnel-view/data-sources', runtimeName: 'dsh-tunnel-data-sources', layer: '可选',
    summary: '统一设备源、采集会话与物理点位目录。', services: ['tunnelDataSources','tunnelDeviceDrivers'], required: ['webServer'], optional: ['tunnelDictionaries'],
    pages: [{ title: '数据源管理', path: '/twin/data-sources' }], api: ['/twin/api/data-sources', '/twin/api/physical-dictionaries'], configuration: '独立源台账与目录仓储。', bootstrap: true,
  },
  {
    id: 'device-linkage', name: '设备联动', entry: 'dsh-tunnel-view/device-linkage', runtimeName: 'dsh-tunnel-device-linkage', layer: '可选',
    summary: '动作映射、设备绑定、设备执行回执与正式场景投影。',
    services: [], required: ['webServer'], optional: ['tunnelDataSources', 'tunnelEngineeringBusiness', 'tunnelEngineeringObjects', 'tunnelSceneAssets', 'tunnelFormalContainerDirectory', 'tunnelDictionaries'],
    pages: [{ title: '设备联动', path: '/twin/device-linkage' }], api: ['/twin/api/device-runtime', '/twin/api/physical-dictionaries'], configuration: '独立设备仓储、遥测过期与命令等待时限。', bootstrap: true,
  },
  {
    id: 'device-simulator', name: '设备模拟源', entry: 'dsh-tunnel-view/device-simulator', runtimeName: 'dsh-tunnel-device-simulator', layer: '可选',
    summary: '模拟测点、网关受理与延迟设备执行回执。', services: [], required: ['webServer'], optional: ['tunnelDataSources', 'tunnelDictionaries'],
    pages: [{ title: '设备模拟台', path: '/twin/device-simulator' }], api: ['/twin/api/device-simulator', '/twin/api/physical-dictionaries'], configuration: '模拟场景、设备种子与采样周期。', bootstrap: true,
  },
  {
    id: 'device-gateway', name: '平台网关', entry: 'dsh-tunnel-view/device-gateway', runtimeName: 'dsh-tunnel-device-gateway', layer: '可选',
    summary: '通过认证的 HTTP 与 SSE 接入平台网关。', services: [], required: ['webServer'], optional: ['tunnelDataSources'],
    pages: [], api: ['/twin/api/device-gateway'], configuration: '网关地址与凭据引用。', bootstrap: true,
  },
  {
    id: 'viewport-interaction', name: '视口交互', entry: 'dsh-tunnel-view/viewport-interaction',
    runtimeName: 'dsh-tunnel-viewport-interaction', multiInstance: true, layer: '可选',
    summary: '维护正式视口的拾取策略、选中颗粒度与双击聚焦规则，并保留最近 200 条交互调试记录。',
    services: ['tunnelViewportInteraction'], required: ['webServer'],
    optional: ['tunnelFormalContainerDirectory', 'tunnelEngineeringObjects', 'tunnelSceneAssets'],
    pages: [], api: ['/twin/api/viewport-interaction', '/twin/api/viewport-interaction/instances', '/twin/api/viewport-interaction/bindings/:containerId', '/twin/viewport-interaction/assets/viewport-extension.js',
      '/twin/viewport-interaction/assets/config-panel.js'],
    configuration: 'storageConfigFile 指定 PostgreSQL，stateFile 指定本地 SQLite。', bootstrap: true,
  },
  {
    id: 'vegetation', name: '植被配置', entry: 'dsh-tunnel-view/vegetation', runtimeName: 'dsh-tunnel-vegetation', layer: '可选',
    summary: '共享植被预设，按具名实例绑定工程与地形 Mesh，由正式场景容器选择实例。',
    services: ['tunnelSceneVegetation'], required: ['webServer'], optional: ['tunnelSceneAssets', 'tunnelTerrain', 'seedThreeRenderer', 'tunnelFormalContainerDirectory'],
    pages: [], multiInstance: true,
    api: ['/twin/api/vegetation', '/twin/api/vegetation/overview', '/twin/api/vegetation/presets', '/twin/api/vegetation/instances',
      '/twin/api/vegetation/instances/:id/meshes', '/twin/api/vegetation/instances/:id/bindings/batch', '/twin/api/vegetation/containers', '/twin/api/vegetation/orphans/cleanup', '/twin/vegetation/assets/config-panel.js', '/twin/vegetation/assets/container-panel.js'],
    configuration: '插件配置项编辑预设、3D 对比和实例绑定；容器的植被插槽选择实例。snapshotFile 指定初始快照，storageConfigFile 指定 PostgreSQL 存储配置，stateFile 指定本地 SQLite 文件，acceptanceEnablePresetIds 控制验收覆盖。', bootstrap: true,
  },
  {
    id: 'dialogue-workbench', name: '会话能力工作台', entry: 'dsh-tunnel-view/dialogue-workbench',
    runtimeName: 'dsh-tunnel-dialogue-workbench', layer: '可选',
    summary: '浏览会话能力目录，管理版本化用例和回归集，记录逐轮运行证据并支持失败项复跑。',
    services: ['tunnelDialogueWorkbench', 'tunnelDialogueCapabilities'], required: ['webServer'],
    optional: ['tunnelEngineeringObjects'],
    pages: [{ title: '会话能力', path: '/twin/dialogue-workbench' }], api: ['/twin/api/dialogue-workbench'],
    configuration: 'stateFile 保存工作台记录；运行用例需配置 runnerUrl，可用 runnerTimeoutMs、profile 和 seed 限定运行器。', bootstrap: true,
  },
  {
    id: 'dictionaries', name: '数据字典', entry: 'dsh-tunnel-view/dictionaries',
    runtimeName: 'dsh-tunnel-dictionaries', layer: '可选',
    summary: '维护装配业务对象类型与物理工作台的点位词表。',
    services: ['tunnelDictionaries'], required: ['webServer'], optional: [],
    pages: [{ title: '数据字典', path: '/twin/dictionaries' }], api: ['/twin/api/dictionaries'],
    configuration: 'stateFile 指定本地 JSON 数据文件；storageConfigFile 指向含 databaseUrl 的配置时改用 PostgreSQL 独立表。',
    bootstrap: true,
  },
  {
    id: 'plugin-manager', name: '插件管理', entry: 'dsh-tunnel-view/plugin-manager',
    runtimeName: 'dsh-tunnel-plugin-manager', layer: '核心',
    summary: '查看本仓插件的 Cordis 运行状态、服务和页面，对当前 DSH 实例执行启停。',
    services: [pluginDetailRegistryService], required: ['webServer'], optional: [], pages: [{ title: '插件管理', path: '/twin/plugins' }],
    api: ['/twin/api/plugins'], configuration: '随主包默认装配，无需额外配置。',
    bootstrap: '请在 Profile 中装配插件管理。',
  },
  {
    id: 'storage-profiles', name: '数据源管理', entry: 'dsh-tunnel-view/storage-profiles',
    runtimeName: 'dsh-tunnel-storage-profiles', layer: '可选',
    summary: '管理本地与远程 PostgreSQL/MinIO 数据源，支持预检热切、顶栏环境徽章、双库对账与本地↔远程双向同步。',
    services: ['tunnelStorageProfiles'], required: ['webServer'], optional: [], pages: [],
    api: ['/twin/api/storage-profiles', '/twin/storage-profiles/assets/config-panel.js'],
    configuration: 'stateFile 指定数据源清单 JSON，pointerFile 指定激活指针文件；每个数据源仅引用仓库外 storage-config.*.json 绝对路径，凭据不经前端。',
    bootstrap: true,
  },
  {
    id: 'seedthree-renderer', name: 'SeedThree 森林渲染', entry: 'dsh-seedthree-renderer',
    runtimeName: 'dsh-seedthree-renderer', layer: '独立渲染',
    summary: '提供独立的森林渲染模块、树卡流送、材质与贴图，发布按版本定位的浏览器资源。',
    services: ['seedThreeRenderer'], required: ['webServer'], optional: [], pages: [], api: ['/seedthree/<version>/'],
    configuration: '独立 npm 包，无需插件配置。describe() 返回版本、模块地址和贴图根目录。',
    bootstrap: '首次启用前，请安装 dsh-seedthree-renderer 并在 Profile 中显式装配。',
  },
]
