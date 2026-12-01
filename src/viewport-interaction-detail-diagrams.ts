type DiagramStatus = 'running' | 'online' | 'offline' | '公共契约' | '独立存储' | '处理步骤'
const liveStatusLabels: Partial<Record<DiagramStatus, string>> = { running: '运行中', online: '在线', offline: '未就绪' }

type DiagramBounds = readonly [x: number, y: number, width: number, height: number]

interface DiagramNode {
  id: string
  name: string
  subtitle: string
  description: string
  bounds: DiagramBounds
  status?: DiagramStatus
}

function node({ id, name, subtitle, description, bounds, status = '处理步骤' }: DiagramNode) {
  const [x, y, width, height] = bounds
  const baseline = height / 2 - 3
  const liveLabel = liveStatusLabels[status]
  return `<g data-node-id="${id}" data-status="${status}" transform="translate(${x} ${y})">
    <title>${name} · ${description}</title>
    <rect width="${width}" height="${height}" rx="8"/>
    <text class="vi-diagram-name" x="12" y="${baseline}">${name}</text>
    <text class="vi-diagram-subtitle" x="12" y="${baseline + 17}">${subtitle}</text>
    ${liveLabel ? `<text class="vi-diagram-state" x="${width - 12}" y="${baseline}" text-anchor="end">${liveLabel}</text>` : ''}
  </g>`
}

function group(name: string, [x, y, width, height]: DiagramBounds) {
  return `<g class="vi-diagram-group" aria-hidden="true">
    <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="12"/>
    <text x="${x + 14}" y="${y + 24}">${name}</text>
  </g>`
}

function diagram(tab: 'topology' | 'architecture', height: number, content: string) {
  const title = tab === 'topology' ? '架构拓扑' : '功能架构图'
  const arrow = `vi-${tab}-arrow`
  return `<figure class="viewport-interaction-diagram"><figcaption>${title}</figcaption>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 824 ${height}" role="img" aria-label="视口交互${title}">
      <defs><marker id="${arrow}" viewBox="0 0 8 8" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto">
        <path d="M0 0 L8 4 L0 8 Z"/>
      </marker></defs>
      ${content}
    </svg></figure>`
}

function connect(tab: 'topology' | 'architecture') {
  return (from: string, to: string, path: string, dashed = false) =>
    `<path data-from="${from}" data-to="${to}" d="${path}" fill="none" marker-end="url(#vi-${tab}-arrow)"${dashed ? ' stroke-dasharray="4 3"' : ''}/>`
}

function availability(online: boolean) {
  return online ? 'online' : 'offline'
}

