import { HttpDomainError } from './domain-error.js'
import type {
  ViewportInteractionConfig, ViewportInteractionFocus, ViewportInteractionOverride, ViewportPickRule,
} from './viewport-interaction-contract.js'

export function defaultViewportInteractionConfig(): ViewportInteractionConfig {
  return {
    mode: 'skip', selectionGranularity: 'placement', rules: [], containerOverrides: {},
    focus: {
      enabled: true, doubleClickMs: 500, sizeFactor: 3, minDistance: 10, maxDistance: 500,
      fallbackDistance: 100, minHeightAbove: 3, transitionMs: 200,
    },
  }
}

function badInput(field: string): never {
  throw new HttpDomainError(400, `视口交互参数 ${field} 无效。`)
}

function record(input: unknown, field: string, keys?: readonly string[]): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return badInput(field)
  const prototype: unknown = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) return badInput(field)
  const value = input as Record<string, unknown>
  if (keys && Object.keys(value).some(key => !keys.includes(key))) return badInput(field)
  return value
}

function granularity(input: unknown) {
  if (input === 'placement' || input === 'segment' || input === 'tunnel') return input
  return badInput('selectionGranularity')
}

function flag(input: unknown, field: string) {
  return typeof input === 'boolean' ? input : badInput(field)
}

function finiteNumber(input: unknown, field: string, zeroAllowed = false) {
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || (!zeroAllowed && input === 0)) {
    return badInput(field)
  }
  return input
}

function integer(input: unknown, field: string, min = 1) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min) return badInput(field)
  return input
}

export function parseViewportInteractionRevision(input: unknown) {
  return integer(input, 'expectRevision')
}

export function isViewportContainerId(input: unknown): input is string {
  return typeof input === 'string' && input.length > 0 && input.trim() === input
}

export function parseViewportContainerId(input: unknown) {
  if (!isViewportContainerId(input)) return badInput('containerId')
  return input
}

export function parseViewportPickRule(input: unknown): ViewportPickRule {
  const { kind, id } = record(input, 'rule', ['kind', 'id'])
  if (kind !== 'meta-model' && kind !== 'model' && kind !== 'placement') return badInput('rule.kind')
  return { kind, id: integer(id, 'rule.id') }
}

export function viewportPickRuleKey({ kind, id }: ViewportPickRule) {
  return `${kind}:${id}`
}

function parseFocus(input: unknown): ViewportInteractionFocus {
  const value = record(input, 'focus', ['enabled', 'doubleClickMs', 'sizeFactor', 'minDistance', 'maxDistance',
    'fallbackDistance', 'minHeightAbove', 'transitionMs'])
  const minDistance = finiteNumber(value.minDistance, 'focus.minDistance')
  const maxDistance = finiteNumber(value.maxDistance, 'focus.maxDistance')
  if (maxDistance < minDistance) return badInput('focus.maxDistance')
  return {
    enabled: flag(value.enabled, 'focus.enabled'),
    doubleClickMs: integer(value.doubleClickMs, 'focus.doubleClickMs'),
    sizeFactor: finiteNumber(value.sizeFactor, 'focus.sizeFactor'), minDistance, maxDistance,
    fallbackDistance: finiteNumber(value.fallbackDistance, 'focus.fallbackDistance'),
    minHeightAbove: finiteNumber(value.minHeightAbove, 'focus.minHeightAbove', true),
    transitionMs: integer(value.transitionMs, 'focus.transitionMs', 0),
  }
}

function parseOverride(input: unknown, minDistance: number): ViewportInteractionOverride {
  const value = record(input, 'containerOverride', ['selectionGranularity', 'focusEnabled', 'maxDistance'])
  const override: ViewportInteractionOverride = {}
  if (Object.hasOwn(value, 'selectionGranularity')) override.selectionGranularity = granularity(value.selectionGranularity)
  if (Object.hasOwn(value, 'focusEnabled')) override.focusEnabled = flag(value.focusEnabled, 'focusEnabled')
  if (Object.hasOwn(value, 'maxDistance')) {
    override.maxDistance = finiteNumber(value.maxDistance, 'maxDistance')
    if (override.maxDistance < minDistance) return badInput('containerOverride.maxDistance')
  }
  return override
}

