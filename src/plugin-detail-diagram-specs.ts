import { detailDiagram, type DiagramNode } from './plugin-detail-diagram.js'

interface DraftNode {
  id: string
  name: string
  subtitle: string
  description: string
  /** 真实代码位置 `路径#标识符`，由单测逐字核对。 */
  source?: string
  status?: 'online' | 'offline'
  /** 可选依赖虚线。 */
  dashed?: boolean
}

interface Column {
  title: string
  nodes: readonly DraftNode[]
  /** 节点 ID 前缀，用于生成 e2e 断言所需的稳定 ID。 */
  idPrefix: string
}

type Link = readonly [from: string, to: string, dashed?: boolean]

const columnX = [16, 292, 556]
const columnWidth = [242, 230, 252]
const nodeStep = 65

/** 三列泳道：每列自上而下是处理步骤，跨列箭头由共用构造器自动绕行。 */
function layout(columns: readonly Column[], links: readonly Link[]): string {
  const positions = new Map<string, { x: number; y: number; prefix: string }>()
  const nodes: DiagramNode[] = []
  columns.forEach((column, columnIndex) => {
    column.nodes.forEach((draft, row) => {
      const x = columnX[columnIndex]
      const y = 61 + row * nodeStep
      const id = `${column.idPrefix}:${draft.id}`
      nodes.push({ ...draft, id, bounds: [x + 18, y, columnWidth[columnIndex] - 36, 48],
        status: draft.status ?? '处理步骤' })
      positions.set(draft.id, { x, y, prefix: column.idPrefix })
    })
  })
  const qualified = (draftId: string) => `${positions.get(draftId)!.prefix}:${draftId}`
  const edges = links.map(([from, to, dashed]) => {
    const source = positions.get(from)
    const target = positions.get(to)
    if (!source || !target) throw new Error(`插件详情图连线端点缺失：${from} → ${to}`)
    if (source.x !== target.x) return { from: qualified(from), to: qualified(to), dashed }
    const center = source.x + 18 + (columnWidth[columnX.indexOf(source.x)] - 36) / 2
    return { from: qualified(from), to: qualified(to), dashed,
      path: `M${center} ${source.y + 48} V${target.y}` }
  })
  return detailDiagram('architecture', {
    height: 72 + nodeStep * Math.max(...columns.map(column => column.nodes.length)),
    groups: columns.map((column, index) =>
      [column.title, [columnX[index], 16, columnWidth[index], 40 + nodeStep * column.nodes.length]] as const),
    nodes,
    edges,
  })
}

