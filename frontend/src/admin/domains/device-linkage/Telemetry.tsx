import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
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
function Controls({ live, connected }: { live: Live; connected: boolean }) {
  const client = useQueryClient()
  const receiptKey = ['last-device-command', live.id, live.activeEndpointId]
  const [rpm, setRpm] = useState('600'),
    [submitted, setSubmitted] = useState<CommandReceipt>(() =>
      client.getQueryData<CommandReceipt>(receiptKey),
    ),
    [message, setMessage] = useState(''),
    [posting, setPosting] = useState(false)
  const inFlight = useRef(false)
  const fan = live.profileKey === 'jet_fan'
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
  async function send(action: string) {
    if (inFlight.current) return
    inFlight.current = true
    setPosting(true)
    setMessage('')
    try {
      const result = await apiClient.post<{ data: CommandReceipt }>(base + 'commands', {
        bindingId: live.id,
        fingerprint: live.fingerprint,
        clientRequestId: crypto.randomUUID(),
        action,
        ...(fan && action !== 'stop' ? { rpm: Number(rpm) } : {}),
      })
      client.setQueryData(receiptKey, result.data)
      setSubmitted(result.data)
    } catch (e) {
      setMessage(errorText(e) + '；可核对设备状态后手动操作。')
    } finally {
      setPosting(false)
      inFlight.current = false
    }
  }
  return (
    <div className="subsection">
      <h3>控制指令</h3>
      <div className="ctrlbox">
        {fan && (
          <label>
            目标 RPM
            <input type="number" min="0" value={rpm} onChange={(e) => setRpm(e.target.value)} />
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
              !connected ||
              active ||
              live.diagnostic !== 'bound' ||
              live.quality !== 'good' ||
              (fan && v !== 'stop' && (!rpm || Number(rpm) < 0))
            }
            onClick={() => send(v)}
          >
            {n}
          </button>
        ))}
      </div>
      <div className="receipt" role="status">
        {receipt ? (
          <>
            <strong>202 已受理</strong> · <code>{receipt.commandId}</code>
            <div className="timeline">
              {receipt.gatewayAcceptedAt && <span>网关已受理 · 等待设备执行回执</span>}
              <span>
                {receipts[receipt.status]} ({receipt.status})
              </span>
            </div>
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
  const placement = live?.placementId
  const focus = useQuery({
    queryKey: ['linkage-focus', placement],
    enabled: !!placement && live?.formalScene === 'available',
    retry: false,
    queryFn: async ({ signal }) => {
      for (const [layout, path] of [
        ['layout-overview', 'scene-overview'],
        ['layout-work', 'scene-triple'],
      ]) {
        const data = await get<{ states: Live[] }>(base + 'snapshot?view=scene&layoutId=' + layout, signal)
        if (data.states.some((s) => s.placementId === placement))
          return '/twin/' + path + '?focusPlacement=' + placement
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
              : (live?.externalDeviceKey ?? '—')}
          </span>
        </div>
        {live && <Instrument live={live} />}
      </div>
      {error && <p className="notice">{error}</p>}
      {live && (
        <>
          <div className="subsection">
            <div className="between block-title">
              <h3>逻辑点位</h3>
              <small>
                质量 {live.quality} · 采样{' '}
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
                {Object.entries(live.logicalPoints ?? {}).map(([k, p]) => (
                  <tr key={k}>
                    <td>{k}</td>
                    <td>{live.pointMap?.[k] ?? k}</td>
                    <td>{String(p?.value ?? '—')}</td>
                    <td>
                      <span className={'tag ' + (p?.quality === 'stale' ? 'warn' : (p?.quality ?? 'dim'))}>
                        {p?.quality ?? '—'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Controls key={live.id + '-' + live.activeEndpointId} live={live} connected={!error} />
          {live.sourceMode === 'simulator' && live.diagnostic === 'bound' && (
            <Simulator key={live.activeEndpointId} live={live} />
          )}
        </>
      )}
    </article>
  )
}