export function viewportInteractionTopology(services: { containers: boolean; objects: boolean; assets: boolean }) {
  const edge = connect('topology')
  return diagram('topology', 412, `
    ${group('L1 公共契约', [16, 16, 256, 150])}
    ${group('可选服务', [16, 182, 256, 214])}
    ${group('L3 独立插件', [315, 129, 204, 137])}
    ${group('持久化与消费方', [562, 105, 246, 221])}
    ${edge('viewport-interaction-contract', 'viewport-interaction', 'M260 77 C292 77 292 180 328 180')}
    ${edge('plugin-detail-contract', 'viewport-interaction', 'M260 131 C292 131 292 190 328 190')}
    ${edge('tunnelFormalContainerDirectory', 'viewport-interaction', 'M260 245 C290 245 294 204 328 204', true)}
    ${edge('tunnelEngineeringObjects', 'viewport-interaction', 'M260 301 C292 301 293 216 328 216', true)}
    ${edge('tunnelSceneAssets', 'viewport-interaction', 'M260 357 C292 357 293 229 328 229', true)}
    ${edge('viewport-interaction', 'viewport-interaction-sqlite', 'M506 192 C538 192 543 171 575 171')}
    ${edge('viewport-interaction', 'formal-scene', 'M506 218 C538 218 543 265 575 265', true)}
    ${node({
      id: 'viewport-interaction-contract', name: '视口交互契约', subtitle: 'viewport-interaction-contract',
      description: '定义选择颗粒度、拾取与聚焦配置、快照及遥测事件的公共类型。',
      bounds: [28, 53, 232, 48], status: '公共契约',
    })}
    ${node({
      id: 'plugin-detail-contract', name: '插件详情契约', subtitle: 'plugin-detail-contract',
      description: '注册插件详情的四个页签供通用管理页读取。',
      bounds: [28, 107, 232, 48], status: '公共契约',
    })}
    ${node({
      id: 'tunnelFormalContainerDirectory', name: '正式容器目录', subtitle: 'tunnelFormalContainerDirectory',
      description: '提供容器覆盖候选与校验。服务未就绪时使用配置的目录或随包目录。',
      bounds: [28, 221, 232, 48], status: availability(services.containers),
    })}
    ${node({
      id: 'tunnelEngineeringObjects', name: '工程对象', subtitle: 'tunnelEngineeringObjects',
      description: '提供摆放候选、工程归属和成员查询。大屏在归属不可用时回退到摆放。',
      bounds: [28, 277, 232, 48], status: availability(services.objects),
    })}
    ${node({
      id: 'tunnelSceneAssets', name: '场景资产', subtitle: 'tunnelSceneAssets',
      description: '为拾取规则提供元模型和模型候选。',
      bounds: [28, 333, 232, 48], status: availability(services.assets),
    })}
    ${node({
      id: 'viewport-interaction', name: '视口交互', subtitle: 'viewport-interaction',
      description: '独立管理拾取策略、选择颗粒度与鼠标双击聚焦，发布配置、浏览器扩展与调试接口。',
      bounds: [328, 164, 178, 79], status: 'running',
    })}
    ${node({
      id: 'viewport-interaction-sqlite', name: '独立 SQLite', subtitle: 'viewport-interaction.sqlite',
      description: '在独立 stateFile 内保存交互配置与修订号，更新时校验提交的修订。',
      bounds: [575, 146, 220, 50], status: '独立存储',
    })}
    ${node({
      id: 'formal-scene', name: '正式大屏', subtitle: 'formal-scene 动态加载扩展',
      description: services.containers
        ? '正式容器目录在线，正式大屏可从配置快照动态加载视口交互模块。'
        : '正式容器目录未就绪，当前实例暂无可检测的正式大屏消费方。',
      bounds: [575, 240, 220, 50], status: availability(services.containers),
    })}
  `)
}

