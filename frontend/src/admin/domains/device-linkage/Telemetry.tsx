import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
import { nameWithKey, usePhysicalCatalog } from '@shared/physical/workbench'
import { usePhysicalDictionaries } from '@shared/physical/dictionaries'
import type { CommandReceipt, CommandStatus } from '../../../../../src/device-runtime-contract'
import { base, errorText, get, label, sourceNames, type Entry, type Live } from './data'
import Instrument from './Instrument'
const receipts: Record<CommandStatus, string> = {
  created: '已创建',
  sending: '发送中',
  'awaiting-execution': '等待设备执行回执',
  executed: '执行成功',
  'execution-failed': '执行失败',
  'rejected-before-execution': '执行前被拒绝',
  'outcome-unknown': '结果未知，禁止自动重发',
  'late-executed': '晚到回执 · 执行成功',
  'late-failed': '晚到回执 · 执行失败',
}
const MAX_FAN_RPM = 3000
const receiptHeadings: Record<CommandStatus, string> = {
  created: '202 已受理',
  sending: '202 发送中',
  'awaiting-execution': '202 等待执行',
  executed: '执行成功',
  'execution-failed': '执行失败',
  'rejected-before-execution': '执行前被拒绝',
  'outcome-unknown': '结果未知 · 已锁定',
  'late-executed': '晚到回执 · 执行成功',
  'late-failed': '晚到回执 · 执行失败',
}
const boards: Record<string, string> = { 'layout-overview': 'scene-overview', 'layout-work': 'scene-triple' }
const diagnosticReasons: Record<string, string> = {
  'placement-drift': '装配摆放已变更，请重新保存绑定以更新预期摆放。',
  'type-drift': '业务对象类型已变更，请核对逻辑设备档案后重新保存绑定。',
  disabled: '当前逻辑设备或绑定已停用，控制与实时驱动已暂停。',
  'source-offline': '数据源离线或未启用，请检查网关/模拟源配置。',
}
function Controls({ live, entry, connected }: { live: Live; entry: Entry; connected: boolean }) {
  const client = useQueryClient()
  const receiptKey = ['last-device-command', live.id, live.activeEndpointId]
  const [rpm, setRpm] = useState('600'),
    [submitted, setSubmitted] = useState<CommandReceipt>(() =>
      client.getQueryData<CommandReceipt>(receiptKey),
    ),
    [unlockedCommandId, setUnlockedCommandId] = useState<string | null>(null),
    [message, setMessage] = useState(''),
    [posting, setPosting] = useState(false),
    // undefined 表示尚未读完服务端的在途/结果未明记录；恢复前先锁住操作按钮。
    [restored, setRestored] = useState<CommandReceipt | null | undefined>(undefined)
  const inFlight = useRef(false)
  const fan = live.profileKey === 'jet_fan'
  const isGateway = live.sourceMode === 'gateway'
  const isFault = live.state === 'fault'
  useEffect(() => {
    // 刷新或切换设备后向服务端恢复仍在途或结果未明的最近一条指令，人工解锁的锁定不因刷新丢失。
    const abort = new AbortController()
    get<CommandReceipt | null>(base + 'commands?bindingId=' + encodeURIComponent(live.id), abort.signal).then(
      (row) => {
        if (abort.signal.aborted) return
        setRestored(row ?? null)
        // 服务端记录只在读到时注入一次，本会话随后新发的指令不被它顶回；同一指令不重复注入，保留本地解锁状态。
        setSubmitted((current) => (row && row.commandId !== current?.commandId ? row : current))
      },
      () => {
        if (!abort.signal.aborted) setRestored(null)
      },
    )
    return () => abort.abort()
  }, [live.id])
  const query = useQuery({
    queryKey: ['linkage-command', submitted?.commandId],
    enabled: !!submitted,
    retry: false,
    queryFn: ({ signal }) =>
      get<CommandReceipt>(base + 'commands/' + encodeURIComponent(submitted!.commandId), signal),
    refetchInterval: (q) => {
      const s = q.state.data?.status
      return s === 'outcome-unknown'
        ? 2000
        : !s || ['created', 'sending', 'awaiting-execution'].includes(s)
          ? 350
          : false
    },
  })
  const receipt = query.data ?? submitted
  const active =
    posting || (!!receipt && ['created', 'sending', 'awaiting-execution'].includes(receipt.status))
  const outcomeLocked =
    !!receipt && receipt.status === 'outcome-unknown' && unlockedCommandId !== receipt.commandId
  const parsedRpm = Number(rpm)
  const rpmInvalid = !rpm.trim() || !Number.isFinite(parsedRpm) || parsedRpm < 0 || parsedRpm > MAX_FAN_RPM
  async function send(action: string, actionLabel: string) {
    if (inFlight.current) return
    const reverseInterlock =
      fan &&
      ((live.state === 'running_forward' && action === 'reverse') ||
        (live.state === 'running_reverse' && action === 'forward'))
    if (reverseInterlock) {
      const ok = window.confirm(
        `安全联锁提醒：风机「${entry.instance.name}」当前处于${label(live.state)}状态，直接切换为「${actionLabel}」可能导致叶轮过载或气流逆转，建议先执行「停机」。\n\n确认仍要直接下发「${actionLabel}」指令吗？`,
      )
      if (!ok) return
    }
    if (isGateway) {
      const detail = fan && action !== 'stop' ? `${actionLabel}（目标 ${parsedRpm} RPM）` : actionLabel
      const ok = window.confirm(
        `生产物理网关二次确认：\n\n设备：${entry.instance.name}\n物理 ID：${live.externalDeviceKey ?? '—'}\n当前状态：${label(live.state)}\n目标动作：${detail}\n\n指令将直接下发至现场设备，确认执行吗？`,
      )
      if (!ok) return
    }
    inFlight.current = true
    setPosting(true)
    setMessage('')
    try {
      const result = await apiClient.post<{ data: CommandReceipt }>(base + 'commands', {
        bindingId: live.id,
        fingerprint: live.fingerprint,
        clientRequestId: crypto.randomUUID(),
        action,
        ...(fan && action !== 'stop' ? { rpm: parsedRpm } : {}),
      })
      client.setQueryData(receiptKey, result.data)
      setSubmitted(result.data)
      setUnlockedCommandId(null)
    } catch (e) {
      setMessage(errorText(e) + '；可核对设备状态后手动操作。')
    } finally {
      setPosting(false)
      inFlight.current = false
    }
  }
  const safeFaultActions = new Set(['stop', 'prohibited', 'off'])
  return (
    <div className="subsection">
      <h3>控制指令</h3>
      {isGateway && (
        <p className="notice" role="note">
          当前为生产物理网关（{live.sourceInstanceId}），控制指令将直接作用于现场设备，执行前需二次确认。
        </p>
      )}
      {isFault && (
        <p className="notice" role="alert">
          设备处于故障告警状态，已禁用启动与调向指令（仅保留安全停机/禁行/关闭操作）。
        </p>
      )}
      <div className="ctrlbox">
        {fan && (
          <label>
            目标 RPM
            <input
              type="number"
              min="0"
              max={MAX_FAN_RPM}
              value={rpm}
              onChange={(e) => setRpm(e.target.value)}
            />
          </label>
        )}
        {(fan
          ? [
              ['forward', '正转'],
              ['reverse', '反转'],
              ['stop', '停机'],
            ]
          : [
              ['forward', '正向'],
              ['prohibited', '禁行'],
              ['reverse', '反向'],
              ['off', '关闭'],
            ]
        ).map(([v, n], i) => (
          <button
            key={v}
            className={i === 0 ? 'primary' : ''}
            disabled={
              restored === undefined ||
              !connected ||
              active ||
              outcomeLocked ||
              live.diagnostic !== 'bound' ||
              live.quality !== 'good' ||
              (isFault && !safeFaultActions.has(v)) ||
              (fan && v !== 'stop' && rpmInvalid)
            }
            onClick={() => send(v, n)}
          >
            {n}
          </button>
        ))}
      </div>
      {fan && rpmInvalid && <p role="alert">目标转速须在 0 至 {MAX_FAN_RPM} RPM 之间。</p>}
      <div className="receipt" role="status">
        {receipt ? (
          <>
            <strong>{receiptHeadings[receipt.status] ?? '已提交'}</strong> · <code>{receipt.commandId}</code>
            <div className="timeline">
              {receipt.gatewayAcceptedAt && <span>网关已受理 · 等待设备执行回执</span>}
              <span>
                {receipts[receipt.status]} ({receipt.status})
              </span>
            </div>
            {outcomeLocked && (
              <div className="actions">
                <button type="button" onClick={() => setUnlockedCommandId(receipt.commandId)}>
                  我已核对现场状态，解锁继续操作
                </button>
              </div>
            )}
          </>
        ) : (
          '本次会话暂无指令'
        )}
        {query.isError && <span> 回执查询中断，保留上次记录。</span>}
      </div>
      {message && <p role="alert">{message}</p>}
    </div>
  )
}
function Simulator({ live }: { live: Live }) {
  const points = Object.keys(live.logicalPoints ?? {}),
    [key, setKey] = useState(points[0] ?? ''),
    [value, setValue] = useState(''),
    [quality, setQuality] = useState('good'),
    [msg, setMsg] = useState('')
  async function change(kind: string) {
    try {
      let values = {},
        online: boolean | undefined
      if (kind === 'point') {
        let parsed: unknown = value
        try {
          parsed = JSON.parse(value)
        } catch {}
        values = { [live.pointMap?.[key] ?? key]: { value: parsed, quality } }
      }
      if (kind === 'fault' || kind === 'recover')
        values = { [live.pointMap?.fault ?? 'fault']: kind === 'fault' }
      if (kind === 'recover' || kind === 'offline') online = kind === 'recover'
      await apiClient.post('/device-simulator/points', {
        sourceInstanceId: live.sourceInstanceId,
        deviceId: live.externalDeviceKey,
        points: values,
        online,
      })
      setMsg('已提交模拟采样。')
    } catch (e) {
      setMsg(errorText(e))
    }
  }
  return (
    <details className="subsection">
      <summary>模拟调试</summary>
      <div className="fields">
        <label>
          模拟逻辑点
          <select value={key} onChange={(e) => setKey(e.target.value)}>
            {points.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label>
          点位值
          <input value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        <label>
          点位质量
          <select value={quality} onChange={(e) => setQuality(e.target.value)}>
            {['good', 'stale', 'bad'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="actions">
        {[
          ['point', '应用点值'],
          ['fault', '注入故障'],
          ['offline', '切离线'],
          ['recover', '恢复采样'],
        ].map(([v, n]) => (
          <button key={v} onClick={() => change(v)}>
            {n}
          </button>
        ))}
      </div>
      <p role="status">{msg}</p>
    </details>
  )
}
export default function Telemetry({ entry, live, error }: { entry: Entry; live?: Live; error: string }) {
  const { formatPointValue, pointName, qualityLabel } = usePhysicalDictionaries()
  const { device, points } = usePhysicalCatalog(live?.sourceInstanceId && live.externalDeviceKey
    ? { driverKind: live.sourceMode, sourceId: live.sourceInstanceId, externalDeviceKey: live.externalDeviceKey }
    : undefined)
  const definitions = new Map(points.data?.map(p => [p.pointKey, p]))
  const fields =
    live?.fields ??
    Object.entries(live?.logicalPoints ?? {}).map(([key, point]) => ({
      key,
      label: key,
      physicalKey: live?.pointMap?.[key] ?? key,
      type: definitions.get(live?.pointMap?.[key] ?? key)?.type,
      value: point?.value,
      unit: '',
      quality: point?.quality,
    }))
  const placement = live?.placementId
  const focus = useQuery({
    queryKey: ['linkage-focus', placement],
    enabled: !!placement && live?.formalScene === 'available',
    retry: false,
    // 正式目录登记的全部布局都参与发现：内置两块沿用固定路由，其余布局经 /twin/scene?layout= 进入。
    queryFn: async ({ signal }) => {
      // 布局清单接口直接返回 { layouts }，没有联动接口那样的 data 包裹，不能走解 data 的 get()。
      const { layouts } = await apiClient.get<{ layouts: { id: string; slots: unknown[] }[] }>(
        '/formal-scene/layouts',
        { signal },
      )
      for (const { id } of layouts.filter((layout) => layout.slots.length)) {
        const data = await get<{ states: Live[] }>(
          base + 'snapshot?view=scene&layoutId=' + encodeURIComponent(id),
          signal,
        )
        if (data.states.some((s) => s.placementId === placement))
          return boards[id]
            ? `/twin/${boards[id]}?focusPlacement=${placement}`
            : `/twin/scene?layout=${encodeURIComponent(id)}&focusPlacement=${placement}`
      }
      return null
    },
  })
  return (
    <article className="panel hero">
      <div className="herohead">
        <div>
          <h2>{entry.instance.name}</h2>
          <small>{entry.path}</small>
        </div>
        {focus.data && (
          <a className="smallbtn" href={focus.data}>
            在大屏中聚焦查看 ↗
          </a>
        )}
      </div>
      <div className="band">
        <div>
          <div className="strap">实时状态与联调 · {live ? sourceNames[live.sourceMode] : '无活动端点'}</div>
          <strong className="state">{error ? '连接中断' : live ? label(live.state) : '尚未关联设备'}</strong>
          <span className="reading mono">
            {live?.profileKey === 'jet_fan' && live.logicalPoints?.rpm
              ? live.logicalPoints.rpm.value + ' RPM'
              : nameWithKey(device?.name, live?.externalDeviceKey || '—')}
          </span>
        </div>
        {live && ['jet_fan', 'lane_indicator'].includes(live.profileKey) && <Instrument live={live} />}
      </div>
      {error && <p className="notice">{error}</p>}
      {live && live.diagnostic !== 'bound' && (
        <p className="notice" role="alert">
          绑定诊断异常（{live.diagnostic}）：
          {diagnosticReasons[live.diagnostic] ?? '请核对装配与设备绑定配置。'}
        </p>
      )}
      {live && (
        <>
          <div className="subsection">
            <div className="between block-title">
              <h3>逻辑点位</h3>
              <small>
                质量 {qualityLabel(live.quality)} · 采样{' '}
                {live.sampleAt ? new Date(live.sampleAt).toLocaleTimeString('zh-CN') : '尚无采样'}
              </small>
            </div>
            {live.quality !== 'good' && (
              <p className="notice">
                {live.state === 'offline'
                  ? '端点离线'
                  : live.state === 'stale'
                    ? '必需点已过期'
                    : '点位输入无效'}
                ，保留最近读数。
              </p>
            )}
            <table className="points">
              <thead>
                <tr>
                  {['逻辑点名', '物理点位', '实时值', '质量戳'].map((k) => (
                    <th key={k}>{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {fields.map((p) => {
                  const label = pointName(p.label, p.key)
                  const physicalName = pointName(definitions.get(p.physicalKey)?.name, p.physicalKey)
                  return (
                    <tr key={p.key}>
                      <td>
                        {label}
                        {label !== p.key && <small> {p.key}</small>}
                      </td>
                      <td>{nameWithKey(physicalName, p.physicalKey)}</td>
                      <td>{formatPointValue({ pointKey: p.key, type: p.type, unit: p.unit }, p.value)}</td>
                      <td>
                        <span className={'tag ' + (p.quality === 'stale' ? 'warn' : (p.quality ?? 'dim'))}>
                          {qualityLabel(p.quality)}
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {['jet_fan', 'lane_indicator'].includes(live.profileKey) && (
            <Controls
              key={live.id + '-' + live.activeEndpointId}
              live={live}
              entry={entry}
              connected={!error}
            />
          )}
          {['jet_fan', 'lane_indicator'].includes(live.profileKey) &&
            live.sourceMode === 'simulator' &&
            live.diagnostic === 'bound' && <Simulator key={live.activeEndpointId} live={live} />}
        </>
      )}
    </article>
  )
}
