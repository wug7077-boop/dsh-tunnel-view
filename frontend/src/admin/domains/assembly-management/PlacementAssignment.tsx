import { useState, type FormEvent } from 'react'
import { isAxiosError } from 'axios'
import { useMutation, useQuery } from '@tanstack/react-query'
import { parseVector, spaceApi, type Anchor, type Placement } from '@shared/api/spaceApi'
import type {
  EngineeringPlacementObject, EngineeringSpaceObject, PlacementAssignmentInput,
} from '../../../../../src/engineering-objects-contract'
import { assemblyQueries, requestMessage } from './assembly-api'

type AnchorKind = Anchor['kind'] | 'none'
type Assignment = Omit<PlacementAssignmentInput, 'anchor'> & { anchor: Anchor | null }

const fieldText = (data: FormData, name: string) => String(data.get(name) ?? '').trim()

function readAnchor(kind: AnchorKind, data: FormData, lineId: number): Anchor | null {
  if (kind === 'none') return null
  if (kind === 'chainage') {
    const chainage = fieldText(data, 'metres')
    const metres = /^\d+\.\d+$/.test(chainage) ? Number(chainage) : chainage
    return { kind, lineId, metres, lateral: Number(data.get('lateral')), vertical: Number(data.get('vertical')),
      heading: Number(data.get('heading')) }
  }
  const position = parseVector(fieldText(data, 'position'))
  const rotation = parseVector(fieldText(data, 'rotation'))
  return kind === 'world' ? { kind, position, rotation } : { kind, spaceId: Number(data.get('frame')), offset: position, rotation }
}

