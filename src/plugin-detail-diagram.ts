import type { PluginDetailStatus } from './plugin-detail-contract.js'

/** 详情图的页签，决定图题和箭头标记的命名空间。 */
export type DiagramTab = 'topology' | 'architecture'
/** 插件运行状态之外，图可按语义给节点分类；没有色标的语义状态只出现在无障碍标签里。 */
export type DiagramStatus = PluginDetailStatus | 'online' | 'offline' | '公共契约' | '独立存储' | '处理步骤'
/** `[x, y, 宽, 高]`，单位为 SVG 用户坐标。 */
export type DiagramBounds = readonly [x: number, y: number, width: number, height: number]

export interface DiagramNode {
  id: string
  name: string
  subtitle: string
  /** 完整说明，与名称一起写入直属 `title`，供悬浮提示和节点详情读取。 */
  description: string
  bounds: DiagramBounds
  /** 节点状态，决定描边与底色；省略时按「处理步骤」。 */
  status?: DiagramStatus
  /** 节点对应的真实代码位置 `路径#标识符`，写入 `data-source`，供单测核对图与源码一致。 */
  source?: string
}

export interface DiagramEdge {
  from: string
  to: string
  dashed?: boolean
  /** 省略时自动连线：目标在正下方时自下缘中点竖直向下，其余自 from 右缘中点连到 to 左缘中点。 */
  path?: string
}

export interface DiagramSpec {
  height: number
  /** 画布宽度，默认 824。 */
  width?: number
  groups: readonly (readonly [name: string, bounds: DiagramBounds])[]
  nodes: readonly DiagramNode[]
  edges: readonly DiagramEdge[]
}

/** 插件运行状态的中文标签。 */
export const diagramStatusLabels: Record<PluginDetailStatus | 'online' | 'offline', string> = {
  running: '运行中', online: '在线', offline: '未就绪', disabled: '已停用', pending: '等待依赖', failed: '启动失败',
  unassembled: '未装配', exclusive: '互斥不可用', starting: '启动中', stopping: '停用中',
}

const titles: Record<DiagramTab, string> = { topology: '架构拓扑', architecture: '功能架构图' }

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
}

function node({ id, name, subtitle, description, bounds: [x, y, width, height], status = '处理步骤', source }: DiagramNode) {
  const baseline = height / 2 - 3
  const state = (diagramStatusLabels as Partial<Record<DiagramStatus, string>>)[status]
  return `<g data-node-id="${escapeHtml(id)}" data-status="${escapeHtml(status)}"${source ? ` data-source="${escapeHtml(source)}"` : ''} transform="translate(${x} ${y})">
    <title>${escapeHtml(name)} · ${escapeHtml(description)}</title>
    <rect width="${width}" height="${height}" rx="8"/>
    <text class="diagram-name" x="12" y="${baseline}">${escapeHtml(name)}</text>
    <text class="diagram-subtitle" x="12" y="${baseline + 17}">${escapeHtml(subtitle)}</text>
    ${state ? `<text class="diagram-state" x="${width - 12}" y="${baseline}" text-anchor="end">${state}</text>` : ''}
  </g>`
}

/** 分组框带顶部标题条，把分区标题与节点区域分开；标题条与分组框同色系。 */
function group([name, [x, y, width, height]]: readonly [string, DiagramBounds]) {
  return `<g class="diagram-group" aria-hidden="true">
    <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="12"/>
    <path class="diagram-group-head" d="M${x + 12} ${y} H${x + width - 12} A12 12 0 0 1 ${x + width} ${y + 12} V${y + 32} H${x} V${y + 12} A12 12 0 0 1 ${x + 12} ${y} Z"/>
    <text x="${x + 14}" y="${y + 24}">${escapeHtml(name)}</text>
  </g>`
}

function edgePath([fx, fy, fw, fh]: DiagramBounds, [tx, ty, tw, th]: DiagramBounds) {
  if (ty >= fy + fh && tx < fx + fw && tx + tw > fx) return `M${fx + fw / 2} ${fy + fh} V${ty}`
  const x1 = fx + fw, y1 = fy + fh / 2, x2 = tx, y2 = ty + th / 2, mid = (x1 + x2) / 2
  return `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`
}

/** 生成插件详情图：分组框在下，连线居中，节点在上。样式见 web/plugin-manager.css 的 .plugin-detail-diagram。 */
export function detailDiagram(tab: DiagramTab, { height, width = 824, groups, nodes, edges }: DiagramSpec) {
  const title = titles[tab]
  const marker = `plugin-detail-${tab}-arrow`
  const bounds = new Map(nodes.map(node => [node.id, node.bounds]))
  return `<figure class="plugin-detail-diagram"><figcaption>${title}</figcaption>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}">
      <defs><marker id="${marker}" viewBox="0 0 8 8" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto">
        <path d="M0 0 L8 4 L0 8 Z"/>
      </marker></defs>
      ${groups.map(group).join('\n      ')}
      ${edges.map(({ from, to, dashed = false, path }) =>
        `<path data-from="${escapeHtml(from)}" data-to="${escapeHtml(to)}" d="${path ?? edgePath(bounds.get(from)!, bounds.get(to)!)}" fill="none" marker-end="url(#${marker})"${dashed ? ' stroke-dasharray="4 3"' : ''}/>`).join('\n      ')}
      ${nodes.map(node).join('\n      ')}
    </svg></figure>`
}
