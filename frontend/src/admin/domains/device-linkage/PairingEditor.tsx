import { useState } from 'react'
import type { DeviceEndpoint } from '../../../../../src/device-runtime-contract'
import {
  legacyPairing,
  matchesPhysicalPoint,
  type ActionBinding,
  type BusinessPoint,
  type Pairing,
} from '../../../../../src/device-binding-rules'
import { message, nameWithKey, usePhysicalCatalog, useRaw } from '@shared/physical/workbench'
import { usePhysicalDictionaries } from '@shared/physical/dictionaries'

const slots = {
  rotate: ['radPerSec', 'number', '旋转'],
  visibility: ['visible', 'boolean', '可见性'],
  fault_highlight: ['active', 'boolean', '故障高亮'],
} as const
export default function PairingEditor({
  endpoint,
  profile,
  config,
  change,
}: {
  endpoint: DeviceEndpoint
  profile: string
  config?: Pairing
  change: (p: Pairing) => void
}) {
  const [open, setOpen] = useState(false),
    [notice, report] = useState('')
  const { formatPointValue, pointName, types } = usePhysicalDictionaries()
  const address = {
    driverKind: endpoint.driverKind,
    sourceId: endpoint.sourceInstanceId,
    externalDeviceKey: endpoint.externalDeviceKey,
  }
  const { devices, device, points: defs } = usePhysicalCatalog(address)
  const raw = useRaw(open ? address : undefined, () => {
    void devices.refetch()
    void defs.refetch()
  })
  const driverLabel = { simulator: '模拟', gateway: '网关' }[address.driverKind] ?? address.driverKind
  const deviceName = `${device?.name ?? address.externalDeviceKey}（${driverLabel}）`
  const directory = (defs.data ?? []).filter((d) => !d.retired)
  const pairs = config ?? legacyPairing(profile, endpoint.pointMap, directory),
    points = pairs.pointBindings,
    actions = pairs.actionBindings
  const setPoints = (p: BusinessPoint[]) => change({ ...pairs, pointBindings: p }),
    setActions = (a: ActionBinding[]) => change({ ...pairs, actionBindings: a })
  const editPoint = (i: number, data: Partial<BusinessPoint>) =>
    setPoints(points.map((p, j) => (i === j ? { ...p, ...data } : p)))
  const editAction = (i: number, data: Partial<ActionBinding>) =>
    setActions(actions.map((a, j) => (i === j ? { ...a, ...data } : a)))
  const referenced = (k: string) =>
    actions.some(
      (a) =>
        Object.values(a.inputs).includes(k) ||
        (a.template === 'jet_fan' && ['running', 'direction'].includes(k)),
    )
  const newPoint = () => {
    const def = directory.find((d) => !points.some((p) => p.physicalKey === d.pointKey)) ?? directory[0]
    setPoints([
      ...points,
      {
        key: '',
        label: def ? pointName(def.name, def.pointKey) : '',
        physicalKey: def?.pointKey ?? '',
        type: def?.type ?? 'number',
        unit: def?.unit ?? '',
        requiredForState: false,
      },
    ])
  }
  return (
    <details
      className="subsection pairing-editor"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>自由业务点位配对与 3D 动作</summary>
      {open && (
        <>
          <div className="actions">
            {[
              ['', '空白自定义监测'],
              ['jet_fan', '射流风机'],
              ['lane_indicator', '车道指示器'],
            ].map(([k, v]) => (
              <button key={k} onClick={() => change(legacyPairing(k, {}, directory))}>
                {v}初始化
              </button>
            ))}
          </div>
          <p role="alert">{notice || (defs.error && message(defs.error)) || raw.error}</p>
          <h3>自由业务点位配对</h3>
          {points.map((p, i) => {
            const sample = raw.states[address.externalDeviceKey]?.points[p.physicalKey],
              value = sample?.value
            const mapped =
              p.map?.kind === 'scale'
                ? typeof value === 'number'
                  ? value * p.map.factor + p.map.offset
                  : undefined
                : p.map?.kind === 'enum'
                  ? p.map.values[String(value)]
                  : value
            const def = directory.find((d) => d.pointKey === p.physicalKey)
            return (
              <fieldset key={i}>
                <legend>{p.label || p.key || '新业务点位'}</legend>
                {defs.isSuccess && !matchesPhysicalPoint(p, def) && (
                  <p className="notice">物理点位缺失或转换与目录不匹配</p>
                )}
                {(!p.key || points.some((other, j) => j !== i && p.key === other.key)) && (
                  <p className="notice">请填写绑定内唯一的业务键</p>
                )}
                <div className="fields">
                  <label>
                    业务键
                    <input
                      value={p.key}
                      onChange={(e) => {
                        if (referenced(p.key)) return report('请先解除此点位的动作槽。')
                        editPoint(i, { key: e.target.value })
                      }}
                    />
                  </label>
                  <label>
                    显示名
                    <input value={p.label} onChange={(e) => editPoint(i, { label: e.target.value })} />
                  </label>
                  <label>
                  物理点位
                    <select
                      value={p.physicalKey}
                      onChange={(e) => editPoint(i, { physicalKey: e.target.value })}
                    >
                      <option value="">选择物理点位</option>
                      {!def && p.physicalKey && (
                        <option value={p.physicalKey}>{p.physicalKey}（缺失）</option>
                      )}
                      {directory.map((d) => (
                        <option key={d.pointKey} value={d.pointKey}>
                          {deviceName} · {nameWithKey(pointName(d.name, d.pointKey), d.pointKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    业务类型
                    <select
                      value={p.type}
                      onChange={(e) => editPoint(i, { type: e.target.value, map: undefined })}
                    >
                      {types.map(({ key, label }) => (
                        <option key={key} value={key}>{label} ({key})</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    单位
                    <input value={p.unit} onChange={(e) => editPoint(i, { unit: e.target.value })} />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={p.requiredForState}
                      onChange={(e) => editPoint(i, { requiredForState: e.target.checked })}
                    />
                    状态必需
                  </label>
                  <label>
                    转换方式
                    <select
                      value={p.map?.kind ?? ''}
                      onChange={(e) =>
                        editPoint(i, {
                          map:
                            e.target.value === 'scale'
                              ? { kind: 'scale', factor: 1, offset: 0 }
                              : e.target.value === 'enum'
                                ? { kind: 'enum', values: {} }
                                : undefined,
                        })
                      }
                    >
                      <option value="">直连</option>
                      {p.type === 'number' && <option value="scale">数值缩放</option>}
                      <option value="enum">枚举映射</option>
                    </select>
                  </label>
                  {p.map?.kind === 'scale' &&
                    (['factor', 'offset'] as const).map((k) => (
                      <label key={k}>
                        {k}
                        <input
                          type="number"
                          step="any"
                          value={p.map?.[k]}
                          onChange={(e) =>
                            editPoint(i, {
                              map: {
                                ...(p.map as Extract<BusinessPoint['map'], { kind: 'scale' }>),
                                [k]: Number(e.target.value),
                              },
                            })
                          }
                        />
                      </label>
                    ))}
                  {p.map?.kind === 'enum' &&
                    def?.enumValues?.map((v) => {
                      const map = p.map as Extract<BusinessPoint['map'], { kind: 'enum' }>
                      const update = (s: string) =>
                        editPoint(i, {
                          map: {
                            kind: 'enum',
                            values: {
                              ...map.values,
                              [v]: p.type === 'number' ? Number(s) : p.type === 'boolean' ? s === 'true' : s,
                            },
                          },
                        })
                      return (
                        <label key={v}>
                          {formatPointValue(def, v)} 映射为
                          {p.type === 'boolean' ? (
                            <select
                              value={String(map.values[v] ?? '')}
                              onChange={(e) => update(e.target.value)}
                            >
                              <option value="">选择</option>
                              <option value="true">开启</option>
                              <option value="false">关闭</option>
                            </select>
                          ) : (
                            <input
                              type={p.type === 'number' ? 'number' : 'text'}
                              value={String(map.values[v] ?? '')}
                              onChange={(e) => update(e.target.value)}
                            />
                          )}
                        </label>
                      )
                    })}
                </div>
                <div className="between">
                  <small>
                    原始 {def ? formatPointValue(def, value) : String(value ?? '—')} → 转换{' '}
                    {formatPointValue({ pointKey: p.key, type: p.type, unit: p.unit }, mapped)}
                  </small>
                  <button
                    onClick={() => {
                      if (referenced(p.key)) return report('请先解除此点位的动作槽。')
                      setPoints(points.filter((_, j) => j !== i))
                      report('')
                    }}
                  >
                    删除业务点位
                  </button>
                </div>
              </fieldset>
            )
          })}
          <button onClick={newPoint}>＋ 新增业务点位</button>
          <h3>固定 3D 动作</h3>
          {Object.entries(slots).map(([kind, [slot, type, label]]) => (
            <fieldset key={kind}>
              <legend>
                {label} · {kind}
              </legend>
              {actions.map(
                (a, i) =>
                  a.action === kind && (
                    <div className="fields" key={i}>
                      <label>
                        模型角色
                        <input value={a.role} onChange={(e) => editAction(i, { role: e.target.value })} />
                      </label>
                      <label>
                        {slot}
                        <select
                          value={a.inputs[slot]}
                          onChange={(e) =>
                            editAction(i, { template: undefined, inputs: { [slot]: e.target.value } })
                          }
                        >
                          <option value="">选择业务点位</option>
                          {points
                            .filter(
                              (p) => p.key && (p.type === type || (a.template && a.inputs[slot] === p.key)),
                            )
                            .map((p) => (
                              <option value={p.key} key={p.key}>
                                {p.label} · {p.key}
                              </option>
                            ))}
                        </select>
                      </label>
                      <button onClick={() => setActions(actions.filter((_, j) => j !== i))}>
                        解除动作槽
                      </button>
                    </div>
                  ),
              )}
              <button
                onClick={() =>
                  setActions([
                    ...actions,
                    {
                      action: kind as ActionBinding['action'],
                      role: kind === 'rotate' ? 'rotor' : kind === 'visibility' ? 'indicator' : 'housing',
                      inputs: { [slot]: points.find((p) => p.type === type)?.key ?? '' },
                    },
                  ])
                }
              >
                绑定{label}槽
              </button>
            </fieldset>
          ))}
        </>
      )}
    </details>
  )
}
