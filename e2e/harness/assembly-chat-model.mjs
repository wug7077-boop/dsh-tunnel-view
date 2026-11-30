import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const name = 'assembly-chat-model'
export const inject = ['llm', 'workspaceRegistry']
const tool = 'tw_assembly_view'
const provider = 'e2e-assembly'
const model = { provider, id: 'assembly-fixture', name: 'Assembly fixture' }

const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
const isUser = message => message.role === 'user' && message.source?.kind === 'user'

function lastContinuation(history) {
  return history.filter(message => message.role === 'tool').map(message => JSON.parse(textOf(message)))
    .findLast(result => result.continuationId)?.continuationId
}

function argumentsOf(prompt, history) {
  const followup = prompt.match(/^就用(.+)这段$/)
  if (followup) {
    return { target: followup[1], continuationId: lastContinuation(history) }
  }
  const match = prompt.match(/^(?:在作业三屏(?:的(.+)格)?，)?(选中|聚焦)(.+)$/)
  if (!match) throw new Error('未定义测试对话：' + prompt)
  const [, slot, verb, target] = match
  return { target, action: verb === '选中' ? 'select' : 'focus',
    ...(prompt.startsWith('在作业三屏') ? { page: 'work' } : {}), ...(slot ? { slot } : {}) }
}

async function versionedArguments(prompt, history) {
  const rounds = JSON.parse(await readFile(new URL('./dialogue-job.json', import.meta.url), 'utf8'))
  const round = rounds[history.filter(isUser).length]
  if (!round || round.phrase.trim() !== prompt.trim()) throw new Error('DSH 收到的原话与固定用例轮次不符。')
  if (round.call.action) return round.call
  const previous = history.findLast(message => message.role === 'tool')
  const { status, continuationId } = previous ? JSON.parse(textOf(previous)) : {}
  if (status !== 'ambiguous' || !continuationId) throw new Error('上一轮没有可确认的续办标识。')
  return { ...round.call, continuationId }
}

async function* stream(options, resolveArguments) {
  options.signal?.throwIfAborted()
  const { messages } = options
  const user = messages.findLastIndex(isUser)
  const result = messages.slice(user + 1).findLast(message => message.role === 'tool')
  let block
  if (result) {
    const call = messages.slice(user + 1).flatMap(message => message.content)
      .find(block => block.type === 'tool-call' && block.id === result.toolCallId)
    const reply = { callId: call.id, session: options.sessionId, prompt: textOf(messages[user]),
      tool: call.name, arguments: JSON.parse(call.arguments), result: JSON.parse(textOf(result)) }
    block = { type: 'text', text: '```text\nE2E_ASSEMBLY_RESULT ' + JSON.stringify(reply) + '\n```' }
  } else {
    if (!options.tools?.some(schema => schema.name === tool)) throw new Error('DSH 对话未获装配操作工具')
    block = { type: 'tool-call', id: 'call_' + randomUUID(), name: tool,
      arguments: JSON.stringify(await resolveArguments(textOf(messages[user]), messages.slice(0, user))) }
  }
  yield { type: 'block-start', index: 0, blockType: block.type }
  if (block.type === 'text') yield { type: 'text-delta', index: 0, text: block.text }
  else yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
  yield { type: 'finish', reason: { kind: result ? 'stop' : 'tool-calls' } }
}

// 仅替换模型生成。DSH 的 Web 对话、工具暴露、工具调用和结果回灌都走正式宿主。
export async function apply(ctx, config) {
  // 预先登记宿主的临时目录，浏览器冷启动时有确定的工作区可进入。
  await ctx.workspaceRegistry.create(process.cwd(), 'Isolated E2E workspace')
  const run = options => stream(options, config?.versionedJob ? versionedArguments : argumentsOf)
  ctx.llm.registerAdapter([provider], {
    providerInfo: () => ({ id: provider, name: 'E2E fixture' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    listModels: async () => [model],
    resolveModel: async () => model,
    prepareCall: async () => ({ model, stream: run }),
    stream: run,
  })
}
