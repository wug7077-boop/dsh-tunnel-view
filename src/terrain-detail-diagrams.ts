import { detailDiagram } from './plugin-detail-diagram.js'

export function terrainTopology(storage: string, onlineDirectory: boolean) {
  return detailDiagram('topology', {
    height: 204, groups: [], nodes: [
      { id: 'webServer', name: '宿主 WebServer', subtitle: '登录态与受保护路由', description: '校验请求权限后交给地形路由。', bounds: [12, 18, 210, 56], status: 'online' },
      { id: 'directory', name: '正式容器目录', subtitle: onlineDirectory ? '在线目录' : '使用备用目录', description: '提供可绑定容器的名称与标识。', bounds: [12, 120, 210, 56], status: onlineDirectory ? 'online' : 'offline' },
      { id: 'terrain', name: '地形', subtitle: 'tunnelTerrain', description: '发布地形查询服务，接收外部引用守卫。', bounds: [305, 58, 170, 66], status: 'running' },
      { id: 'store', name: '地形仓储', subtitle: storage, description: '保存模型、版本、容器绑定和 GLB 对象。', bounds: [561, 18, 246, 56], status: '独立存储' },
      { id: 'details', name: '插件管理', subtitle: 'tunnelPluginDetails', description: '展示地形配置面板、架构与诊断。', bounds: [561, 120, 246, 56], status: 'online' },
    ], edges: [{ from: 'webServer', to: 'terrain' }, { from: 'directory', to: 'terrain', dashed: true }, { from: 'terrain', to: 'store' }, { from: 'terrain', to: 'details' }],
  })
}
