import { deviceTemplate } from '../device-state-rules.js'
import { randomUUID } from 'node:crypto'
import { HttpDomainError } from '../domain-error.js'
import { identifier } from '../revision-table.js'
import {
  deviceProfiles,
  type CommandReceipt,
  type CommandStatus,
  type DeviceCommand,
  type DriverKind,
  type DriverSession,
  type ProfileKey,
} from '../device-runtime-contract.js'
export interface CommandTarget {
  bindingId: string
  deviceId: string
  profileKey: ProfileKey
  fingerprint: string
  commandMap: Record<string, string>
  sourceMode: DriverKind
  sourceInstanceId: string
  sessionEpoch: string
  externalDeviceKey: string
  session?: DriverSession
  diagnostic: string
}
export function commandBook(
  bootId: string,
  timeoutMs: number,
  onChange: (row: CommandReceipt) => void,
  { retentionMs = 5 * 60_000, capacity = 1024, now = () => performance.now() } = {},
) {
  const records = new Map<string, CommandReceipt>()
  const requests = new Map<string, { payload: string; row: CommandReceipt }>()
  // Completion order lets expiry leave every live lock and request intact.
  const terminal = new Map<string, { key: string; expires: number }>()
  const pending = new Map<string, { key: string; kind: DriverKind; sourceId: string; device: string; session?: DriverSession }>()
  function reserveCapacity() {
    if (records.size < capacity) return
    const oldest = terminal.entries().next().value
    if (!oldest || oldest[1].expires > now()) throw new HttpDomainError(503, '命令幂等表繁忙，请稍后重试。')
    const [id, { key }] = oldest
    terminal.delete(id)
    records.delete(id)
    requests.delete(key)
  }
  const locks = new Map<string, string>(),
    timers = new Map<string, ReturnType<typeof setTimeout>>()
  function finish(row: CommandReceipt, status: CommandStatus) {
    row.status = status
    row.finishedAt = Date.now()
    if (locks.get(row.deviceId) === row.commandId) locks.delete(row.deviceId)
    clearTimeout(timers.get(row.commandId))
    timers.delete(row.commandId)
    const key = (pending.get(row.commandId) ?? terminal.get(row.commandId))!.key
    pending.get(row.commandId)?.session?.releaseCommand?.(row.commandId)
    pending.delete(row.commandId)
    terminal.delete(row.commandId) // A late receipt starts a new retention window.
    terminal.set(row.commandId, { key, expires: now() + retentionMs })
    onChange(row)
  }
  function busy(id: string) {
    return locks.has(id)
  }
  function disconnect(epoch: string) {
    for (const id of locks.values()) {
      const row = records.get(id)!
      if (row.sessionEpoch === epoch) finish(row, 'outcome-unknown')
    }
  }
  return {
    busy,
    disconnect,
    sourceBusy(kind: DriverKind, sourceId: string, device?: string) {
      for (const command of pending.values()) if (command.kind === kind && command.sourceId === sourceId && (!device || device === command.device)) return true
      return false
    },
    submit(input: Record<string, unknown>, resolve: (bindingId: string) => CommandTarget) {
      const key = identifier(input.clientRequestId),
        bindingId = identifier(input.bindingId),
        action = identifier(input.action)
      const fingerprint = identifier(input.fingerprint),
        rpm = input.rpm
      if (rpm !== undefined && (typeof rpm !== 'number' || !Number.isFinite(rpm) || rpm < 0))
        throw new HttpDomainError(400, '转速无效。')
      const payload = JSON.stringify([bindingId, fingerprint, action, rpm ?? null])
      const existing = requests.get(key)
      if (existing) {
        if (existing.payload !== payload) throw new HttpDomainError(409, '幂等键已用于其他命令。')
        return { ...existing.row }
      }
      const target = resolve(bindingId)
      if (
        target.diagnostic !== 'bound' ||
        !target.session ||
        target.fingerprint !== fingerprint ||
        target.session.busy?.() || busy(target.deviceId)
      )
        throw new HttpDomainError(409, '绑定、配置指纹、端点或设备忙状态不允许控制。')
      if (
        !Object.hasOwn(deviceProfiles, target.profileKey) ||
        !(deviceTemplate(target.profileKey)!.actions as readonly string[]).includes(action) ||
        (target.profileKey !== 'jet_fan' && rpm !== undefined)
      )
        throw new HttpDomainError(400, '该设备不支持此指令。')
      target.session.assertDispatchCapacity?.()
      reserveCapacity()
      const commandId = bootId + '.' + randomUUID()
      const row: CommandReceipt = {
        commandId,
        bindingId,
        deviceId: target.deviceId,
        externalDeviceKey: target.externalDeviceKey,
        sessionEpoch: target.sessionEpoch,
        status: 'created',
        createdAt: Date.now(),
        queryUrl: '/twin/api/device-runtime/commands/' + commandId,
      }
      records.set(commandId, row)
      pending.set(commandId, { key, kind: target.sourceMode, sourceId: target.sourceInstanceId, device: target.externalDeviceKey, session: target.session })
      requests.set(key, { payload, row })
      locks.set(row.deviceId, commandId)
      timers.set(
        commandId,
        setTimeout(() => finish(row, 'outcome-unknown'), timeoutMs),
      )
      const command: DeviceCommand = { action: target.commandMap[action] ?? action, rpm }
      const initial = { ...row }
      // Reserve the physical dispatch in the same turn as its capacity check. Driver I/O stays asynchronous.
      void dispatch()
      return initial
      async function dispatch() {
        row.status = 'sending'
        try {
          const ack = await target.session!.send({
            ...command,
            commandId,
            externalDeviceKey: row.externalDeviceKey,
            sessionEpoch: row.sessionEpoch,
          })
          if (ack.accepted) row.gatewayAcceptedAt = Date.now()
          if (row.status !== 'sending') return
          if (!ack.accepted) finish(row, 'rejected-before-execution')
          else {
            row.status = 'awaiting-execution'
            onChange(row)
          }
        } catch {
          if (row.status === 'sending') finish(row, 'outcome-unknown')
        }
      }
    },
    receipt(id: string, epoch: string, device: string, success: boolean) {
      const row = records.get(id)
      if (!row || row.sessionEpoch !== epoch || row.externalDeviceKey !== device) return
      if (row.status === 'outcome-unknown') finish(row, success ? 'late-executed' : 'late-failed')
      else if (row.status === 'sending' || row.status === 'awaiting-execution')
        finish(row, success ? 'executed' : 'execution-failed')
    },
    // 锁上的在途指令优先；其次取保留期内最近一条结果未明的回执，供页面刷新后恢复锁定。
    activeForBinding(bindingId: string): CommandReceipt | null {
      let unknown: CommandReceipt | undefined
      for (const row of records.values()) {
        if (row.bindingId !== bindingId) continue
        if (locks.get(row.deviceId) === row.commandId) return { ...row }
        if (row.status === 'outcome-unknown' && (terminal.get(row.commandId)?.expires ?? 0) > now()) unknown = row
      }
      return unknown ? { ...unknown } : null
    },
    get(id: string) {
      const row = records.get(id)
      if (row) return { ...row }
      if (/^[a-f\d-]{36}\.[a-f\d-]{36}$/.test(id) && !id.startsWith(bootId + '.'))
        return { commandId: id, status: 'outcome-unknown' }
      throw new HttpDomainError(404, '命令不存在。')
    },
    dispose() {
      for (const id of [...locks.values()]) finish(records.get(id)!, 'outcome-unknown')
    },
  }
}
