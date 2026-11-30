import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'
import type { DialogueCase, DialogueRun } from './dialogue-workbench-contract.js'

export interface WorkbenchState {
  schemaVersion: 1
  nextId: number
  cases: DialogueCase[]
  runs: DialogueRun[]
}

const empty = (): WorkbenchState => ({ schemaVersion: 1, nextId: 1, cases: [], runs: [] })

function isState(value: unknown): value is WorkbenchState {
  const row = value as WorkbenchState
  return row !== null && typeof row === 'object' && row.schemaVersion === 1 &&
    Number.isSafeInteger(row.nextId) && Array.isArray(row.cases) && Array.isArray(row.runs)
}

/** 会话工作台的本地数据文件：用例、版本、回归集标记与运行记录整份读出、整份原子写回。 */
export function openWorkbenchStore(stateFile: string) {
  if (stateFile !== ':memory:' && !isAbsolute(stateFile)) {
    throw new Error('dialogue-workbench.stateFile 需要绝对路径，或使用 :memory:。')
  }
  let memory: WorkbenchState | undefined
  const readState = async (): Promise<WorkbenchState> => {
    if (stateFile === ':memory:') return memory ? structuredClone(memory) : empty()
    try {
      const saved: unknown = JSON.parse(await readFile(stateFile, 'utf8'))
      if (!isState(saved)) throw new HttpDomainError(503, '会话工作台数据文件格式无法识别。')
      return saved
    } catch (error) {
      if (error instanceof HttpDomainError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      if (error instanceof SyntaxError) throw new HttpDomainError(503, '会话工作台数据文件格式无法识别。')
      throw error
    }
  }
  return {
    read: readState,
    /** 串行执行读改写；同一进程内并发请求不会互相覆盖。 */
    write<T>(change: (state: WorkbenchState) => T | Promise<T>): Promise<T> {
      return serializeFileWrite(stateFile, async () => {
        const state = await readState()
        const result = await change(state)
        if (stateFile === ':memory:') memory = state
        else await replaceSceneJson(stateFile, state)
        return result
      })
    },
  }
}
