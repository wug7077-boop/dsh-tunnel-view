export const containerConfigRegistryService = 'tunnelContainerConfig'

/** 插件向「场景容器」详情页贡献的外部绑定插槽（纯引用实例，无容器级覆写）。 */
export interface ContainerConfigContribution {
  /** 插件目录短 ID，如 environment、terrain、image-adjustments、viewport-interaction。 */
  id: string
  /** 容器页 Tab 标题。 */
  title: string
  order: number
  /**
   * 插件自有、受保护的同源 ESM 模块路径，导出具名函数 mountContainerConfigPanel(host, options)。
   * options 含 containerId、containerName、editable 与 signal；返回空、清理函数，或二者的 Promise。
   */
  panelModuleUrl: string
  /** 返回容器在本插件的绑定摘要（带自定义实例名）；未绑定返回 null。 */
  describeContainerBinding(containerId: string): Promise<string | null>
  /** 容器落墓碑后触发的幂等清理；未绑定时静默成功，支持失败重试。 */
  cleanupContainerBinding(containerId: string): Promise<void>
}

export interface ContainerBindingSummary {
  pluginId: string
  title: string
  summary: string
}

/** 容器配置插槽登记表；登记方以 ctx.effect 托管 register 返回的注销函数。 */
export interface ContainerConfigRegistry {
  register(contribution: ContainerConfigContribution): () => void
  list(): readonly ContainerConfigContribution[]
  describeBindings(containerId: string): Promise<ContainerBindingSummary[]>
  cleanupBindings(containerId: string): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelContainerConfig: ContainerConfigRegistry
  }
}