export function viewportInteractionArchitecture() {
  const edge = connect('architecture')
  return diagram('architecture', 442, `
    ${group('指针与拾取', [16, 16, 242, 318])}
    ${group('选中颗粒度', [292, 16, 230, 318])}
    ${group('双击聚焦', [556, 16, 252, 318])}
    ${group('热更新与调试', [16, 352, 792, 74])}
    ${edge('pointer-gesture', 'curved-terrain', 'M143 109 V126')}
    ${edge('curved-terrain', 'decoration-hit', 'M143 174 V191')}
    ${edge('curved-terrain', 'skip-block', 'M42 150 H32 Q26 150 26 156 V274 Q26 280 32 280 H42')}
    ${edge('decoration-hit', 'skip-block', 'M143 239 V256')}
    ${edge('skip-block', 'placement-match', 'M244 280 C284 280 265 89 308 89')}
    ${edge('placement-match', 'segment-fallback', 'M335 109 V171 Q335 177 341 177 H345')}
    ${edge('placement-match', 'tunnel-fallback', 'M319 109 V259 Q319 265 325 265 H345')}
    ${edge('placement-match', 'double-hit-window', 'M506 85 C536 85 542 76 572 76')}
    ${edge('segment-fallback', 'double-hit-window', 'M506 177 C547 177 532 85 572 85')}
    ${edge('tunnel-fallback', 'double-hit-window', 'M506 265 C547 265 532 95 572 95')}
    ${edge('double-hit-window', 'size-rule', 'M682 109 V126')}
    ${edge('size-rule', 'near-side-lift', 'M682 174 V191')}
    ${edge('near-side-lift', 'focus-transition', 'M682 239 V256')}
    ${edge('broadcast-channel', 'skip-block', 'M192 389 H151 Q143 389 143 381 V304', true)}
    ${edge('skip-block', 'tab4-highlight', 'M231 304 V331 Q231 339 239 339 H554 Q562 339 562 347 V365', true)}
    ${edge('tunnel-fallback', 'tab4-highlight', 'M426 289 V314 Q426 322 434 322 H603 Q611 322 611 330 V365', true)}
    ${edge('focus-transition', 'tab4-highlight', 'M682 304 V365', true)}
    ${node({
      id: 'pointer-gesture', name: '指针与手势', subtitle: '主指针单击 · 拖动和滚轮重置',
      description: '处理主指针按下、释放与单击，拖动、取消或滚轮重置手势和配对。',
      bounds: [42, 61, 202, 48],
    })}
    ${node({
      id: 'curved-terrain', name: '射线拾取', subtitle: '跳过弯曲地形网格',
      description: '按射线命中距离读取摆放。启用地形弯曲时跳过弯曲地形网格，同一摆放只保留最近的命中。',
      bounds: [42, 126, 202, 48],
    })}
    ${node({
      id: 'decoration-hit', name: '装饰实例过滤', subtitle: '装饰命中直接穿透',
      description: '标记为装饰的实例直接穿透，让后续命中继续参与拾取规则。',
      bounds: [42, 191, 202, 48],
    })}
    ${node({
      id: 'skip-block', name: 'Skip / Block', subtitle: '名单命中：穿透 / 阻断',
      description: '按元模型、模型或摆放判断命中名单。Skip 继续检测后方命中，Block 停止拾取并清空选中。',
      bounds: [42, 256, 202, 48],
    })}
    ${node({
      id: 'placement-match', name: 'Placement 命中', subtitle: '保留摆放与选中目标',
      description: '以首个有效命中的摆放为基准。摆放颗粒度直接选中该实例，其他颗粒度查询相应祖先。',
      bounds: [308, 61, 198, 48],
    })}
    ${node({
      id: 'segment-fallback', name: 'Segment 区段', subtitle: '归属不可用时回退摆放',
      description: '读取区段祖先和成员，选中其可见摆放。待归属、成员不匹配或查询失败时回退到命中的摆放。',
      bounds: [345, 153, 161, 48],
    })}
    ${node({
      id: 'tunnel-fallback', name: 'Tunnel 隧道', subtitle: '归属不可用时回退摆放',
      description: '读取隧道祖先和成员，选中其可见摆放。待归属、成员不匹配或查询失败时回退到命中的摆放。',
      bounds: [345, 241, 161, 48],
    })}
    ${node({
      id: 'double-hit-window', name: '双击配对', subtitle: '同一选中对象 · 默认 500 ms',
      description: '在配置时间窗内连续两次成功选中同一类型和 ID 的对象后触发聚焦。默认时间窗为 500 ms。',
      bounds: [572, 61, 221, 48],
    })}
    ${node({
      id: 'size-rule', name: 'Size rule', subtitle: 'clamp(sizeFactor × r, min, max)',
      description: '根据选中摆放的包围球半径计算聚焦距离并限制在配置区间内，半径无效时使用回退距离。',
      bounds: [572, 126, 221, 48],
    })}
    ${node({
      id: 'near-side-lift', name: '近侧抬升', subtitle: '保留进场方向 · 默认抬升 ≥ 3 m',
      description: '沿当前镜头相对目标的方向靠近，保证镜头的世界 Y 坐标高于目标至少配置的最小高度。',
      bounds: [572, 191, 221, 48],
    })}
    ${node({
      id: 'focus-transition', name: '平滑聚焦', subtitle: '默认 200 ms · 可被操作打断',
      description: '在配置时长内平滑移向目标，拖动、滚轮或外部命令可打断。切到后台时即时落位。',
      bounds: [572, 256, 221, 48],
    })}
    ${node({
      id: 'broadcast-channel', name: 'BroadcastChannel', subtitle: 'Tab 3 保存 → 大屏刷新配置',
      description: 'Tab 3 保存成功后发送同源通知。正式大屏读取最新修订并替换交互监听器，保留画布、模型和镜头。',
      bounds: [192, 365, 235, 48],
    })}
    ${node({
      id: 'tab4-highlight', name: 'Tab 4 调试事件', subtitle: '服务端内存环形缓冲 · 最近 200 条',
      description: '拾取过滤、选中回退、聚焦、打断及故障经同源上报写入内存环形缓冲，支持按级别筛选与清空。',
      bounds: [549, 365, 244, 48],
    })}
  `)
}
