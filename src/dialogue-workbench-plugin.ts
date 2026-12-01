import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerAdminPages } from './admin-pages.js'
import { dialogueWorkbenchService } from './dialogue-workbench-contract.js'
import { registerDialogueWorkbench, type WorkbenchConfig } from './dialogue-workbench.js'

export const name = 'dsh-tunnel-dialogue-workbench'
export const inject = ['webServer']

export interface Config extends Omit<WorkbenchConfig, 'stateFile'> {
  /** 用例与运行记录的数据文件，默认落在 DSH_HOME 的 data 目录。 */
  stateFile?: string
}

/** 可选装配的 DSH 会话能力工作台：按 profile 登记菜单、管理页面与受保护接口。 */
export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(dialogueWorkbenchService, false)) throw new Error('会话工作台已在当前作用域装配，请勿重复挂载。')
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const stateFile = config?.stateFile ?? join(home, 'data', 'dialogue-workbench.json')
  registerDialogueWorkbench(ctx, { ...config, stateFile })
  await registerAdminPages(ctx, 'dialogueWorkbench')
}
