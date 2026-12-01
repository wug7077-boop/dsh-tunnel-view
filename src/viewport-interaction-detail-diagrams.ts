import { detailDiagram } from './plugin-detail-diagram.js'

function availability(online: boolean) {
  return online ? 'online' : 'offline'
}

export function viewportInteractionTopology(services: { containers: boolean; objects: boolean; assets: boolean }) {
  return detailDiagram('topology', {
    height: 412,
    groups: [
      ['L1 公共契约', [16, 16, 256, 150]],
      ['可选服务', [16, 182, 256, 214]],
      ['L3 独立插件', [315, 129, 204, 137]],
      ['持久化与消费方', [562, 105, 246, 221]],
    ],
    edges: [
      { from: 'viewport-interaction-contract', to: 'viewport-interaction', path: 'M260 77 C292 77 292 180 328 180' },
      { from: 'plugin-detail-contract', to: 'viewport-interaction', path: 'M260 131 C292 131 292 190 328 190' },
      { from: 'tunnelFormalContainerDirectory', to: 'viewport-interaction', path: 'M260 245 C290 245 294 204 328 204', dashed: true },
      { from: 'tunnelEngineeringObjects', to: 'viewport-interaction', path: 'M260 301 C292 301 293 216 328 216', dashed: true },
      { from: 'tunnelSceneAssets', to: 'viewport-interaction', path: 'M260 357 C292 357 293 229 328 229', dashed: true },
      { from: 'viewport-interaction', to: 'viewport-interaction-sqlite', path: 'M506 192 C538 192 543 171 575 171' },
      { from: 'viewport-interaction', to: 'formal-scene', path: 'M506 218 C538 218 543 265 575 265', dashed: true },
    ],
    nodes: [
      {
        id: 'viewport-interaction-contract', name: '视口交互契约', subtitle: 'viewport-interaction-contract',
        description: '定义选择颗粒度、拾取与聚焦配置、快照及遥测事件的公共类型。',
        bounds: [28, 53, 232, 48], status: '公共契约',
      },
      {
        id: 'plugin-detail-contract', name: '插件详情契约', subtitle: 'plugin-detail-contract',
        description: '注册插件详情的四个页签供通用管理页读取。',
        bounds: [28, 107, 232, 48], status: '公共契约',
      },
      {
        id: 'tunnelFormalContainerDirectory', name: '正式容器目录', subtitle: 'tunnelFormalContainerDirectory',
        description: '提供容器覆盖候选与校验。服务未就绪时使用配置的目录或随包目录。',
        bounds: [28, 221, 232, 48], status: availability(services.containers),
      },
      {
        id: 'tunnelEngineeringObjects', name: '工程对象', subtitle: 'tunnelEngineeringObjects',
        description: '提供摆放候选、工程归属和成员查询。大屏在归属不可用时回退到摆放。',
        bounds: [28, 277, 232, 48], status: availability(services.objects),
      },
      {
        id: 'tunnelSceneAssets', name: '场景资产', subtitle: 'tunnelSceneAssets',
        description: '为拾取规则提供元模型和模型候选。',
        bounds: [28, 333, 232, 48], status: availability(services.assets),
      },
      {
        id: 'viewport-interaction', name: '视口交互', subtitle: 'viewport-interaction',
        description: '独立管理拾取策略、选择颗粒度与鼠标双击聚焦，发布配置、浏览器扩展与调试接口。',
        bounds: [328, 164, 178, 79], status: 'running',
      },
      {
        id: 'viewport-interaction-sqlite', name: '独立 SQLite', subtitle: 'viewport-interaction.sqlite',
        description: '在独立 stateFile 内保存交互配置与修订号，更新时校验提交的修订。',
        bounds: [575, 146, 220, 50], status: '独立存储',
      },
      {
        id: 'formal-scene', name: '正式大屏', subtitle: 'formal-scene 动态加载扩展',
        description: services.containers
          ? '正式容器目录在线，正式大屏可从配置快照动态加载视口交互模块。'
          : '正式容器目录未就绪，当前实例暂无可检测的正式大屏消费方。',
        bounds: [575, 240, 220, 50], status: availability(services.containers),
      },
    ],
  })
}

