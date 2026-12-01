export const pluginDetailRegistryService = 'tunnelPluginDetails'

export type PluginDetailStatus =
  'running' | 'disabled' | 'pending' | 'failed' | 'unassembled' | 'exclusive' | 'starting' | 'stopping'

export interface PluginDetailImpact {
  id: string
  name: string
  kind: 'unload' | 'pending' | 'optional'
}

export type PluginDetailJson = null | boolean | number | string |
  readonly PluginDetailJson[] | { readonly [key: string]: PluginDetailJson }

export interface PluginProfileConfigSpecs {
  description: string
  fields?: readonly { key: string; description: string; required?: boolean }[]
}

export interface PluginRuntimeConfig {
  /** 插件自有、受保护的同源配置面板模块路径。 */
  panelModuleUrl?: string
  values?: PluginDetailJson
}

export interface PluginDiagnosticEvent {
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
  containerId?: string
  slotId?: string
  event?: string
}

export interface PluginDiagnostics {
  summary?: string
  events?: readonly PluginDiagnosticEvent[]
}

type ReadDetail<T> = () => T | undefined | Promise<T | undefined>

/** 以目录短 ID 登记。读回调按请求调用，返回 undefined 时使用该段的通用详情。 */
export interface PluginDetailProvider {
  pluginId: string
  /** 由受信任的服务端插件生成的 HTML 片段。 */
  topology?: ReadDetail<string>
  architecture?: ReadDetail<string>
  profileConfigSpecs?: ReadDetail<PluginProfileConfigSpecs>
  runtimeConfig?: ReadDetail<PluginRuntimeConfig>
  diagnostics?: ReadDetail<PluginDiagnostics>
  clearDiagnostics?: () => void | Promise<void>
}

export interface PluginDetailTabs {
  topology: string
  architecture: string
  profileConfigSpecs: PluginProfileConfigSpecs
  runtimeConfig: PluginRuntimeConfig & {
    profileSource: 'fiber' | 'suspended' | null
    profileValues: PluginDetailJson
  }
  diagnostics: PluginDiagnostics & {
    status: PluginDetailStatus
    fiber: { uid: number | null; state: PluginDetailStatus } | null
    statusMessage?: string
    missing: string[]
    impacts: PluginDetailImpact[]
    events: readonly PluginDiagnosticEvent[]
    canClear: boolean
  }
}

export interface PluginDetailRegistry {
  register(provider: PluginDetailProvider): () => void
  get(pluginId: string): PluginDetailProvider | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelPluginDetails: PluginDetailRegistry
  }
}
