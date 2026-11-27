import type { LinearBendConfig } from './linear-span-input.js'
import type { ProjectLinearSpanInput } from './linear-span.js'
import type { ReferencePointRecord } from './reference-point.js'

export const lineSnapshotsService = 'tunnelLineSnapshots'

export interface LineDirectoryEntry {
  lineTagId: number
  name: string
  status: 'ready' | 'mileage-unavailable' | 'layout-conflict'
}

export interface TunnelLineSnapshots {
  list?(): readonly LineDirectoryEntry[] | Promise<readonly LineDirectoryEntry[]>
  readReferencePoint?(lineTagId: number, tagId: number): ReferencePointRecord | null | undefined |
    Promise<ReferencePointRecord | null | undefined>
  readBendConfig?(lineTagId: number): LinearBendConfig | null | undefined | Promise<LinearBendConfig | null | undefined>
  read(lineTagId: number): ProjectLinearSpanInput | null | Promise<ProjectLinearSpanInput | null>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelLineSnapshots: TunnelLineSnapshots
  }
}
