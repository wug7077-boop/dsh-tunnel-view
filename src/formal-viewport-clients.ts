import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { asRecord, HttpDomainError } from './domain-error.js'
import type { EngineeringObjectRef } from './engineering-objects-contract.js'
import type { FormalViewportAddress, FormalViewportResult } from './formal-scene-contract.js'
import { formalBoards as boards, type Slot } from './formal-scene-directory.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'

const clientUrl = '/twin/api/formal-scene/client'
export type BoardName = keyof typeof boards
type Board = { layoutId: string; name: string; path: string }
type Page = { id: string; board: Board; response: ServerResponse }
type Target = { page: BoardName; slot?: string }
type Action = { action: 'select' | 'focus'; object: EngineeringObjectRef }
type Operation = Action & { viewport: FormalViewportAddress; expectedContainerId: string; containerGeneration: string | null }
type ClientRequest = { kind: 'operate'; command: Operation } |
  { kind: 'locate'; object: EngineeringObjectRef }
type Address = FormalViewportAddress & { path: string; name: string }
type Destination = { commandId: string; pageId: string; viewport: Address }
type RoutingResult = { message: string } & (
  | { status: 'ambiguous-viewport'; viewports: Address[] }
  | { status: 'page-not-open' | 'ambiguous-window'; viewport: Address }
  | ({ status: 'receipt-unavailable' } & Destination)
  | { status: FormalViewportResult['status']; receipt: Destination & { result: FormalViewportResult }
    availableViewports?: (Address & { pageId: string })[] }
)
export interface ViewportClients {
  operate(target: Target, action: Action, signal: AbortSignal): Promise<RoutingResult>
}
const responseWindow = 12_000
const failedStatuses = ['unavailable', 'not-found', 'outside-viewport', 'failed']

const numbers = (input: unknown): input is number[] =>
  Array.isArray(input) && input.every(value => Number.isSafeInteger(value) && value > 0)
const vector = (input: unknown): input is [number, number, number] =>
  Array.isArray(input) && input.length === 3 && input.every(Number.isFinite)

function readResult(input: unknown, command: Operation): FormalViewportResult | undefined {
  const row = asRecord(input)
  const { viewport, action, object } = command
  const reported = asRecord(row.viewport)
  const ref = asRecord(row.object)
  if (row.action !== action || ref.kind !== object.kind || ref.id !== object.id ||
      reported.layoutId !== viewport.layoutId || reported.slotId !== viewport.slotId) return
  const { status, containerId, instanceId, message, placementIds, drawnPlacementIds } = row
  if (containerId !== undefined && containerId !== command.expectedContainerId) return
  if (row.containerGeneration !== undefined && row.containerGeneration !== command.containerGeneration) return
  const receipt = { viewport, action, object,
    ...(typeof row.containerGeneration === 'string' ? { containerGeneration: row.containerGeneration } : {}) }
  if (status === 'applied') {
    const { position, target } = asRecord(row.camera)
    if (typeof command.containerGeneration !== 'string' || row.containerGeneration !== command.containerGeneration ||
        typeof containerId !== 'string' || typeof instanceId !== 'string' || !instanceId ||
        !numbers(placementIds) || !placementIds.length || !numbers(drawnPlacementIds) ||
        !vector(position) || !vector(target)) return
    const selected = new Set(placementIds)
    if (selected.size !== placementIds.length || drawnPlacementIds.some(id => !selected.has(id)) ||
        new Set(drawnPlacementIds).size !== drawnPlacementIds.length ||
        (action === 'focus' && drawnPlacementIds.length !== placementIds.length)) return
    return { ...receipt, status, containerId, instanceId, placementIds, drawnPlacementIds, camera: { position, target } }
  }
  if (typeof status !== 'string' || !failedStatuses.includes(status) || typeof message !== 'string') return
  return {
    ...receipt, status: status as 'unavailable' | 'not-found' | 'outside-viewport' | 'failed', message,
    ...(typeof containerId === 'string' ? { containerId } : {}),
    ...(typeof instanceId === 'string' ? { instanceId } : {}),
  }
}

