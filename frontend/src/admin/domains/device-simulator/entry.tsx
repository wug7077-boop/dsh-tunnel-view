import { useEffect, useState } from 'react'
import { policySaveRevision, reconcilePolicy, samePolicy, type PolicyDraft, type Scenario } from './policy-draft'
import { useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import type { PointDefinition } from '../../../../../src/data-sources-contract'
import type { DeviceSample, Point } from '../../../../../src/device-state-rules'
import {
  Badge,
  Field,
  Modal,
  PhysicalName,
  Section,
  message,
  mount,
  mutate,
  queryString,
  useEvents,
  useRows,
  type Source,
} from '@shared/physical/workbench'
import { usePhysicalDictionaries } from '@shared/physical/dictionaries'
const base = '/device-simulator/'
const receipts = { success: '成功', failure: '失败', delayed: '延迟', late: '晚到', drop: '丢回执' }
const scenarios = {
  normal: '恢复正常',
  emergency_smoke: '应急排烟',
  batch_fault: '批量故障',
  batch_offline: '批量离线',
}
type SimSource = Source & { scenario: Scenario; managed?: boolean }
type Device = DeviceSample & {
  name: string
  externalDeviceKey: string
  revision: number
  subscriptions: number
}
type Def = PointDefinition & { revision: number }
const recommendedPoints = new Map<string, { type: Def['type']; unit?: string; enumValues?: string[] }>([
  ['running', { type: 'boolean' }],
  ['direction', { type: 'enum', enumValues: ['forward', 'reverse'] }],
  ['rpm', { type: 'number', unit: 'rpm' }],
  ['fault', { type: 'boolean' }],
  ['mode', { type: 'enum', enumValues: ['forward', 'prohibited', 'reverse', 'off'] }],
  ['bearing_temp', { type: 'number', unit: '°C' }],
  ['motor_current', { type: 'number', unit: 'A' }],
  ['power_voltage', { type: 'number', unit: 'V' }],
  ['coPpm', { type: 'number', unit: 'ppm' }],
])
const defaultInitialValue = (type: Def['type']) => type === 'number' ? '0' : type === 'boolean' ? 'false' : ''
type Log = {
  sourceId: string
  externalDeviceKey: string
  commandId: string
  phase: string
  request?: string
  ts: number
}
type ConsoleForm =
  | { kind: 'device'; device?: Device }
  | { kind: 'point'; externalDeviceKey: string; definition?: Def }

function DeviceForm({
  device,
  close,
  save,
}: {
  device?: Device
  close: () => void
  save: (externalDeviceKey: string, data: object) => Promise<void>
}) {
  return (
    <Modal
      title={device ? '编辑设备' : '新建虚拟设备'}
      close={close}
      submit={(f) =>
        save(String(f.get('externalDeviceKey')), {
          name: String(f.get('name')).trim(),
          ...(device ? { expectRevision: device.revision } : { template: f.get('template') }),
        })
      }
    >
      <Field label="设备键">
        <input
          name="externalDeviceKey"
          required
          defaultValue={device?.externalDeviceKey}
          readOnly={!!device}
          placeholder="fan-k100"
        />
      </Field>
      <Field label="设备名称">
        <input name="name" required defaultValue={device?.name} placeholder="左洞 K1+100 轴流风机" />
      </Field>
      {!device && (
        <Field label="初始化模板">
          <select name="template">
            <option value="">空白自定义设备</option>
            <option value="jet_fan">射流风机</option>
            <option value="lane_indicator">车道指示器</option>
            <option value="co_sensor">CO 传感器</option>
          </select>
        </Field>
      )}
    </Modal>
  )
}
function PointForm({
  definition,
  close,
  save,
}: {
  definition?: Def
  close: () => void
  save: (data: object) => Promise<void>
}) {
  const previousWave = definition?.fluctuation
  const defaultWaveRange = { min: '0', max: '100', step: '1' }
  const { accessModes, standardPoints, types } = usePhysicalDictionaries()
  const [type, setType] = useState<Def['type']>(definition?.type ?? 'number'),
    [pointKey, setPointKey] = useState(definition?.pointKey ?? ''),
    [pointName, setPointName] = useState(definition?.name ?? ''),
    [unit, setUnit] = useState(definition?.unit ?? ''),
    [initial, setInitial] = useState(String(definition?.initialValue ?? defaultInitialValue(definition?.type ?? 'number'))),
    [initialEdited, setInitialEdited] = useState(false),
    [wave, setWave] = useState(!!previousWave && previousWave.enabled !== false),
    [waveRange, setWaveRange] = useState(previousWave
      ? { min: String(previousWave.min), max: String(previousWave.max), step: String(previousWave.step) }
      : defaultWaveRange),
    [waveRangeEdited, setWaveRangeEdited] = useState(false),
    [enumItems, setEnumItems] = useState(
      definition?.enumValues?.map((value) => ({ value, allowEmpty: value === '' })) ?? [{ value: '', allowEmpty: false }],
    )
  function chooseStandard(key: string) {
    const option = standardPoints.find(item => item.key === key)
    if (!option) return
    setPointKey(option.key)
    setPointName(option.label)
    const recommended = recommendedPoints.get(key)
    const nextType = recommended?.type ?? 'number'
    const keepNumberDraft = type === 'number' && nextType === 'number'
    setType(nextType)
    setUnit(recommended?.unit ?? '')
    if (!keepNumberDraft || !initialEdited) {
      setInitial(recommended?.enumValues?.[0] ?? defaultInitialValue(nextType))
      setInitialEdited(false)
    }
    if (!keepNumberDraft || !waveRangeEdited) resetWave()
    setEnumItems(recommended?.enumValues?.map(value => ({ value, allowEmpty: false })) ?? [{ value: '', allowEmpty: false }])
  }
  function resetWave() {
    setWave(false)
    setWaveRange(defaultWaveRange)
    setWaveRangeEdited(false)
  }
  function editInitial(value: string) {
    setInitial(value)
    setInitialEdited(true)
  }
  return (
    <Modal
      title={definition ? '编辑点位' : '新增点位'}
      close={close}
      submit={async (f) => {
        const get = (k: string) => String(f.get(k) ?? '')
        const initial = get('initialValue')
        const enumValues = enumItems.map(({ value }) => value)
        if (type === 'enum') {
          if (!enumItems.length || enumItems.some(({ value, allowEmpty }) => value === '' && !allowEmpty))
            throw new Error('请填写每个枚举项。')
          if (new Set(enumValues).size !== enumValues.length) throw new Error('枚举项不能重复。')
          if (!enumValues.includes(initial)) throw new Error('初始值须包含在枚举集中。')
        }
        await save({
          pointKey: get('pointKey'),
          name: get('name').trim(),
          type,
          unit: get('unit'),
          access: get('access'),
          initialValue:
            type === 'number' ? Number(initial) : type === 'boolean' ? initial === 'true' : initial,
          quality: definition?.quality,
          enumValues: type === 'enum' ? enumValues : undefined,
          fluctuation:
            wave && type === 'number'
              ? { min: Number(waveRange.min), max: Number(waveRange.max), step: Number(waveRange.step) }
              : previousWave && { ...previousWave, enabled: false },
          expectRevision: definition?.revision ?? 0,
        })
      }}
    >
      {!definition && (
        <Field label="从标准点位词典快捷选用">
          <select defaultValue="" onChange={(e) => chooseStandard(e.target.value)}>
            <option value="">选择标准点位</option>
            {standardPoints.map(({ key, label }) => <option key={key} value={key}>{key} · {label}</option>)}
          </select>
        </Field>
      )}
      <Field label="点位键名">
        <input name="pointKey" required value={pointKey} onChange={(e) => setPointKey(e.target.value)} readOnly={!!definition} />
      </Field>
      <Field label="点位名称">
        <input name="name" required value={pointName} onChange={(e) => setPointName(e.target.value)} />
      </Field>
      <Field label="点位类型">
        <select value={type} disabled={!!definition} onChange={(e) => {
          const next = e.target.value as Def['type']
          setType(next)
          setInitial(defaultInitialValue(next))
          setInitialEdited(false)
          if (next !== 'number') resetWave()
        }}>
          {types.map(({ key, label }) => (
            <option key={key} value={key}>
              {label} ({key})
            </option>
          ))}
        </select>
      </Field>
      <Field label="单位">
        <input name="unit" value={unit} onChange={(e) => setUnit(e.target.value)} />
      </Field>
      <Field label="访问权限">
        <select name="access" defaultValue={definition?.access ?? 'ro'}>
          {accessModes.map(({ key, full }) => <option key={key} value={key}>{full}</option>)}
        </select>
      </Field>
      {type === 'enum' && (
        <fieldset className="enum-values">
          <legend>枚举项</legend>
          {enumItems.map(({ value, allowEmpty }, i) => (
            <div className="row" key={i}>
              <Field label={`枚举项 ${i + 1}`}>
                <input
                  required={!allowEmpty}
                  placeholder={allowEmpty ? '（空字符串）' : undefined}
                  value={value}
                  onChange={(e) => {
                    const next = e.target.value
                    setEnumItems((items) => items.map((item, index) => index === i ? { ...item, value: next } : item))
                  }}
                />
              </Field>
              <button
                type="button"
                aria-label={`删除枚举项 ${i + 1}`}
                onClick={() => setEnumItems((items) => items.filter((_, index) => index !== i))}
              >
                删除
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setEnumItems((items) => [...items, { value: '', allowEmpty: false }])}>
            ＋ 添加枚举项
          </button>
        </fieldset>
      )}
      <Field label="初始值">
        {type === 'boolean' ? (
          <select name="initialValue" value={initial} onChange={(e) => editInitial(e.target.value)}>
            <option value="false">关闭 (false)</option>
            <option value="true">开启 (true)</option>
          </select>
        ) : (
          <input
            name="initialValue"
            type={type === 'number' ? 'number' : 'text'}
            step="any"
            required={type === 'number'}
            value={initial}
            onChange={(e) => editInitial(e.target.value)}
          />
        )}
      </Field>
      {type === 'number' && (
        <>
          <label className="check">
            <input type="checkbox" checked={wave} onChange={(e) => setWave(e.target.checked)} />
            <span>自动波动</span>
          </label>
          {wave &&
            (['min', 'max', 'step'] as const).map((k, i) => (
              <Field key={k} label={['最小值', '最大值', '步长'][i]}>
                <input
                  type="number"
                  name={k}
                  step="any"
                  required
                  value={waveRange[k]}
                  onChange={(e) => {
                    const value = e.target.value
                    setWaveRange(range => ({ ...range, [k]: value }))
                    setWaveRangeEdited(true)
                  }}
                />
              </Field>
            ))}
        </>
      )}
    </Modal>
  )
}
function PointRow({
  def,
  point,
  write,
  edit,
  remove,
  fluctuate,
}: {
  def: Def
  point?: Point
  write: (v: unknown, q: string) => Promise<void>
  edit: () => void
  remove: () => void
  fluctuate: () => void
}) {
  const { accessLabel, formatPointValue, pointName, pointTypeLabel, qualities } = usePhysicalDictionaries()
  const name = pointName(def.name, def.pointKey)
  const access = accessLabel(def.access)
  const value = point?.value ?? def.initialValue,
    quality = point?.quality ?? 'stale'
  const [draft, setDraft] = useState<string | null>(null)
  const apply = async () => {
    if (draft !== null) {
      const val = def.type === 'number' ? Number(draft) : draft
      setDraft(null)
      if (draft !== '' || def.type === 'string') await write(val, quality)
    }
  }
  return (
    <tr>
      <td data-label="物理点位">
        <div>
          <PhysicalName name={name} identifier={def.pointKey} />
          <small>
            {pointTypeLabel(def)} · <span title={access.full}>{access.label}</span>
          </small>
        </div>
      </td>
      <td data-label="输出值">
        <div className="controls">
          {def.type === 'boolean' ? (
            <label className="check">
              <input
                aria-label={name + '输出'}
                type="checkbox"
                checked={value === true}
                onChange={(e) => write(e.target.checked, quality)}
              />
              <span>{formatPointValue(def, value)}</span>
            </label>
          ) : def.type === 'enum' ? (
            <div className="segment">
              {def.enumValues?.map((v) => (
                <button key={v} aria-pressed={v === value} onClick={() => write(v, quality)}>
                  {formatPointValue(def, v)}
                </button>
              ))}
            </div>
          ) : (
            <>
              {def.type === 'number' && (
                <input
                  type="range"
                  aria-label={name + '滑块'}
                  min={def.fluctuation?.min ?? Math.min(0, Number(value))}
                  max={def.fluctuation?.max ?? Math.max(100, Number(value))}
                  step={def.fluctuation?.step ?? 'any'}
                  value={Number(value)}
                  onChange={(e) => write(Number(e.target.value), quality)}
                />
              )}
              <div className="measurement">
                <input
                  aria-label={name + '输出'}
                  type={def.type === 'number' ? 'number' : 'text'}
                  step="any"
                  value={draft ?? String(value ?? '')}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={apply}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur()
                  }}
                />
                {def.type === 'number' && def.unit && <small>{def.unit}</small>}
              </div>
            </>
          )}
        </div>
      </td>
      <td data-label="质量">
        <select aria-label={name + '质量'} value={quality} onChange={(e) => write(value, e.target.value)}>
          {qualities.map(({ key, label }) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
      </td>
      <td data-label="自动波动">
        {def.type === 'number' ? (
          <label className="check">
            <input
              aria-label={name + '自动波动'}
              type="checkbox"
              checked={!!def.fluctuation && def.fluctuation.enabled !== false}
              onChange={fluctuate}
            />
            <span>波动</span>
          </label>
        ) : (
          '—'
        )}
      </td>
      <td data-label="操作">
        <div className="row">
          <button onClick={edit}>编辑</button>
          <button className="danger" onClick={remove}>删除点位</button>
        </div>
      </td>
    </tr>
  )
}
function Policy({
  source,
  refresh,
  report,
}: {
  source: SimSource
  refresh: () => Promise<void>
  report: (text: string) => void
}) {
  const [edit, setEdit] = useState<PolicyDraft | null>(null)
  const [pending, setPending] = useState(false)
  useEffect(() => setEdit((current) => reconcilePolicy(current, source)), [source])
  const draft = edit?.draft ?? source.scenario
  const conflict = edit !== null && edit.revision !== source.revision
  function change(next: Scenario) {
    const base = edit?.base ?? source.scenario
    const dirty = !samePolicy(next, base)
    setEdit(dirty ? { revision: edit?.revision ?? source.revision, base, draft: next } : null)
  }
  async function save(next: Scenario, overwrite = false) {
    const revision = policySaveRevision(edit, source, overwrite)
    if (revision === null || pending) return
    change(next)
    setPending(true)
    try {
      await mutate(base + 'sources', 'put', {
        id: source.id,
        name: source.name,
        enabled: source.enabled,
        expectRevision: revision,
        scenario: {
          ...source.scenario,
          receipt: next.receipt,
          acceptanceDelayMs: next.acceptanceDelayMs,
          delayMs: next.delayMs,
        },
      })
      await refresh()
      setEdit(null)
      report('已保存回执策略')
    } catch (e) {
      report(message(e))
      await refresh()
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="fields">
      <Field label="回执策略">
        <select
          disabled={!source.enabled || pending || conflict}
          value={draft.receipt}
          onChange={(e) => save({ ...draft, receipt: e.target.value })}
        >
          {Object.entries(receipts).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </Field>
      {(['acceptanceDelayMs', 'delayMs'] as const).map((key, i) => (
        <Field key={key} label={['受理延迟（毫秒）', '回执延迟（毫秒）'][i]}>
          <input
            type="number"
            min="0"
            max="300000"
            disabled={!source.enabled || pending}
            value={draft[key]}
            onChange={(e) => change({ ...draft, [key]: Number(e.target.value) })}
          />
        </Field>
      ))}
      <button disabled={pending || policySaveRevision(edit, source) === null} onClick={() => save(draft)}>
        保存延迟
      </button>
      {!source.enabled && edit && (
        <span role="alert">该源已被其他会话停用，草稿已本地保留，重新启用后可保存。</span>
      )}
      {source.enabled && conflict && (
        <>
          <span role="alert">远端策略已更新，当前草稿已保留。</span>
          <span>
            远端 r{source.revision} · {receipts[source.scenario.receipt as keyof typeof receipts]} ·
            受理延迟 {source.scenario.acceptanceDelayMs} 毫秒 · 回执延迟 {source.scenario.delayMs} 毫秒 ·
            网关{source.scenario.gatewayAcceptance === false ? '拒绝受理' : '允许受理'}
          </span>
          <button disabled={pending} onClick={() => save(draft, true)}>
            基于最新 r{source.revision} 覆盖保存
          </button>
        </>
      )}
      {edit && (
        <button disabled={pending} onClick={() => setEdit(null)}>
          放弃草稿并重新加载最新策略
        </button>
      )}
    </div>
  )
}
function Console({ source, report }: { source: SimSource; report: (s: string) => void }) {
  const client = useQueryClient(),
    sourceId = source.id,
    q = queryString({ sourceId }),
    devices = useRows<Device>(base + 'devices' + q),
    logs = useRows<Log>(base + 'command-log' + q)
  const [chosen, choose] = useState(''),
    [form, setForm] = useState<ConsoleForm>(),
    [samples, setSamples] = useState<Record<string, DeviceSample>>({})
  const dev = devices.data?.find((d) => d.externalDeviceKey === chosen) ?? devices.data?.[0],
    externalDeviceKey = dev?.externalDeviceKey ?? ''
  const defs = useRows<Def>(base + 'point-definitions' + queryString({ sourceId, externalDeviceKey }), !!dev)
  const sample = samples[externalDeviceKey] ?? dev
  const history = (logs.data ?? []).filter((e) => e.externalDeviceKey === externalDeviceKey)
  const phases = {
    received: '收到请求',
    accepted: '已受理',
    success: '执行成功',
    failure: '执行失败',
    drop: '丢回执',
    rejected: '拒绝受理',
    writePoint: '写点完成',
  }
  const stream = useEvents(base + 'stream' + q, {
    snapshot: (rows: DeviceSample[]) => {
      setSamples(Object.fromEntries(rows.map((s) => [s.deviceId, s])))
      void logs.refetch()
      void devices.refetch()
      if (dev) void defs.refetch()
    },
    sample: (s: DeviceSample) => setSamples((prev) => ({ ...prev, [s.deviceId]: s })),
    command: () => void logs.refetch(),
  })
  useEffect(() => {
    // An external disable closes the stream. Re-read the source before attempting to reconnect.
    if (stream) void client.invalidateQueries({ queryKey: ['physical', base + 'sources'] })
  }, [client, stream])
  async function reload() {
    await client.invalidateQueries({ queryKey: ['physical'] })
  }
  async function act(path: string, method: 'put' | 'post' | 'delete', body: object, refresh = true) {
    const result = await mutate(base + path, method, { sourceId, externalDeviceKey, ...body })
    if (refresh) await reload()
    return result
  }
  async function saveDefinition(
    path: 'devices' | 'point-definitions',
    method: 'put' | 'post',
    body: object,
    editing: boolean,
  ) {
    try {
      await act(path, method, body)
    } catch (error) {
      if (!editing || !isAxiosError(error) || error.response?.status !== 409) throw error
      const latest = await (path === 'devices' ? devices : defs).refetch()
      const hint = latest.isSuccess
        ? '已刷新最新数据，请关闭弹窗后重开编辑。'
        : '重读最新数据失败，请稍后重试。'
      throw new Error(`${message(error)} ${hint}`)
    }
  }
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      report('操作已生效')
    } catch (e) {
      report(message(e))
    }
  }
  // POST acknowledges the sample sequence; the console stream carries the complete device values.
  const io = (body: object) => run(() => act('points', 'post', body, false))
  const remove = (title: string, fn: () => Promise<unknown>) => {
    if (window.confirm('确认删除「' + title + '」？')) void run(fn)
  }
  const err = devices.error || defs.error || logs.error
  return (
    <>
      <p role="alert">{stream || (err && message(err))}</p>
      <div className="cols">
        <Section title="虚拟物理设备" aside={<span className="pill">{devices.data?.length ?? 0} 台</span>}>
          <div className="list">
            {devices.data?.map((d) => (
              <button
                key={d.externalDeviceKey}
                className={'item ' + (dev === d ? 'selected' : '')}
                onClick={() => choose(d.externalDeviceKey)}
              >
                <PhysicalName name={d.name} identifier={d.externalDeviceKey} />
                <Badge online={samples[d.externalDeviceKey]?.online ?? d.online} />
                <small>
                  {Object.keys((samples[d.externalDeviceKey] ?? d).points).length} 个点位 · {d.subscriptions}{' '}
                  个活跃订阅
                </small>
              </button>
            ))}
          </div>
          <div className="pad">
            <button onClick={() => setForm({ kind: 'device' })}>＋ 新建虚拟设备</button>
          </div>
        </Section>
        <div className="stack">
          {dev && (
            <Section title={dev.name} aside={<Badge online={!!sample?.online} />}>
              <div className="pad stack">
                <div className="line">
                  <span>
                    <code>{externalDeviceKey}</code> · r{dev.revision}
                  </span>
                  <div className="row">
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={!!sample?.online}
                        onChange={(e) => io({ online: e.target.checked })}
                      />
                      <span>整机在线</span>
                    </label>
                    <button onClick={() => setForm({ kind: 'device', device: dev })}>编辑设备</button>
                    <button
                      className="danger"
                      onClick={() =>
                        remove(dev.name, () => act('devices', 'delete', { expectRevision: dev.revision }))
                      }
                    >
                      删除设备
                    </button>
                  </div>
                </div>
                <div className="line">
                  <h3>实时输出点位</h3>
                  <button onClick={() => setForm({ kind: 'point', externalDeviceKey })}>＋ 新增点位</button>
                </div>
                <table className="table">
                  <thead>
                    <tr>
                      {['物理点位', '输出值', '质量', '自动波动', '操作'].map((t) => (
                        <th key={t}>{t}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {defs.data?.map((d) => (
                      <PointRow
                        key={externalDeviceKey + d.pointKey}
                        def={d}
                        point={sample?.points[d.pointKey]}
                        write={(value, quality) => io({ pointKey: d.pointKey, value, quality })}
                        edit={() => setForm({ kind: 'point', externalDeviceKey, definition: d })}
                        remove={() =>
                          remove(d.name, () =>
                            act('point-definitions', 'delete', {
                              pointKey: d.pointKey,
                              expectRevision: d.revision,
                            }),
                          )
                        }
                        fluctuate={() =>
                          run(() =>
                            act('point-definitions', 'put', {
                              ...d,
                              fluctuation: d.fluctuation
                                ? { ...d.fluctuation, enabled: d.fluctuation.enabled === false }
                                : {
                                    min: Math.min(0, Number(d.initialValue)),
                                    max: Math.max(100, Number(d.initialValue) + 1),
                                    step: 1,
                                  },
                              expectRevision: d.revision,
                            }),
                          )
                        }
                      />
                    ))}
                  </tbody>
                </table>
                {defs.data?.length === 0 && <p className="empty">暂无输出点位</p>}
              </div>
            </Section>
          )}
          <Section title="下行输入 / 执行回执">
            <div className="pad">
              {history.length ? (
                history
                  .slice()
                  .reverse()
                  .map((e, i) => (
                    <div className="entry" key={i}>
                      <time>{new Date(e.ts).toLocaleTimeString()}</time> · <strong>{dev?.name}</strong>{' '}
                      <span className="identifier num">{e.externalDeviceKey}</span> ·{' '}
                      {phases[e.phase] ?? e.phase} {e.request}
                      <p>
                        <code>{e.commandId}</code>
                      </p>
                    </div>
                  ))
              ) : (
                <p className="empty">暂无下行输入</p>
              )}
            </div>
          </Section>
        </div>
      </div>
      {form?.kind === 'device' && (
        <DeviceForm
          device={form.device}
          close={() => setForm(undefined)}
          save={async (key, data) => {
            await saveDefinition(
              'devices', form.device ? 'put' : 'post', { ...data, externalDeviceKey: key }, !!form.device,
            )
            choose(key)
            report('已保存设备')
          }}
        />
      )}
      {form?.kind === 'point' && (
        <PointForm
          definition={form.definition}
          close={() => setForm(undefined)}
          save={async (data) => {
            await saveDefinition(
              'point-definitions', 'put', { ...data, externalDeviceKey: form.externalDeviceKey }, !!form.definition,
            )
            report('已保存点位')
          }}
        />
      )}
    </>
  )
}
function Page() {
  const client = useQueryClient()
  const reload = () => client.invalidateQueries({ queryKey: ['physical'] })
  async function runScenario(sourceId: string, scenario: string) {
    try {
      await mutate(base + 'scenarios', 'post', { sourceId, scenario })
      await reload()
      report('操作已生效')
    } catch (error) {
      report(message(error))
    }
  }
  const sources = useRows<SimSource>(base + 'sources', true, 5000),
    [id, setId] = useState(new URLSearchParams(location.search).get('sourceId') ?? ''),
    [status, report] = useState('')
  const source = sources.data?.find((s) => s.id === id) ?? sources.data?.[0]
  const selector = (
    <Field label="模拟源">
      <select value={source?.id ?? ''} onChange={(e) => setId(e.target.value)}>
        {sources.data?.map((s) => (
          <option value={s.id} key={s.id}>
            {s.name} · {s.id}
          </option>
        ))}
      </select>
    </Field>
  )
  return (
    <div className="physical">
      <small>管理工作台　/　场景运维</small>
      <div className="heading">
        <h1>设备模拟台</h1>
      </div>
      <p className="feedback" role="status">
        {status || (sources.error && message(sources.error))}
      </p>
      {source && (
        <div className="panel pad stack toolbar">
          <div className="source-policy">
            {selector}
            {source.managed === false ? (
              <small>数据源管理离线，可继续现场仿真。</small>
            ) : (
              <Policy source={source} key={source.id} refresh={reload} report={report} />
            )}
          </div>
          {source.enabled && (
            <div className="row">
              <strong>一键演练</strong>
              {Object.entries(scenarios).map(([k, v]) => (
                <button key={k} onClick={() => runScenario(source.id, k)}>
                  {v}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {source?.enabled ? (
        <Console key={source.id} source={source} report={report} />
      ) : (
        <div className="panel pad">
          {!source && selector}
          <p className="empty">
            {source ? '模拟源已停用' : '暂无模拟源'} · <a href="/twin/data-sources">前往数据源管理 ↗</a>
          </p>
        </div>
      )}
    </div>
  )
}
mount('device-simulator-root', <Page />)