export function viewportInteractionArchitecture() {
  return detailDiagram('architecture', {
    height: 442,
    groups: [
      ['指针与拾取', [16, 16, 242, 318]],
      ['选中颗粒度', [292, 16, 230, 318]],
      ['双击聚焦', [556, 16, 252, 318]],
      ['热更新与调试', [16, 352, 792, 74]],
    ],
    edges: [
      { from: 'pointer-gesture', to: 'curved-terrain', path: 'M143 109 V126' },
      { from: 'curved-terrain', to: 'decoration-hit', path: 'M143 174 V191' },
      { from: 'curved-terrain', to: 'skip-block', path: 'M42 150 H32 Q26 150 26 156 V274 Q26 280 32 280 H42' },
      { from: 'decoration-hit', to: 'skip-block', path: 'M143 239 V256' },
      { from: 'skip-block', to: 'placement-match', path: 'M244 280 C284 280 265 89 308 89' },
      { from: 'placement-match', to: 'segment-fallback', path: 'M335 109 V171 Q335 177 341 177 H345' },
      { from: 'placement-match', to: 'tunnel-fallback', path: 'M319 109 V259 Q319 265 325 265 H345' },
      { from: 'placement-match', to: 'double-hit-window', path: 'M506 85 C536 85 542 76 572 76' },
      { from: 'segment-fallback', to: 'double-hit-window', path: 'M506 177 C547 177 532 85 572 85' },
      { from: 'tunnel-fallback', to: 'double-hit-window', path: 'M506 265 C547 265 532 95 572 95' },
      { from: 'double-hit-window', to: 'size-rule', path: 'M682 109 V126' },
      { from: 'size-rule', to: 'near-side-lift', path: 'M682 174 V191' },
      { from: 'near-side-lift', to: 'focus-transition', path: 'M682 239 V256' },
      { from: 'broadcast-channel', to: 'skip-block', path: 'M192 389 H151 Q143 389 143 381 V304', dashed: true },
      { from: 'skip-block', to: 'tab4-highlight', path: 'M231 304 V331 Q231 339 239 339 H554 Q562 339 562 347 V365', dashed: true },
      { from: 'tunnel-fallback', to: 'tab4-highlight', path: 'M426 289 V314 Q426 322 434 322 H603 Q611 322 611 330 V365', dashed: true },
      { from: 'focus-transition', to: 'tab4-highlight', path: 'M682 304 V365', dashed: true },
    ],
    nodes: [
      {
        id: 'pointer-gesture', name: '指针与手势', subtitle: '主指针单击 · 拖动和滚轮重置',
        description: '处理主指针按下、释放与单击，拖动、取消或滚轮重置手势和配对。',
        bounds: [42, 61, 202, 48], source: 'web/viewport-extension.js#attachPicking',
      },
      {
        id: 'curved-terrain', name: '射线拾取', subtitle: '仅拾取带摆放身份的工程模型',
        description: '仅拾取带摆放身份的工程模型，按射线命中距离排序，同一摆放只保留最近的命中。',
        bounds: [42, 126, 202, 48], source: 'web/scene-viewport.js#raycast',
      },
      {
        id: 'decoration-hit', name: '装饰实例过滤', subtitle: '装饰命中直接穿透',
        description: '标记为装饰的实例直接穿透，让后续命中继续参与拾取规则。',
        bounds: [42, 191, 202, 48], source: 'src/viewport-interaction-rules.ts#pickViewportHit',
      },
      {
        id: 'skip-block', name: 'Skip / Block', subtitle: '名单命中：穿透 / 阻断',
        description: '按元模型、模型或摆放判断命中名单。Skip 继续检测后方命中，Block 停止拾取并清空选中。',
        bounds: [42, 256, 202, 48], source: 'src/viewport-interaction-rules.ts#pickViewportHit',
      },
      {
        id: 'placement-match', name: 'Placement 命中', subtitle: '保留摆放与选中目标',
        description: '以首个有效命中的摆放为基准。摆放颗粒度直接选中该实例，其他颗粒度查询相应祖先。',
        bounds: [308, 61, 198, 48], source: 'web/viewport-extension.js#resolveSelection',
      },
      {
        id: 'segment-fallback', name: 'Segment 区段', subtitle: '归属不可用时回退摆放',
        description: '读取区段祖先和成员，选中其可见摆放。待归属、成员不匹配或查询失败时回退到命中的摆放。',
        bounds: [345, 153, 161, 48], source: 'web/viewport-extension.js#resolveSelection',
      },
      {
        id: 'tunnel-fallback', name: 'Tunnel 隧道', subtitle: '归属不可用时回退摆放',
        description: '读取隧道祖先和成员，选中其可见摆放。待归属、成员不匹配或查询失败时回退到命中的摆放。',
        bounds: [345, 241, 161, 48], source: 'web/viewport-extension.js#resolveSelection',
      },
      {
        id: 'double-hit-window', name: '双击配对', subtitle: '同一选中对象 · 默认 500 ms',
        description: '在配置时间窗内连续两次成功选中同一类型和 ID 的对象后触发聚焦。默认时间窗为 500 ms。',
        bounds: [572, 61, 221, 48], source: 'web/viewport-extension.js#handleClick',
      },
      {
        id: 'size-rule', name: 'Size rule', subtitle: 'clamp(sizeFactor × r, min, max)',
        description: '根据选中摆放的包围球半径计算聚焦距离并限制在配置区间内，半径无效时使用回退距离。',
        bounds: [572, 126, 221, 48], source: 'src/viewport-interaction-rules.ts#computeFocusDistance',
      },
      {
        id: 'near-side-lift', name: '近侧抬升', subtitle: '保留进场方向 · 默认抬升 ≥ 3 m',
        description: '沿当前镜头相对目标的方向靠近，保证镜头的世界 Y 坐标高于目标至少配置的最小高度。',
        bounds: [572, 191, 221, 48], source: 'src/viewport-interaction-rules.ts#computeFocusPosition',
      },
      {
        id: 'focus-transition', name: '平滑聚焦', subtitle: '默认 200 ms · 可被操作打断',
        description: '在配置时长内平滑移向目标，拖动、滚轮或外部命令可打断。切到后台时即时落位。',
        bounds: [572, 256, 221, 48], source: 'web/viewport-extension.js#focusObject',
      },
      {
        id: 'broadcast-channel', name: 'BroadcastChannel', subtitle: 'Tab 3 保存 → 大屏刷新配置',
        description: 'Tab 3 保存成功后发送同源通知。正式大屏读取最新修订并替换交互监听器，保留画布、模型和镜头。',
        bounds: [192, 365, 235, 48], source: 'web/viewport-extension.js#watchViewportInteraction',
      },
      {
        id: 'tab4-highlight', name: 'Tab 4 调试事件', subtitle: '服务端内存环形缓冲 · 最近 200 条',
        description: '拾取过滤、选中回退、聚焦、打断及故障经同源上报写入内存环形缓冲，支持按级别筛选与清空。',
        bounds: [549, 365, 244, 48], source: 'src/viewport-interaction-plugin.ts#telemetryCapacity',
      },
    ],
  })
}
