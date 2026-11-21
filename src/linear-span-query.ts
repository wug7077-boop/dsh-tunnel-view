import type { Context } from '@deepseek-ai/cordis'
import { projectLinearSpans, type ProjectLinearSpanInput } from './linear-span.js'

export interface TunnelLineSnapshots {
  read(lineTagId: number): ProjectLinearSpanInput | null | Promise<ProjectLinearSpanInput | null>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelLineSnapshots: TunnelLineSnapshots
  }
}

export const linearSpanPath = '/twin/api/linear-spans'

interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required'
    resource: (request: Request) => Promise<Response>
  }): () => void
}

function failure(status: number, message: string): Response {
  return Response.json(
    { code: status, data: null, message },
    { status, headers: { 'cache-control': 'no-store' } },
  )
}

export function registerLinearSpanQuery(ctx: Context): () => void {
  const webServer = ctx.get('webServer') as WebServer
  return webServer.register({
    kind: 'exact',
    path: linearSpanPath,
    auth: 'required',
    async resource(request) {
      const values = new URL(request.url).searchParams.getAll('lineTagId')
      const raw = values[0]?.trim() ?? ''
      const lineTagId = Number(raw)
      if (values.length !== 1 || !/^-?\d+$/.test(raw) || !Number.isSafeInteger(lineTagId)) {
        return failure(400, '请提供一个整数线路 ID（lineTagId）')
      }

      const source = ctx.get('tunnelLineSnapshots')
      if (!source) return failure(503, '线路数据源尚未接入')
      const snapshot = await source.read(lineTagId)
      if (!snapshot) return failure(404, `未找到线路 #${lineTagId}`)

      return Response.json(
        { code: 0, data: projectLinearSpans(snapshot), message: 'ok' },
        { headers: { 'cache-control': 'no-store' } },
      )
    },
  })
}