export default function PlacementAssignment({ row, ancestors, roots, onSaved, onReload, onCancel }: {
  row: EngineeringPlacementObject
  ancestors: EngineeringSpaceObject[]
  roots: EngineeringSpaceObject[]
  onSaved: (placement: Placement) => Promise<void>
  onReload: () => Promise<void>
  onCancel: () => void
}) {
  // Keep the revision and initial anchor captured when the editor opened. A background read must not rebase a draft.
  const [initial] = useState(() => ({ anchor: row.anchor, revision: row.revision }))
  const anchor = initial.anchor
  const [tunnelId, setTunnel] = useState(ancestors[0]?.ref.id ?? (roots.length === 1 ? roots[0].ref.id : 0))
  const [lineId, setLine] = useState(ancestors[1]?.ref.id ?? 0)
  const [segmentId, setSegment] = useState(ancestors[2]?.ref.id ?? 0)
  const [kind, setKind] = useState<AnchorKind>(anchor?.kind ?? 'none')
  const [frameId, setFrame] = useState(anchor?.kind === 'space' ? anchor.spaceId : 0)
  const tunnel = roots.find(item => item.ref.id === tunnelId)
  const lines = useQuery(assemblyQueries.members(tunnel?.ref))
  const line = lines.data?.find(item => item.ref.kind === 'line' && item.ref.id === lineId)
  const segments = useQuery(assemblyQueries.members(line?.ref))
  const segment = segments.data?.find(item => item.ref.kind === 'segment' && item.ref.id === segmentId)
  const frames = [tunnel, line, segment].filter(item => item !== undefined)
  const frame = frames.find(item => item.ref.id === frameId)
  const initialPosition = anchor?.kind === 'space' ? anchor.offset : anchor?.kind === 'world' ? anchor.position : undefined
  const assignment = useMutation({
    mutationFn: async (data: FormData) => {
      if (!line || !segment) throw new Error('请选择有效的目标工程段。')
      const body: Assignment = { spaceId: segment.ref.id, expectRevision: initial.revision, anchor: readAnchor(kind, data, line.ref.id) }
      return (await spaceApi.savePlacement(body, row.ref.id)).data
    },
    onSuccess: onSaved,
  })
  const reload = useMutation({ mutationFn: onReload })
  const conflict = isAxiosError(assignment.error) && assignment.error.response?.status === 409
  const busy = assignment.isPending || reload.isPending
  const failedRead = lines.isError ? lines : segments.isError ? segments : null
  const needsFrame = kind === 'space' && !frame
  const originalFrameOutsideTarget = anchor?.kind === 'space' && !frames.some(item => item.ref.id === anchor.spaceId)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || failedRead || !segment || needsFrame) return
    assignment.mutate(new FormData(event.currentTarget))
  }

  return <form className="assembly-form" onSubmit={submit} aria-label="调整归属">
    <h3>调整归属</h3>
    <fieldset disabled={busy}>
      <div className="assembly-form-fields">
        <label>单体
          <select data-control-kind="input" autoFocus required value={tunnel?.ref.id ?? ''} onChange={event => {
            setTunnel(Number(event.target.value))
            setLine(0)
            setSegment(0)
          }}>
            <option value="">选择单体</option>
            {roots.map(item => <option key={item.ref.id} value={item.ref.id}>{item.name}</option>)}
          </select>
        </label>
        <label>线路
          <select data-control-kind="input" required disabled={!tunnel || !lines.data} value={line?.ref.id ?? ''}
            onChange={event => { setLine(Number(event.target.value)); setSegment(0) }}>
            <option value="">{tunnel && lines.isPending ? '正在读取线路…' : '选择线路'}</option>
            {lines.data?.map(item => <option key={item.ref.id} value={item.ref.id}>{item.name}</option>)}
          </select>
        </label>
        <label>目标工程段
          <select data-control-kind="input" required disabled={!line || !segments.data} value={segment?.ref.id ?? ''}
            onChange={event => setSegment(Number(event.target.value))}>
            <option value="">{line && segments.isPending ? '正在读取工程段…' : '选择工程段'}</option>
            {segments.data?.map(item => <option key={item.ref.id} value={item.ref.id}>{item.name}</option>)}
          </select>
        </label>
      </div>
      {failedRead && <p className="assembly-message" data-tone="danger" role="alert">
        {requestMessage(failedRead.error)} <button className="assembly-link" type="button"
          onClick={() => void failedRead.refetch()}>重试读取选项</button>
      </p>}
      {tunnel && lines.isSuccess && !lines.data.length && <p className="assembly-message">该单体没有线路。</p>}
      {line && segments.isSuccess && !segments.data.length && <p className="assembly-message">该线路没有生效工程段。</p>}
      <div className="assembly-form-fields">
        <label>定位方式
          <select data-control-kind="input" value={kind} onChange={event => setKind(event.target.value as AnchorKind)}>
            <option value="none">暂不定位</option><option value="world">隧道坐标</option>
            <option value="space">空间参考点</option><option value="chainage">线路桩号</option>
          </select>
        </label>
      </div>
      {(kind === 'world' || kind === 'space') && <div className="assembly-form-fields" key={kind}>
        {kind === 'space' && <label>参考空间
          <select data-control-kind="input" name="frame" required value={frame?.ref.id ?? ''}
            onChange={event => setFrame(Number(event.target.value))}>
            <option value="">选择目标段或其上级空间</option>
            {frames.map(item => <option key={item.ref.id} value={item.ref.id}>{item.name}（#{item.ref.id}）</option>)}
          </select>
        </label>}
        <label>{kind === 'space' ? '局部偏移 XYZ（米）' : '位置 XYZ（米）'}
          <input data-control-kind="input" name="position" required placeholder="0, 0, 0"
            defaultValue={anchor?.kind === kind ? initialPosition?.join(', ') : ''} />
        </label>
        <label>旋转 XYZ（弧度）
          <input data-control-kind="input" name="rotation" required
            defaultValue={anchor?.kind === kind ? anchor.rotation.join(', ') : '0, 0, 0'} />
        </label>
      </div>}
      {kind === 'space' && segment && !frame && originalFrameOutsideTarget && <p className="assembly-message">
        原参考空间不在目标工程路径内，请重新选择参考空间。
      </p>}
      {kind === 'chainage' && <>
        <div className="assembly-form-fields">
          <label>工程桩号
            <input data-control-kind="input" name="metres" required placeholder="K8+005 或 8005"
              defaultValue={anchor?.kind === 'chainage' ? anchor.metres : ''} />
          </label>
          <label>横向偏移（米）<input data-control-kind="input" name="lateral" type="number" step="any" required
            defaultValue={anchor?.kind === 'chainage' ? anchor.lateral : 0} /></label>
          <label>高程偏移（米）<input data-control-kind="input" name="vertical" type="number" step="any" required
            defaultValue={anchor?.kind === 'chainage' ? anchor.vertical : 0} /></label>
          <label>朝向偏角（度）<input data-control-kind="input" name="heading" type="number" step="any" required
            defaultValue={anchor?.kind === 'chainage' ? anchor.heading : 0} /></label>
        </div>
        {line && <p className="assembly-message">桩号按「{line.name}」的里程标定及目标工程段校验。</p>}
      </>}
      <div className="assembly-form-actions">
        <button className="btn" data-variant="primary" type="submit" disabled={!segment || needsFrame || Boolean(failedRead)}>
          {assignment.isPending ? '正在保存…' : '保存归属'}
        </button>
        <button className="btn" type="button" onClick={onCancel}>取消</button>
        {conflict && <button className="btn" type="button" onClick={() => reload.mutate()}>读取最新摆放</button>}
      </div>
    </fieldset>
    {(reload.error || assignment.error) && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(reload.error ?? assignment.error)}
    </p>}
  </form>
}
