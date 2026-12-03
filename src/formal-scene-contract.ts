import type { EngineeringObjectRef } from './engineering-objects-contract.js'

export const formalContainerDirectoryService = 'tunnelFormalContainerDirectory'
export const formalViewportModuleUrl = '/twin/formal-scene/formal-scene.js'

export function formalLightingZone(templateKind: string) {
  return templateKind === 'full-line' || templateKind === 'single' ? 'overview' : 'detail'
}

/** 正式场景目录里对外可见的一个容器。 */
export interface FormalContainer {
  generation?: string
  id: string
  name: string
  /** 停用的容器仍在目录里，是否参与装配由使用方决定。 */
  enabled: boolean
  templateKind: string
  revision: number
}

export interface FormalContainerModelRef {
  assetSource: 'assets' | 'terrain'
  modelId: number
  versionId: number
  sha256: string
}

/** 正式场景插件发布的只读容器目录；依赖它的插件经此取容器，不读取正式场景的目录文件。 */
export interface FormalContainerDirectoryService {
  readMembers?(scope: { layoutId?: string; containerId?: string }): Promise<{
    generation: string; memberRevision: string; members: { slotId: string; containerId: string; generation: string; placementId: number; modelId: number; versionId: number; sha256: string }[]
  } | null>
  resolvePlacementIds?(containerId: string): Promise<number[] | null>
  resolveContainerModels?(containerId: string): Promise<{ containerId: string; generation?: string; models: FormalContainerModelRef[] } | null>
  /** 写入正式绑定期间，与所有宿主的容器删除和重建互斥。 */
  withBindingWrite?(save: () => Promise<void>): Promise<void>
  /** 装配时的快照，只保证 id 与 name；消费方迁到 listContainers 与 hasContainer 后移除。 */
  containers: readonly Pick<FormalContainer, 'id' | 'name'>[]
  /** 实时读取全部容器，含停用的；调用方不得修改返回的数组。 */
  listContainers(): Promise<readonly FormalContainer[]>
  /** 实时判断容器是否在目录里，含停用的。 */
  hasContainer(id: string): Promise<boolean>
}

/** 页面内唯一的布局及槽位组合。同名槽位可以出现在另一个布局里。 */
export interface FormalViewportAddress {
  layoutId: string
  slotId: string
}

export type FormalViewportCommand = { viewport: FormalViewportAddress } & (
  | { action: 'select' | 'focus'; object: EngineeringObjectRef }
  | { action: 'clear'; object?: never }
)

interface FormalViewportReceipt {
  viewport: FormalViewportAddress
  action: FormalViewportCommand['action']
  object: EngineeringObjectRef | null
}

type Vector = [number, number, number]

export type FormalViewportResult =
  | (FormalViewportReceipt & {
    status: 'applied'
    containerId: string
    instanceId: string
    /** 目标对象在当前格中已装配并能生成边线的摆放。 */
    placementIds: number[]
    /** 本帧主绘制通道提交的边线。select 保留镜头，镜头外的成员可能没有提交边线。 */
    drawnPlacementIds: number[]
    camera: { position: Vector; target: Vector }
  })
  | (FormalViewportReceipt & {
    status: 'unavailable' | 'not-found' | 'outside-viewport' | 'failed'
    containerId?: string
    instanceId?: string
    message: string
  })
  | { status: 'invalid-request'; message: string }

/** 在已打开的正式大屏页面中从 formalViewportModuleUrl 导入 operateFormalViewport。 */
export type OperateFormalViewport = (command: FormalViewportCommand, signal?: AbortSignal) => Promise<FormalViewportResult>

// 正式场景插件提供；图像调整等消费方按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelFormalContainerDirectory: FormalContainerDirectoryService
  }
}