export function parseViewportInteractionConfig(input: unknown): ViewportInteractionConfig {
  const { mode, selectionGranularity, rules: rawRules, focus: rawFocus, containerOverrides: rawOverrides } =
    record(input, 'config', ['mode', 'selectionGranularity', 'rules', 'focus', 'containerOverrides'])
  if (mode !== 'skip' && mode !== 'block') return badInput('mode')
  if (!Array.isArray(rawRules)) return badInput('rules')
  const rules = Array.from(rawRules, parseViewportPickRule)
  if (new Set(rules.map(viewportPickRuleKey)).size !== rules.length) {
    throw new HttpDomainError(409, '该拾取策略规则已存在。')
  }
  const focus = parseFocus(rawFocus)
  const containerOverrides = Object.fromEntries(Object.entries(record(rawOverrides, 'containerOverrides'))
    .map(([id, override]) => [parseViewportContainerId(id), parseOverride(override, focus.minDistance)]))
  return { mode, selectionGranularity: granularity(selectionGranularity), rules, focus, containerOverrides }
}

export function resolveViewportInteractionConfig(config: ViewportInteractionConfig, containerId?: string): ViewportInteractionConfig {
  if (containerId === undefined || !Object.hasOwn(config.containerOverrides, containerId)) return config
  const { selectionGranularity, focusEnabled, maxDistance } = config.containerOverrides[containerId]
  return {
    ...config, selectionGranularity: selectionGranularity ?? config.selectionGranularity,
    focus: { ...config.focus, enabled: focusEnabled ?? config.focus.enabled, maxDistance: maxDistance ?? config.focus.maxDistance },
  }
}

interface ViewportPickHit {
  placementId: number
  modelId: number
  metaModelId?: number | null
  isDecorative?: boolean
}

/** Hits arrive in front-to-back order from the caller's raycast. */
export function pickViewportHit<T extends ViewportPickHit>(
  hits: readonly T[], { mode, rules }: Pick<ViewportInteractionConfig, 'mode' | 'rules'>,
  onFilter?: (reason: 'decorative' | ViewportInteractionConfig['mode']) => void,
): T | null {
  const excluded = new Set(rules.map(viewportPickRuleKey))
  for (const hit of hits) {
    if (hit.isDecorative === true) {
      onFilter?.('decorative')
      continue
    }
    if (!excluded.has(`placement:${hit.placementId}`) && !excluded.has(`model:${hit.modelId}`) &&
        !excluded.has(`meta-model:${hit.metaModelId}`)) return hit
    onFilter?.(mode)
    if (mode === 'block') return null
  }
  return null
}

export function computeFocusDistance(radius: number, focus: ViewportInteractionFocus): number {
  if (!Number.isFinite(radius) || radius <= 0) return focus.fallbackDistance
  return Math.min(focus.maxDistance, Math.max(focus.minDistance, focus.sizeFactor * radius))
}

type Position = readonly [number, number, number]

/** Keep the camera on the approach side, with a minimum world-Y height above the target. */
export function computeFocusPosition(
  camera: Position, target: Position, distance: number, minHeightAbove: number,
): [number, number, number] {
  const dx = camera[0] - target[0]
  const dy = camera[1] - target[1]
  const dz = camera[2] - target[2]
  const length = Math.hypot(dx, dy, dz)
  // A coincident camera has no approach direction. Use the positive Z axis.
  const offset = length === 0 ? [0, 0, distance] : [dx / length * distance, dy / length * distance, dz / length * distance]
  return [target[0] + offset[0], target[1] + Math.max(offset[1], minHeightAbove), target[2] + offset[2]]
}
