import type { Context } from '@deepseek-ai/cordis'
import { ensureDialogueCapabilityRegistry } from './dialogue-capability-registry.js'
import type { DialogueCapability, DialogueCapabilityStatus } from './dialogue-workbench-contract.js'
import { engineeringObjectsService } from './engineering-objects-contract.js'

const workSlots = [
  { id: 'screen-a', title: '单体' },
  { id: 'screen-b', title: '分段' },
  { id: 'screen-c', title: '构件·设备' },
]
const viewports = [
  { page: 'overview' as const, title: '全线大屏' },
  { page: 'work' as const, title: '作业三屏', slots: workSlots },
]
const dependencies = ['tools', engineeringObjectsService]

const capabilities: DialogueCapability[] = [
  {
    id: 'select',
    title: '选中工程对象',
    summary: '高亮一个工程对象及其全部摆放，保持当前镜头。',
    tool: 'tw_assembly_view',
    examples: ['选中田东隧道右线', '在作业三屏的单体格，选中 ZK8+005'],
    viewports,
    dependencies,
  },
  {
    id: 'focus',
    title: '聚焦工程对象',
    summary: '高亮对象及其摆放，并把镜头取景到对象范围。',
    tool: 'tw_assembly_view',
    examples: ['在作业三屏的单体格，聚焦 ZK8+009', '聚焦编号 86102 的工程段'],
    viewports,
    dependencies,
  },
]

/** 正式场景把自己持有的会话工具登记为工作台可发现的能力；状态取决于当次 profile 的装配。 */
export function registerFormalDialogueCapabilities(ctx: Context): void {
  const registry = ensureDialogueCapabilityRegistry(ctx)
  const status = (): DialogueCapabilityStatus => {
    const missing = dependencies.filter(name => !ctx.get(name))
    return { available: missing.length === 0, missing }
  }
  ctx.effect(() => registry.register({ scope: 'formal-scene', capabilities, status }))
}
