import type {} from '@deepseek-ai/cordis'

export const viewportInteractionService = 'tunnelViewportInteraction'
export const viewportInteractionPath = '/twin/api/viewport-interaction'
export const viewportInteractionModuleUrl = '/twin/viewport-interaction/assets/viewport-extension.js'
export const viewportInteractionConfigModuleUrl = '/twin/viewport-interaction/assets/config-panel.js'

export type ViewportSelectionGranularity = 'placement' | 'segment' | 'tunnel'

export interface ViewportPickRule {
  kind: 'meta-model' | 'model' | 'placement'
  id: number
}

export interface ViewportInteractionFocus {
  enabled: boolean
  doubleClickMs: number
  sizeFactor: number
  minDistance: number
  maxDistance: number
  fallbackDistance: number
  minHeightAbove: number
  transitionMs: number
}

export interface ViewportInteractionOverride {
  selectionGranularity?: ViewportSelectionGranularity
  focusEnabled?: boolean
  maxDistance?: number
}

export interface ViewportInteractionConfig {
  mode: 'skip' | 'block'
  selectionGranularity: ViewportSelectionGranularity
  rules: ViewportPickRule[]
  focus: ViewportInteractionFocus
  containerOverrides: Record<string, ViewportInteractionOverride>
}

export interface ViewportInteractionSnapshot {
  revision: number
  config: ViewportInteractionConfig
  containerConfigs?: Record<string, ViewportInteractionConfig | null>
  /** Protected module URL when the service provides a browser extension. */
  extensionModuleUrl: string | null
}

export interface ViewportInteractionService {
  /** With a formal container ID, merge its overrides into the returned config. */
  read(containerId?: string): Promise<ViewportInteractionSnapshot>
}

interface Candidate { id: number; name: string }

export interface ViewportInteractionCandidates {
  assetsAvailable: boolean
  metaModels: Candidate[]
  models: Candidate[]
  placements: (Candidate & { modelId: number; metaModelId?: number })[]
}

export const viewportTelemetryLevels = ['debug', 'info', 'warn', 'error'] as const
export type ViewportTelemetryLevel = typeof viewportTelemetryLevels[number]

export interface ViewportTelemetryEntry {
  level: ViewportTelemetryLevel
  message: string
  event?: string
  containerId?: string
  slotId?: string
  timestamp: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelViewportInteraction: ViewportInteractionService
  }
}