const architectures: Record<string, () => string> = {
  'device-linkage': () => layout([
    { title: '装配', idPrefix: '装配', nodes: [{ id: '装配', name: '入口', subtitle: 'dsh-tunnel-view/device-linkage', description: 'dsh-tunnel-view/device-linkage', source: 'src/device-linkage-plugin.ts#apply' }] },
    { title: '领域', idPrefix: '领域', nodes: [{ id: '领域', name: '处理', subtitle: '命令关联与执行回执', description: '命令关联与执行回执', source: 'src/device-linkage/commands.ts#commandBook' }] },
    { title: '存储', idPrefix: '存储', nodes: [{ id: '存储', name: '修订表', subtitle: '独立 SQLite / PostgreSQL', description: '独立 SQLite / PostgreSQL', source: 'src/revision-table.ts#openRevisionTables' }] },
  ], [['装配', '领域'], ['装配', '存储']]),
  'data-sources': () => layout([
    { title: '装配', idPrefix: '装配', nodes: [{ id: '装配', name: '入口', subtitle: 'dsh-tunnel-view/data-sources', description: 'dsh-tunnel-view/data-sources', source: 'src/data-sources-plugin.ts#apply' }] },
    { title: '领域', idPrefix: '领域', nodes: [{ id: '领域', name: '处理', subtitle: '物理源目录与会话', description: '物理源目录与会话', source: 'src/data-sources/store.ts#sourceStore' }] },
    { title: '存储', idPrefix: '存储', nodes: [{ id: '存储', name: '修订表', subtitle: '独立 SQLite / PostgreSQL', description: '独立 SQLite / PostgreSQL', source: 'src/data-sources/store.ts#sourceStore' }] },
  ], [['装配', '领域'], ['装配', '存储']]),
  'device-gateway': () => layout([
    { title: '装配', idPrefix: '装配', nodes: [{ id: '装配', name: '入口', subtitle: 'dsh-tunnel-view/device-gateway', description: 'dsh-tunnel-view/device-gateway', source: 'src/device-gateway-plugin.ts#apply' }] },
    { title: '领域', idPrefix: '领域', nodes: [{ id: '领域', name: '处理', subtitle: '网关事件流与重连', description: '网关事件流与重连', source: 'src/device-gateway-plugin.ts#consumeEvents' }] },
    { title: '存储', idPrefix: '存储', nodes: [{ id: '存储', name: '修订表', subtitle: '独立 SQLite / PostgreSQL', description: '独立 SQLite / PostgreSQL', source: 'src/revision-table.ts#openRevisionTables' }] },
  ], [['装配', '领域'], ['装配', '存储']]),
  'device-simulator': () => layout([
    { title: '装配', idPrefix: '装配', nodes: [{ id: '装配', name: '入口', subtitle: 'dsh-tunnel-view/device-simulator', description: 'dsh-tunnel-view/device-simulator', source: 'src/device-simulator-plugin.ts#apply' }] },
    { title: '领域', idPrefix: '领域', nodes: [{ id: '领域', name: '处理', subtitle: '点位模拟与控制', description: '点位模拟与控制', source: 'src/device-simulator-engine.ts#SimulatedDeviceAdapter' }] },
    { title: '存储', idPrefix: '存储', nodes: [{ id: '存储', name: '修订表', subtitle: '独立 SQLite / PostgreSQL', description: '独立 SQLite / PostgreSQL', source: 'src/revision-table.ts#openRevisionTables' }] },
  ], [['装配', '领域'], ['装配', '存储']]),
  assets: () => layout([
    {
      title: '入口与存储',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/assets', description: '声明 webServer 必需依赖，装配资产目录、工程对象与业务实例能力。', source: 'src/management-plugin.ts#apply', status: 'online' },
        { id: 'register-management', name: '路由装配', subtitle: 'registerManagement', description: '按资源前缀注册元模型、模型、空间、工程对象与业务实例接口。', source: 'src/management/index.ts#registerManagement' },
        { id: 'catalog-store', name: '资产目录存储', subtitle: 'openCatalog', description: '读写 management.dataDir 下的目录、模型版本、Mesh 与空间摆放。', source: 'src/management/store.ts#openCatalog' },
        { id: 'business-store', name: '业务实例存储', subtitle: 'openBusinessStore', description: '本地定型记录与业务实例的读写，PostgreSQL 模式下改走独立表。', source: 'src/management/business-store.ts#openBusinessStore' },
      ],
    },
    {
      title: '领域服务',
      idPrefix: 'service',
      nodes: [
        { id: 'scene-assets', name: '场景资产服务', subtitle: 'tunnelSceneAssets', description: '发布资产目录版本、空间祖先、锚点与资源定位，供大屏和交互插件读取。', source: 'src/management/scene-assets.ts#sceneAssets' },
        { id: 'engineering-objects', name: '工程对象服务', subtitle: 'tunnelEngineeringObjects', description: '从资产目录派生工程层级、摆放成员与归属查询。', source: 'src/management/engineering-objects.ts#engineeringObjects' },
        { id: 'engineering-business', name: '业务实例服务', subtitle: 'tunnelEngineeringBusiness', description: '维护业务实例、类型绑定与变更通知，供受保护事件流订阅。', source: 'src/management/engineering-business.ts#engineeringBusiness' },
        { id: 'dictionaries', name: '字典订阅', subtitle: 'tunnelDictionaries', description: '订阅字典条目变更，将启用的类型同步为业务对象类型候选。', source: 'src/dictionaries-contract.ts#tunnelDictionaries' },
      ],
    },
    {
      title: '资源前缀 API 与管理页面',
      idPrefix: 'api',
      nodes: [
        { id: 'api-meta', name: '元模型 API', subtitle: '/twin/api/meta-models', description: '读取与维护元模型及模型标签，对应 /twin/meta-models 管理页。', source: 'src/management/meta-models.ts#metaRequest' },
        { id: 'api-models', name: '模型 API', subtitle: '/twin/api/models', description: '模型版本、Mesh 与资源文件读取，对应 /twin/models 管理页。', source: 'src/management/models.ts#modelRequest' },
        { id: 'api-spaces', name: '空间 API', subtitle: '/twin/api/spaces', description: '空间与标签查询，支撑装配管理页的层级选择。', source: 'src/management/spaces.ts#spatialRequest' },
        { id: 'api-engineering', name: '工程对象 API', subtitle: '/twin/api/engineering-objects', description: '工程归属与 Assembly 成员读写，对应 /twin/assembly-management。', source: 'src/management/engineering-objects.ts#engineeringObjectRequest' },
        { id: 'api-business', name: '业务实例 API', subtitle: '/twin/api/business-objects', description: '业务实例查询、定型、绑定与 /events 变更流。', source: 'src/engineering-objects-contract.ts#engineeringBusinessPath' },
      ],
    },
  ], [
    ['apply', 'register-management'], ['register-management', 'catalog-store'], ['register-management', 'business-store'],
    ['catalog-store', 'scene-assets'], ['scene-assets', 'engineering-objects'], ['business-store', 'engineering-business'],
    ['dictionaries', 'engineering-business'], ['register-management', 'api-meta'], ['api-meta', 'api-models'],
    ['api-models', 'api-spaces'], ['api-spaces', 'api-engineering'], ['engineering-business', 'api-business'],
  ]),

  'formal-scene': () => layout([
    {
      title: '入口与目录',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/formal-scene', description: '声明 webServer 与 tunnelSceneAssets 必需依赖，装配大屏、绑定与会话工具。', source: 'src/formal-scene-plugin.ts#apply' },
        { id: 'catalog', name: '目录加载', subtitle: 'loadFormalCatalog', description: '读取配置目录或随包夹具，得到容器与视口定义。', source: 'src/formal-scene-directory.ts#loadFormalCatalog' },
        { id: 'containers', name: '容器目录', subtitle: 'environmentContainers', description: '把目录转换为正式容器清单，供图像调整与交互插件只读发现。', source: 'src/formal-scene-directory.ts#environmentContainers' },
        { id: 'register-formal', name: '大屏装配', subtitle: 'registerFormalScene', description: '按容器槽位加载视口，处理全线大屏与作业三屏的读取请求。', source: 'src/formal-scene.ts#registerFormalScene' },
      ],
    },
    {
      title: '服务与会话能力',
      idPrefix: 'service',
      nodes: [
        { id: 'bindings', name: '环境绑定服务', subtitle: 'tunnelFormalEnvironmentBindings', description: '持久化容器到环境预设的绑定，读取时合并目录与绑定结果。', source: 'src/scene-environment-bindings.ts#formalEnvironmentBindings' },
        { id: 'directory', name: '容器只读服务', subtitle: 'tunnelFormalContainerDirectory', description: '发布只读容器目录，避免消费方直接依赖正式场景实现。', source: 'src/formal-scene-contract.ts#formalContainerDirectoryService' },
        { id: 'dialogue', name: '会话能力登记', subtitle: 'tunnelDialogueCapabilities', description: '向会话工作台登记正式场景作用域与依赖工具。', source: 'src/formal-dialogue-capabilities.ts#registerFormalDialogueCapabilities' },
        { id: 'clients', name: '视口客户端', subtitle: 'registerViewportClients', description: '维护大屏视口客户端长连接与槽位归属。', source: 'src/formal-viewport-clients.ts#registerViewportClients' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page-containers', name: '容器管理页', subtitle: '/twin/scene-containers', description: '配置正式容器的槽位与视口。', source: 'src/admin-pages.ts#scene-containers.html' },
        { id: 'api-formal', name: '大屏接口', subtitle: '/twin/api/formal-scene', description: '读取大屏布局，并按容器提交空间绑定。', source: 'src/formal-scene.ts#/twin/api/formal-scene' },
        { id: 'api-client', name: '客户端接口', subtitle: '/twin/api/formal-scene/client', description: '查询视口客户端的连接状态。', source: 'src/formal-viewport-clients.ts#clientUrl' },
        { id: 'api-presets', name: '预设接口', subtitle: '/twin/api/formal-scene/environment-presets', description: '从环境服务读取原始预设清单。', source: 'src/formal-scene-plugin.ts#/twin/api/formal-scene/environment-presets' },
        { id: 'tool-assembly', name: '装配工具', subtitle: 'tw_assembly_view', description: '会话中查看容器装配结果的工具入口。', source: 'src/formal-scene-tools.ts#tw_assembly_view' },
      ],
    },
  ], [
    ['apply', 'catalog'], ['catalog', 'containers'], ['containers', 'directory'], ['register-formal', 'bindings'],
    ['apply', 'register-formal'], ['register-formal', 'dialogue'], ['dialogue', 'tool-assembly'],
    ['register-formal', 'clients'], ['containers', 'page-containers'], ['register-formal', 'api-formal'],
    ['clients', 'api-client'], ['bindings', 'api-presets'],
  ]),

  environment: () => layout([
    {
      title: '装配入口',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/environment', description: '提供环境解析服务，webServer 在线时登记管理 API 与面板。', source: 'src/scene-environment-plugin.ts#apply' },
        { id: 'service', name: '环境服务', subtitle: 'tunnelSceneEnvironment', description: '按实例配置提供灯光、阴影、雾、天空、风场与环境声预设。', source: 'src/scene-environment-contract.ts#environmentService' },
        { id: 'load-catalog', name: '预设加载', subtitle: 'loadCatalog', description: '读取并校验完整环境预设清单。', source: 'src/scene-environment-plugin.ts#loadCatalog' },
        { id: 'resolve-preset', name: '预设解析', subtitle: 'resolvePreset', description: '按容器选择生效预设并解析引用。', source: 'src/scene-environment-plugin.ts#resolvePreset' },
      ],
    },
    {
      title: '预设读写与引用守卫',
      idPrefix: 'guard',
      nodes: [
        { id: 'store', name: '环境实例库', subtitle: 'openEnvironmentStore', description: '事务保存预设及正式容器引用。', source: 'src/environment-store.ts#openEnvironmentStore' },
        { id: 'list-originals', name: '预设清单', subtitle: 'listOriginals', description: '列出原始预设，供环境编辑与管理页读取。', source: 'src/scene-environment-plugin.ts#listOriginals' },
        { id: 'save-original', name: '保存预设', subtitle: 'saveOriginal', description: '写入修改后的环境预设。', source: 'src/scene-environment-plugin.ts#saveOriginal' },
        { id: 'delete-original', name: '删除守卫', subtitle: 'deleteOriginal', description: '删除前检查反向引用，避免留下失效绑定。', source: 'src/scene-environment-plugin.ts#deleteOriginal' },
        { id: 'references', name: '反向引用', subtitle: 'registerReferenceProvider', description: '消费方登记引用来源，环境服务据此列出与校验引用。', source: 'src/scene-environment-plugin.ts#registerReferenceProvider' },
        { id: 'audio', name: '环境声', subtitle: 'readAudio', description: '按预设读取受保护的环境声资源。', source: 'src/scene-environment-plugin.ts#readAudio' },
      ],
    },
    {
      title: '消费方与配置面板',
      idPrefix: 'api',
      nodes: [
        { id: 'formal', name: '正式场景', subtitle: 'tunnelSceneEnvironment', description: '迁移历史绑定，读取生效实例。', source: 'src/formal-scene-plugin.ts#environmentService' },
        { id: 'verification', name: '场景验证', subtitle: 'tunnelSceneEnvironment', description: '对比环境预设与验收基线。', source: 'src/scene-verification.ts#environmentService' },
        { id: 'admin', name: '插件配置面板', subtitle: 'registerEnvironmentPresetAdmin', description: '旧地址跳转插件配置页，管理接口由环境插件提供。', source: 'src/environment-preset-admin.ts#registerEnvironmentPresetAdmin' },
        { id: 'binding', name: '预设绑定', subtitle: 'saveBinding', description: '保存容器到预设的绑定关系。', source: 'src/scene-environment-plugin.ts#saveBinding' },
      ],
    },
  ], [
    ['apply', 'service'], ['service', 'load-catalog'], ['load-catalog', 'resolve-preset'],
    ['store', 'list-originals'], ['resolve-preset', 'list-originals'], ['list-originals', 'save-original'], ['save-original', 'delete-original'],
    ['delete-original', 'references'], ['references', 'audio'], ['audio', 'binding'],
    ['service', 'formal'], ['formal', 'verification'], ['binding', 'admin'],
  ]),

  core: () => layout([
    {
      title: '入口与线路快照',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view', description: '声明 webServer 必需依赖，装配工作台壳层与线路域，再挂载旧组合。', source: 'src/index.ts#apply' },
        { id: 'shell', name: '工作台壳层', subtitle: 'tunnelWorkspaceShell', description: '管理菜单与页面分组。', source: 'src/workspace-shell.ts#ensureWorkspaceShell' },
        { id: 'snapshot', name: '线路快照', subtitle: 'tunnelLineSnapshots', description: '加载外部线路快照，供桩号与线性查询复用。', source: 'src/line-snapshot.ts#loadLineSnapshots' },
        { id: 'legacy', name: '旧组合挂载', subtitle: 'mountLegacyBundle', description: '按 Profile 挂载资产、正式场景与验证。', source: 'src/legacy-bundle-plugin.ts#mountLegacyBundle' },
      ],
    },
    {
      title: '线路领域规则',
      idPrefix: 'domain',
      nodes: [
        { id: 'spans', name: '线性投影', subtitle: 'projectLinearSpans', description: '把线路快照转换为可查询的线性区间。', source: 'src/linear-span.ts#projectLinearSpans' },
        { id: 'mileage', name: '分段里程', subtitle: 'deriveSegmentMileage', description: '按标定轴计算分段里程与区间汇总。', source: 'src/mileage.ts#deriveSegmentMileage' },
        { id: 'diagnostics', name: '里程诊断', subtitle: 'buildMileageDiagnostics', description: '输出里程校验诊断结果。', source: 'src/mileage.ts#buildMileageDiagnostics' },
        { id: 'chainage', name: '桩号查询', subtitle: 'lookupChainage', description: '按线路与里程定位桩号文本。', source: 'src/chainage.ts#lookupChainage' },
      ],
    },
    {
      title: '页面与查询接口',
      idPrefix: 'api',
      nodes: [
        { id: 'query', name: '线路查询页', subtitle: '/twin/line-query', description: '展示线路列表、桩号与区段详情。', source: 'web/line-query.js#showDetail' },
        { id: 'segment', name: '区段布局页', subtitle: '/twin/segment-layout', description: '按缩放区间展示区段布局。', source: 'web/segment-layout.js#renderRows' },
        { id: 'mileage-page', name: '标定页', subtitle: '/twin/mileage-calibration', description: '维护里程标定轴。', source: 'web/mileage-calibration.js#showCalibration' },
        { id: 'diagnostics-page', name: '诊断页', subtitle: '/twin/line-diagnostics', description: '查看线路与桩号诊断。', source: 'web/line-diagnostics.js#showDiagnostics' },
        { id: 'paths', name: '查询接口', subtitle: '/twin/api/lines', description: '线路、线性区间、桩号、区段、标定、参考点与弯曲配置七类只读接口。', source: 'src/linear-span-query.ts#queryPaths' },
      ],
    },
  ], [
    ['apply', 'shell'], ['shell', 'snapshot'], ['apply', 'legacy'], ['snapshot', 'spans'],
    ['spans', 'mileage'], ['mileage', 'diagnostics'], ['spans', 'chainage'],
    ['chainage', 'query'], ['mileage', 'segment'], ['diagnostics', 'mileage-page'],
    ['diagnostics', 'diagnostics-page'], ['chainage', 'paths', true],
  ]),

  'legacy-bundle': () => layout([
    {
      title: '组合入口',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/legacy-bundle', description: '声明 webServer 必需依赖，按旧 Profile 装配子插件。', source: 'src/legacy-bundle-plugin.ts#apply' },
        { id: 'mount', name: '旧组合装配', subtitle: 'mountLegacyBundle', description: '依次挂载资产、正式场景与场景验证。', source: 'src/legacy-bundle-plugin.ts#mountLegacyBundle' },
        { id: 'assets', name: '资产子插件', subtitle: 'dsh-tunnel-assets', description: '按 modules.assets 配置装配资产与空间管理。', source: 'src/management-plugin.ts#apply' },
        { id: 'formal', name: '场景子插件', subtitle: 'dsh-tunnel-formal-scene', description: '在资产在线时装配合式大屏。', source: 'src/formal-scene-plugin.ts#apply' },
        { id: 'verification', name: '验证子插件', subtitle: 'dsh-tunnel-scene-verification', description: '按 sceneVerification 与 sceneStage 配置装配验证能力。', source: 'src/scene-verification-plugin.ts#apply' },
      ],
    },
    {
      title: '环境预设引用与保护',
      idPrefix: 'guard',
      nodes: [
        { id: 'environment', name: '环境服务引用', subtitle: 'tunnelSceneEnvironment', description: '兼容停用验证容器的引用检查。', source: 'src/scene-environment-contract.ts#environmentService' },
        { id: 'references', name: '引用登记', subtitle: 'registerReferenceProvider', description: '把旧组合持有的预设登记为反向引用来源。', source: 'src/legacy-bundle-plugin.ts#registerReferenceProvider' },
        { id: 'catalog', name: '目录加载', subtitle: 'loadFormalCatalog', description: '读取正式容器目录供场景子插件使用。', source: 'src/formal-scene-directory.ts#loadFormalCatalog' },
        { id: 'shell', name: '互斥检查', subtitle: 'claimAssembly', description: '通过根作用域登记阻止重复装配。', source: 'src/legacy-bundle-plugin.ts#claimAssembly' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '场景容器页', subtitle: 'registerAdminPages', description: '正式场景子插件提供容器页。', source: 'src/formal-scene-plugin.ts#registerAdminPages' },
        { id: 'api', name: '离线验证引用', subtitle: 'loadStageCatalog', description: '读取停用验证容器的引用。', source: 'src/legacy-bundle-plugin.ts#loadStageCatalog' },
        { id: 'audio', name: '环境声接口', subtitle: 'ambient-audio', description: '读取环境声资源。', source: 'src/scene-environment-audio.ts#registerSceneEnvironmentAudio' },
      ],
    },
  ], [
    ['apply', 'mount'], ['mount', 'assets'], ['assets', 'formal'], ['formal', 'verification'],
    ['mount', 'catalog'], ['catalog', 'references'], ['environment', 'references'],
    ['apply', 'shell'], ['references', 'page'], ['page', 'api'], ['api', 'audio'],
  ]),

  'scene-verification': () => layout([
    {
      title: '装配与舞台',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/scene-verification', description: '声明 webServer 必需依赖，装配舞台目录与验证接口。', source: 'src/scene-verification-plugin.ts#apply' },
        { id: 'stage', name: '舞台装配', subtitle: 'registerSceneStage', description: '注册场景舞台接口与舞台服务。', source: 'src/scene-stage.ts#registerSceneStage' },
        { id: 'catalog', name: '目录校验', subtitle: 'checkedCatalog', description: '校验舞台目录并选择生效舞台。', source: 'src/scene-stage-catalog.ts#checkedCatalog' },
        { id: 'selection', name: '舞台选择', subtitle: 'stageSelection', description: '按配置定位生效舞台实例。', source: 'src/scene-stage-catalog.ts#stageSelection' },
      ],
    },
    {
      title: '验证流程',
      idPrefix: 'flow',
      nodes: [
        { id: 'register', name: '验证装配', subtitle: 'registerSceneVerification', description: '注册验证运行、事件与环境回执接口。', source: 'src/scene-verification.ts#registerSceneVerification' },
        { id: 'steps', name: '四步校验', subtitle: 'steps', description: '布局就绪、模型挂载、请求聚焦与聚焦落位依次推进。', source: 'src/scene-verification.ts#steps' },
        { id: 'run', name: '运行记录', subtitle: 'createRun', description: '创建一次验证运行并保存事件回执。', source: 'src/scene-verification.ts#createRun' },
        { id: 'events', name: '事件解析', subtitle: 'parseEvent', description: '解析大屏上报的焦点事件并入运行记录。', source: 'src/scene-verification.ts#parseEvent' },
        { id: 'environment', name: '环境服务', subtitle: 'environmentService', description: '读取环境预设作为验收对照。', source: 'src/scene-verification.ts#environmentService' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'stage-page', name: '舞台大屏', subtitle: '/twin/scene-stage', description: '展示舞台目录与选中实例。', source: 'src/scene-stage.ts#registerSceneStage' },
        { id: 'verification-page', name: '验证大屏', subtitle: '/twin/scene-verification', description: '驱动四步校验并查看结果。', source: 'src/admin-pages.ts#/twin/scene-verification' },
        { id: 'runs', name: '运行接口', subtitle: '/twin/api/scene-verification/', description: '运行、事件、环境回执、来源与预设读取接口。', source: 'src/scene-verification.ts#/twin/api/scene-verification/' },
        { id: 'stage-api', name: '舞台接口', subtitle: '/twin/api/scene-stage', description: '舞台实例读取与保存。', source: 'src/scene-stage.ts#saveEnvironment' },
      ],
    },
  ], [
    ['apply', 'stage'], ['stage', 'catalog'], ['catalog', 'selection'],
    ['apply', 'register'], ['register', 'steps'], ['steps', 'run'], ['run', 'events'],
    ['environment', 'steps'], ['selection', 'stage-page'], ['run', 'verification-page'],
    ['register', 'runs'], ['stage', 'stage-api'],
  ]),

  'image-adjustments': () => layout([
    {
      title: '装配与存储',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/image-adjustments', description: '声明 webServer 必需依赖，装配后处理设置存储与页面。', source: 'src/image-adjustments-plugin.ts#apply' },
        { id: 'directory', name: '容器目录', subtitle: 'tunnelFormalContainerDirectory', description: '实时读取正式场景容器目录。', source: 'src/formal-scene-contract.ts#formalContainerDirectoryService' },
        { id: 'store', name: '设置存储', subtitle: 'image_adjustment_instances', description: '插件独立表保存画质实例和容器引用。', source: 'src/image-adjustments-store.ts#openImageAdjustmentsStore' },
        { id: 'service', name: '只读服务', subtitle: 'tunnelImageAdjustments', description: '向正式场景发布按容器读取的设置快照。', source: 'src/image-adjustments-contract.ts#ImageAdjustmentsService' },
      ],
    },
    {
      title: '读写与校验',
      idPrefix: 'guard',
      nodes: [
        { id: 'read', name: '读取设置', subtitle: 'read', description: '按容器读取 SMAA 与 Bloom 开关。', source: 'src/image-adjustments-plugin.ts#read' },
        { id: 'save', name: '保存设置', subtitle: 'save', description: '提交时校验记录修订号，冲突返回 409。', source: 'src/plugin-instance-store.ts#saveInstance' },
        { id: 'origin', name: '同源校验', subtitle: 'allowOrigin', description: '写入接口只接受同源请求。', source: 'src/web-resource.ts#allowOrigin' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '设置页面', subtitle: '场景容器 → 图像调整', description: '启用或切换绑定的画质实例。', source: 'web/image-adjustments/container-panel.js#mountContainerConfigPanel' },
        { id: 'api', name: '设置接口', subtitle: '/twin/api/image-adjustments', description: '读取生效快照，通过子路由管理实例与绑定。', source: 'src/image-adjustments-contract.ts#imageAdjustmentsPath' },
        { id: 'formal', name: '正式场景', subtitle: 'tunnelSceneSlotContributors', description: '正式场景合并每格的画质贡献，渲染端原地更新后处理。', source: 'src/formal-scene.ts#resolveSceneSlotContributors' },
      ],
    },
  ], [
    ['apply', 'directory'], ['directory', 'store'], ['store', 'service'],
    ['service', 'read'], ['read', 'save'], ['save', 'origin'],
    ['apply', 'page'], ['page', 'api'], ['api', 'save'], ['service', 'formal'],
  ]),

  terrain: () => layout([
    {
      title: '装配与仓储', idPrefix: 'host', nodes: [
        { id: 'apply', name: '地形插件', subtitle: '独立启停', description: '提供地形只读服务并登记四页签详情。', source: 'src/terrain-plugin.ts#apply' },
        { id: 'directory', name: '正式容器目录', subtitle: '实时目录服务', description: '通过实时目录读取容器并核对绑定目标。', source: 'src/terrain-plugin.ts#directory' },
        { id: 'store', name: '地形仓储', subtitle: '远端或本地', description: '四张表保存模型、版本、逻辑实例和容器绑定。', source: 'src/terrain-storage.ts#connectTerrainStorage' },
      ],
    },
    {
      title: '版本与绑定', idPrefix: 'model', nodes: [
        { id: 'upload', name: '两阶段上传', subtitle: '一次性令牌 · SHA-256', description: '预留版本后流式校验并发布，更新当前版本。', source: 'src/terrain-store.ts#upload' },
        { id: 'inspect', name: '共享 GLB 解析', subtitle: 'primitive 与包围盒', description: '检查外链并提取各网格的逐面标识。', source: 'src/glb-inspect.ts#inspectGlbStream' },
        { id: 'instance', name: '地形逻辑实例', subtitle: '模型、位姿与弯曲', description: '多个容器可共享具名实例。', source: 'src/terrain-store.ts#updateInstance' },
        { id: 'binding', name: '解析容器绑定', subtitle: '模型、位姿与弯曲', description: '通过绑定和当前版本解析容器地形。', source: 'src/terrain-store.ts#resolveForContainer' },
      ],
    },
    {
      title: '页面与接口', idPrefix: 'api', nodes: [
        { id: 'panel', name: '地形配置面板', subtitle: '插件管理 → 插件配置项', description: '上传模型、切换版本、维护逻辑实例并清理孤儿绑定。', source: 'web/terrain/config-panel.js#mountPluginConfigPanel' },
        { id: 'slot', name: '容器引用插槽', subtitle: '场景容器 → 地形', description: '选择实例、启用或解绑，显示只读参数。', source: 'web/terrain/container-panel.js#mountContainerConfigPanel' },
        { id: 'api', name: '受保护 API', subtitle: '/twin/api/terrain', description: '提供模型、版本、容器、诊断与流式文件接口。', source: 'src/terrain-contract.ts#terrainApiPath' },
        { id: 'bend', name: '视口扩展', subtitle: '世界原点远距弯曲', description: '地形顶点下弯和淡出，普通摆放沿世界 Y 轴平移。', source: 'web/terrain/viewport-extension.js#createTerrainViewportExtension' },
      ],
    },
  ], [
    ['apply', 'store'], ['apply', 'directory'], ['directory', 'binding'], ['store', 'upload'], ['upload', 'inspect'],
    ['store', 'instance'], ['instance', 'binding'], ['slot', 'api'], ['panel', 'api'], ['api', 'upload'], ['api', 'binding'], ['binding', 'bend'],
  ]),

  vegetation: () => layout([
    {
      title: '装配与存储',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/vegetation', description: '声明 webServer 必需依赖，装配植被快照、管理与编辑页面。', source: 'src/vegetation-plugin.ts#apply' },
        { id: 'store', name: '植被存储', subtitle: 'openVegetationStore', description: '迁移初始快照与容器，维护预设、实例及逐面绑定。', source: 'src/vegetation-store.ts#openVegetationStore' },
        { id: 'service', name: '快照服务', subtitle: 'tunnelSceneVegetation', description: '按容器代次、实例与模型版本发布生效植被绑定。', source: 'src/vegetation-contract.ts#vegetationService' },
        { id: 'renderer', name: '渲染描述', subtitle: 'vegetationRenderer', description: '通过服务发现森林渲染包并暴露模块地址。', source: 'src/vegetation-renderer.ts#vegetationRenderer' },
      ],
    },
    {
      title: '编辑与词汇',
      idPrefix: 'guard',
      nodes: [
        { id: 'management', name: '管理接口', subtitle: 'registerVegetationManagement', description: '读取、编辑与导出植被绑定。', source: 'src/vegetation-management.ts#registerVegetationManagement' },
        { id: 'write', name: '编辑写入', subtitle: 'write', description: '按目标网格写入编辑结果并校验引用。', source: 'src/vegetation-management.ts#write' },
        { id: 'vocabulary', name: '词汇表', subtitle: 'registerVegetationVocabulary', description: '提供编辑器所需的模型与词汇选项。', source: 'src/vegetation-vocabulary.ts#registerVegetationVocabulary' },
        { id: 'assets', name: '已发布模型', subtitle: '工程资产与地形', description: '从两个可选服务读取当前版本和逐面身份。地形删除时检查所有版本上的植被绑定。', source: 'src/vegetation-management.ts#published' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '配置页面', subtitle: '插件配置项', description: '共享预设与 3D 对比、实例与容器 Mesh 绑定。旧入口 302 保留查询。', source: 'src/vegetation-admin-pages.ts#/twin/vegetation-config' },
        { id: 'snapshot', name: '快照接口', subtitle: '/twin/api/vegetation', description: '按来源、模型与版本读取快照。省略来源时读取工程资产。', source: 'src/vegetation-contract.ts#vegetationPath' },
        { id: 'admin', name: '管理接口', subtitle: '/twin/api/vegetation/overview', description: '按修订写入共享预设、实例逐面绑定和容器引用。', source: 'src/vegetation-management.ts#/twin/api/vegetation/admin' },
        { id: 'formal', name: '正式场景', subtitle: 'tunnelSceneVegetation', description: '大屏按槽读取容器植被，绑定或引用预设变更时重建受影响的槽。', source: 'src/formal-scene.ts#vegetationService' },
      ],
    },
  ], [
    ['apply', 'store'], ['store', 'service'], ['service', 'renderer'],
    ['store', 'management'], ['management', 'write'], ['write', 'vocabulary'],
    ['assets', 'write'], ['apply', 'page'], ['service', 'snapshot'],
    ['management', 'admin'], ['service', 'formal'],
  ]),

  'dialogue-workbench': () => layout([
    {
      title: '装配与存储',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/dialogue-workbench', description: '声明 webServer 必需依赖，装配会话能力工作台。', source: 'src/dialogue-workbench-plugin.ts#apply' },
        { id: 'store', name: '工作台存储', subtitle: 'openWorkbenchStore', description: '按 stateFile 保存用例、运行与版本记录。', source: 'src/dialogue-workbench-store.ts#openWorkbenchStore' },
        { id: 'service', name: '工作台服务', subtitle: 'tunnelDialogueWorkbench', description: '发布用例与运行记录的读写能力。', source: 'src/dialogue-workbench-contract.ts#dialogueWorkbenchService' },
        { id: 'capabilities', name: '能力注册表', subtitle: 'tunnelDialogueCapabilities', description: '汇总各插件登记的会话能力。', source: 'src/dialogue-capability-registry.ts#ensureDialogueCapabilityRegistry' },
      ],
    },
    {
      title: '用例与回归',
      idPrefix: 'flow',
      nodes: [
        { id: 'register', name: '接口装配', subtitle: 'registerDialogueWorkbench', description: '注册能力目录、用例、套件与运行接口。', source: 'src/dialogue-workbench.ts#registerDialogueWorkbench' },
        { id: 'run', name: '用例执行', subtitle: 'runCases', description: '调用运行器执行用例并保存逐轮证据。', source: 'src/dialogue-workbench.ts#runCases' },
        { id: 'evaluate', name: '回归判定', subtitle: 'evaluateCase', description: '按输入与响应解析结果并判定回归是否通过。', source: 'src/dialogue-workbench-rules.ts#evaluateCase' },
        { id: 'differences', name: '差异比较', subtitle: 'roundDifferences', description: '比较两次运行的逐轮差异。', source: 'src/dialogue-workbench.ts#roundDifferences' },
        { id: 'objects', name: '工程对象', subtitle: 'tunnelEngineeringObjects', description: '按目标对象解析用例上下文。', source: 'src/engineering-objects-contract.ts#engineeringObjectsService' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '工作台页面', subtitle: '/twin/dialogue-workbench', description: '维护能力用例并查看运行结果。', source: 'src/admin-pages.ts#dialogueWorkbench: {' },
        { id: 'api', name: '工作台接口', subtitle: '/twin/api/dialogue-workbench', description: '能力、目标、用例、套件与运行接口。', source: 'src/dialogue-workbench-contract.ts#dialogueWorkbenchPath' },
        { id: 'formal', name: '正式场景能力', subtitle: 'formal-scene', description: '正式场景向能力注册表登记装配工具。', source: 'src/formal-dialogue-capabilities.ts#registerFormalDialogueCapabilities' },
      ],
    },
  ], [
    ['apply', 'store'], ['store', 'service'], ['service', 'capabilities'],
    ['apply', 'register'], ['register', 'run'], ['run', 'evaluate'], ['evaluate', 'differences'],
    ['objects', 'run'], ['capabilities', 'formal'], ['apply', 'page'],
    ['register', 'api'], ['service', 'api'],
  ]),

  dictionaries: () => layout([
    {
      title: '装配与存储',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/dictionaries', description: '声明 webServer 必需依赖，装配字典服务与页面。', source: 'src/dictionaries-plugin.ts#apply' },
        { id: 'register', name: '字典装配', subtitle: 'registerDictionaries', description: '注册字典接口并创建字典服务。', source: 'src/dictionaries-plugin.ts#registerDictionaries' },
        { id: 'store', name: '字典存储', subtitle: 'openDictionaryStore', description: '按配置选择本地 JSON 或 PostgreSQL 独立表。', source: 'src/dictionaries-store.ts#openDictionaryStore' },
        { id: 'service', name: '字典服务', subtitle: 'tunnelDictionaries', description: '提供字典读取、变更订阅与放置对象类型候选。', source: 'src/dictionaries-contract.ts#dictionariesService' },
      ],
    },
    {
      title: '校验与同步',
      idPrefix: 'guard',
      nodes: [
        { id: 'request', name: '接口分发', subtitle: 'request', description: '按路径与方法分发类别与条目的增删改查。', source: 'src/dictionaries-plugin.ts#request' },
        { id: 'category', name: '类别校验', subtitle: 'categoryInput', description: '校验类别输入与修订号。', source: 'src/dictionaries-plugin.ts#categoryInput' },
        { id: 'item', name: '条目校验', subtitle: 'itemInput', description: '校验字典条目输入。', source: 'src/dictionaries-plugin.ts#itemInput' },
        { id: 'database', name: '数据库配置', subtitle: 'databaseUrlOf', description: '从 storageConfigFile 读取独立数据库连接串。', source: 'src/dictionaries-plugin.ts#databaseUrlOf' },
      ],
    },
    {
      title: '页面与消费方',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '字典页面', subtitle: '/twin/dictionaries', description: '维护字典类别与条目。', source: 'src/dictionaries-contract.ts#dictionariesPage' },
        { id: 'api', name: '字典接口', subtitle: '/twin/api/dictionaries', description: '类别、条目与修订号读写接口。', source: 'src/dictionaries-contract.ts#dictionariesPath' },
        { id: 'assets', name: '资产与空间管理', subtitle: 'tunnelDictionaries', description: '订阅字典变更并同步业务对象类型候选。', source: 'src/management-plugin.ts#dictionariesService' },
      ],
    },
  ], [
    ['apply', 'register'], ['register', 'store'], ['store', 'service'],
    ['register', 'request'], ['request', 'category'], ['category', 'item'],
    ['store', 'database'], ['apply', 'page'], ['request', 'api'], ['service', 'assets'],
  ]),

  'plugin-manager': () => layout([
    {
      title: '装配与目录',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/plugin-manager', description: '声明 webServer 必需依赖，装配插件列表、详情与启停接口。', source: 'src/plugin-manager-plugin.ts#apply' },
        { id: 'shell', name: '工作台壳层', subtitle: 'tunnelWorkspaceShell', description: '注册插件管理菜单并在启停后刷新菜单。', source: 'src/workspace-shell.ts#ensureWorkspaceShell' },
        { id: 'directory', name: '插件目录', subtitle: 'pluginDirectory', description: '单一事实源：入口、层级、服务、页面与依赖声明。', source: 'src/plugin-manager-catalog.ts#pluginDirectory' },
        { id: 'runtime', name: '运行时', subtitle: 'createPluginManager', description: '读取 Cordis 快照、生成详情并执行启停与诊断清空。', source: 'src/plugin-manager-runtime.ts#createPluginManager' },
      ],
    },
    {
      title: '详情与保护',
      idPrefix: 'guard',
      nodes: [
        { id: 'registry', name: '详情登记表', subtitle: 'pluginDetailRegistryService', description: '各插件以插件 ID 登记专属详情段，卸载后自动回落。', source: 'src/plugin-detail-registry.ts#ensurePluginDetailRegistry' },
        { id: 'diagram', name: '详情图构造器', subtitle: 'detailDiagram', description: '用统一分组、节点、连线与状态字渲染两张详情图。', source: 'src/plugin-detail-diagram.ts#detailDiagram' },
        { id: 'redact', name: '配置脱敏', subtitle: 'redactConfig', description: '按敏感键、凭据和长度规则脱敏 Profile 与业务值。', source: 'src/plugin-manager-runtime.ts#redactConfig' },
        { id: 'origin', name: '同源校验', subtitle: 'allowOrigin', description: '写操作与诊断清空只接受同源请求。', source: 'src/web-resource.ts#allowOrigin' },
      ],
    },
    {
      title: '页面与接口',
      idPrefix: 'api',
      nodes: [
        { id: 'page', name: '插件管理页', subtitle: '/twin/plugins', description: '插件列表与四页签详情。', source: 'src/admin-pages.ts#pluginManager: {' },
        { id: 'api', name: '列表接口', subtitle: '/twin/api/plugins', description: '列出插件状态与依赖影响。', source: 'src/plugin-manager-plugin.ts#api' },
        { id: 'detail', name: '详情接口', subtitle: '/:id/detail', description: '返回拓扑、功能图、配置与诊断。', source: 'src/plugin-manager-plugin.ts#pluginPath' },
        { id: 'change', name: '启停接口', subtitle: '/:id/enable · /:id/disable', description: '按依赖影响确认后启停插件。', source: 'src/plugin-manager-runtime.ts#change' },
        { id: 'clear', name: '诊断清空', subtitle: '/:id/diagnostics/clear', description: '清空运行中插件的专属诊断事件。', source: 'src/plugin-manager-runtime.ts#clearDiagnostics' },
      ],
    },
  ], [
    ['apply', 'shell'], ['shell', 'directory'], ['directory', 'runtime'],
    ['runtime', 'registry'], ['registry', 'diagram'], ['runtime', 'redact'],
    ['apply', 'origin'], ['apply', 'page'], ['runtime', 'api'],
    ['api', 'detail'], ['detail', 'change'], ['detail', 'clear'],
  ]),

  'storage-profiles': () => layout([
    {
      title: '装配与目录',
      idPrefix: 'entry',
      nodes: [
        { id: 'apply', name: '装配入口', subtitle: 'dsh-tunnel-view/storage-profiles', description: '声明 webServer 依赖，提供数据源服务、顶栏徽章与配置面板。', source: 'src/storage-profiles-plugin.ts#apply', status: 'online' },
        { id: 'store', name: '数据源清单', subtitle: 'openStorageProfilesStore', description: '维护命名数据源元数据与激活指针，凭据保留在仓库外配置文件。', source: 'src/storage-profiles-store.ts#openStorageProfilesStore' },
        { id: 'override', name: '统一存储覆盖', subtitle: 'setActiveStorageOverride', description: '通过 L2 根作用域覆盖与持久化指针统一驱动所有业务插件。', source: 'src/storage-settings.ts#setActiveStorageOverride' },
        { id: 'shell', name: '顶栏环境徽章', subtitle: 'ensureWorkspaceShell', description: '在管理台顶栏展示本地库/远程库标识并支持跨标签页实时刷新。', source: 'src/workspace-shell.ts#ensureWorkspaceShell' },
      ],
    },
    {
      title: '校验、同步与热切',
      idPrefix: 'engine',
      nodes: [
        { id: 'verify', name: '单库校验', subtitle: 'verifyProfileHealth', description: '探测 PostgreSQL、tunnel_view 表清单与对象存储桶健康度。', source: 'src/storage-profiles-engine.ts#verifyProfileHealth' },
        { id: 'compare', name: '双库对账', subtitle: 'compareProfiles', description: '逐表对比行数/修订/内容摘要及对象清单（可选 SHA-256）。', source: 'src/storage-profiles-engine.ts#compareProfiles' },
        { id: 'sync', name: '双向同步引擎', subtitle: 'executeProfileSync', description: '支持远程→本地拉取与本地→远程上传，事务同步表数据并增量复制对象。', source: 'src/storage-profiles-engine.ts#executeProfileSync' },
        { id: 'topo', name: '外键拓扑排序', subtitle: 'topologicalSortTables', description: '按外键依赖确定父子表删写顺序并同步序列。', source: 'src/storage-profiles-rules.ts#topologicalSortTables' },
        { id: 'reloader', name: '业务插件热重载', subtitle: 'reloadStatefulPlugins', description: '切库或同步至当前库后热重载依赖存储的业务 Fiber，失败自动回滚。', source: 'src/storage-profiles-reloader.ts#reloadStatefulPlugins' },
      ],
    },
    {
      title: '接口与面板',
      idPrefix: 'api',
      nodes: [
        { id: 'api', name: '数据源接口', subtitle: '/twin/api/storage-profiles', description: '提供 CRUD、校验、切库、双库对账与双向同步受保护接口。', source: 'src/storage-profiles-contract.ts#storageProfilesApiPrefix' },
        { id: 'panel', name: '插件配置面板', subtitle: 'config-panel.js', description: '挂在插件管理配置页，提供脱敏管理、对账预览与双向同步操作。', source: 'src/storage-profiles-contract.ts#storageProfilesConfigModuleUrl' },
      ],
    },
  ], [
    ['apply', 'store'], ['store', 'override'], ['apply', 'shell'],
    ['apply', 'verify'], ['verify', 'compare'], ['compare', 'sync'],
    ['sync', 'topo'], ['override', 'reloader'], ['sync', 'reloader'],
    ['apply', 'api'], ['api', 'panel'],
  ]),
}

/** 按插件 ID 取专属功能架构图；未登记的插件沿用通用兜底图。 */
export function architectureOf(pluginId: string): string | undefined {
  return architectures[pluginId]?.()
}
