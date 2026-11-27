/**
 * meshes 所有者的公开契约类型：模型网格配置快照及其线上传输形状。
 * 与旧仓库 `dsh-plugin/src/shared/mesh-configuration-contract.ts`（基线 `febf821b4`）同形。
 * 行 id 在模型范围寻址；empty/observed 不代表资源 ready。
 */
export interface ModelMeshConfiguration {
  modelId: number
  meshSyncRevision: number
  currentVersionId: number | null
  /** 仅换代guard，不能证明内容未覆写、目录完整或pinned资源匹配。 */
  resourceStamp: string | null
  /**
   * 持久目录证明（`Model.meshCatalogResourceStamp` 的同快照事务读数）：与目录行同代，
   * 供精确消费按资源逐条比对（`v1:<versionId>:<assetKey>`）。NULL/缺失 = 尚未认证，
   * 不能由客户端补写；旧服务端 wire 无此字段 ⇒ 解包归一为 null（不认证）。
   */
  catalogResourceStamp?: string | null
  catalogState: 'empty' | 'observed' | 'ambiguous'
  rowsById: Record<
    string,
    {
      meshNodeId: number
      meshName: string
      nodePath: string
      meshIndex: number
      /** 数据库存储的目录顺序；行id仅用于同序时的稳定决胜。 */
      sortOrder: number
      gltfNodeIndex: number | null
      glbNodePath: string | null
      effective: {
        presetId: string | null
        source: 'direct' | 'group' | 'default'
        isVisible: boolean
        isPickable: boolean
        hoverEnabled: boolean
        hoverPresetId: string | null
      } | null
    }
  >
  diagnostics: Array<{ code: 'binding-priority-tie'; meshNodeId: number }>
}

type Row = ModelMeshConfiguration['rowsById'][string]
type Shape = Omit<Row, 'meshNodeId'>
/** 只压缩本次快照内相同的行描述；不是跨修订缓存或资源完整性清单。 */
export interface MeshConfigurationWire {
  schemaVersion: 1
  shapes: Shape[][]
  resourcePaths: string[]
  items: Array<
    Omit<ModelMeshConfiguration, 'rowsById' | 'resourceStamp'> & {
      shapeIndex: number
      rowIds: number[]
      resourcePathIndex: number | null
    }
  >
  missingModelIds: number[]
}
