import type {} from '@deepseek-ai/cordis'

export type DialogueAgent = { id: string; session?: object }
type ToolRun = { agent?: DialogueAgent; signal: AbortSignal }
type ToolRegistry = { register(definition: {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, result: unknown): { type: 'text'; text: string }[]
  }
  execute(args: unknown, run: ToolRun): Promise<unknown>
}): () => void }

// The host owns both services. This is the portion of their DSH contract used by the plugin.
declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolRegistry
    agents: { turnBoundaryOf?(session: object): { openTurnStartSeq: number | null } }
  }
}