export function registerViewportClients(ctx: Context, listLayouts: () => Promise<{ id: string; name: string; slots: (Slot & { containerGeneration: string | null })[] }[]>): ViewportClients {
  let disposed = false
  const pages = new Map<string, Page>()
  const pending = new Map<string, { page: Page; receive(result: unknown): Promise<boolean>; close(): void }>()
  const slotsOf = async (board: Board) => (await listLayouts()).find(layout => layout.id === board.layoutId)?.slots ?? []
  const address = (board: Board, slot: Slot): Address =>
    ({ layoutId: board.layoutId, slotId: slot.id, name: slot.name, path: board.path })
  const connections = (layoutId: string) => [...pages.values()].filter(page => page.board.layoutId === layoutId)

  function forget(page: Page) {
    if (!pages.delete(page.id)) return
    for (const request of pending.values()) if (request.page === page) request.close()
    page.response.end()
  }

  function send(page: Page, event: string, data: unknown) {
    if (!pages.has(page.id)) return
    const envelope = JSON.stringify({ code: 0, data, message: 'ok' })
    if (page.response.destroyed || !page.response.write(`event: ${event}\ndata: ${envelope}\n\n`)) forget(page)
  }

  async function listen(layoutId: string | null, response: ServerResponse) {
    const layout = (await listLayouts()).find(row => row.id === layoutId)
    if (disposed || response.destroyed || response.writableEnded) {
      if (!response.destroyed && !response.writableEnded) response.end()
      return
    }
    if (!layout) throw new HttpDomainError(400, '未知的正式大屏布局。')
    const board = Object.values(boards).find(board => board.layoutId === layoutId) ??
      { layoutId: layout.id, name: layout.name, path: '/twin/scene?layout=' + encodeURIComponent(layout.id) }
    if (pages.size >= 64) throw new HttpDomainError(503, '已达到正式大屏连接上限。')
    const page = { id: randomUUID(), board, response }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    })
    pages.set(page.id, page)
    response.once('close', () => forget(page))
    send(page, 'connected', { pageId: page.id })
  }

  ctx.effect(() => {
    const unregister = registerProtectedHandler(ctx, clientUrl, async (req, res) => {
      try {
        if (req.method === 'GET') {
          allowOrigin(req)
          await listen(new URL(req.url ?? '/', 'http://localhost').searchParams.get('layout'), res)
          return
        }
        if (req.method !== 'POST') throw new HttpDomainError(405, '此接口仅接受客户端连接或回执。')
        const { id, pageId, result } = await readInput(req, 1024 * 1024)
        const request = typeof id === 'string' ? pending.get(id) : undefined
        if (!request || request.page.id !== pageId) throw new HttpDomainError(409, '回执与在途请求不匹配。')
        if (!await request.receive(result)) throw new HttpDomainError(400, '客户端回执格式与原请求不符。')
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ code: 0, data: null, message: 'ok' }))
      } catch (error) {
        res.statusCode = error instanceof HttpDomainError ? error.status : 500
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ code: res.statusCode, data: null,
          message: error instanceof HttpDomainError ? error.message : '处理正式大屏客户端请求失败。' }))
      }
    })
    const heartbeat = setInterval(() => {
      for (const page of pages.values()) send(page, 'heartbeat', null)
    }, 15_000)
    return () => {
      disposed = true
      unregister()
      clearInterval(heartbeat)
      for (const page of pages.values()) forget(page)
    }
  })

  function ask<T>(page: Page, payload: ClientRequest, signal: AbortSignal, validate: (result: unknown) => T | undefined | Promise<T | undefined>) {
    const id = randomUUID()
    const result = new Promise<T | undefined>(resolve => {
      if (signal.aborted) return resolve(undefined)
      function finish(value?: T) {
        pending.delete(id)
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        resolve(value)
      }
      function cancel() {
        finish()
        send(page, 'cancel', { id })
      }
      const timer = setTimeout(cancel, responseWindow)
      pending.set(id, { page, close: finish, async receive(input) {
        const value = await validate(input)
        if (value === undefined || !pending.has(id)) return false
        finish(value)
        return true
      } })
      signal.addEventListener('abort', cancel, { once: true })
      send(page, 'request', { id, pageId: page.id, timeoutMs: responseWindow, ...payload })
    })
    return { id, result }
  }

  async function locate(object: EngineeringObjectRef, signal: AbortSignal) {
    const candidates = await Promise.all((await listLayouts()).map(async layout => {
      const current = connections(layout.id)
      if (current.length !== 1) return []
      const [page] = current
      const ids = await ask(page, { kind: 'locate', object }, signal, value =>
        Array.isArray(value) && value.every(id => typeof id === 'string') ? new Set<string>(value) : undefined).result
      const { board } = page
      const { slots } = layout
      if (!ids || !pages.has(page.id) || connections(board.layoutId).length !== 1) return []
      return slots.filter(slot => ids.has(slot.id) && slots.filter(row => row.id === slot.id).length === 1)
        .map(slot => ({ ...address(board, slot), pageId: page.id }))
    }))
    return candidates.flat()
  }

  return {
    async operate(target: Target, action: Action, signal: AbortSignal) {
      const board = boards[target.page]
      const slots = await slotsOf(board)
      const selector = target.slot?.trim().toLowerCase()
      const matches = target.page === 'overview' ? slots
        : slots.filter(slot => [slot.id, slot.name].some(value => value.trim().toLowerCase() === selector))
      if (matches.length !== 1 || slots.filter(slot => slot.id === matches[0].id).length !== 1) {
        return { status: 'ambiguous-viewport',
          message: `请指定${board.name}中的唯一一格。可按格名或槽位 ID 指定。`,
          viewports: slots.map(slot => address(board, slot)) }
      }
      const viewport = address(board, matches[0])
      const matching = connections(board.layoutId)
      if (!matching.length) {
        return { status: 'page-not-open', message: `请先打开${board.name}（${board.path}），然后重试。`, viewport }
      }
      if (matching.length > 1) {
        return { status: 'ambiguous-window', message: `已打开多个${board.name}窗口，请只保留要操作的窗口。`, viewport }
      }
      const [page] = matching
      const command = { ...action, expectedContainerId: matches[0].initial.templateId, containerGeneration: matches[0].containerGeneration,
        viewport: { layoutId: viewport.layoutId, slotId: viewport.slotId } }
      const { id: commandId, result } = ask(page, { kind: 'operate', command }, signal, async value => {
        const result = readResult(value, command)
        if (result?.status !== 'applied') return result
        // 操作在途期间也可能删除并重建容器，确认回执时再核对当前代号。
        const current = (await slotsOf(board)).find(slot => slot.id === viewport.slotId)
        if (current?.containerGeneration === command.containerGeneration) return result
      })
      const execution = await result
      const destination = { commandId, pageId: page.id, viewport }
      if (!execution) {
        return { status: 'receipt-unavailable', message: '未收到指定页面的执行回执，无法确认操作是否完成。', ...destination }
      }
      const receipt = { ...destination, result: execution }
      if (execution.status === 'outside-viewport') {
        const availableViewports = (await locate(action.object, signal))
          .filter(row => row.pageId !== page.id || row.slotId !== viewport.slotId)
        const message = availableViewports.length ? execution.message : execution.message + ' 当前没有其他已打开且可显示目标的视口。'
        return { status: execution.status, message, receipt, availableViewports }
      }
      return {
        status: execution.status,
        message: execution.status === 'applied'
          ? `${board.name}的${viewport.name}格已${action.action === 'select' ? '选中' : '聚焦'}目标。`
          : execution.message,
        receipt,
      }
    },
  }
}
