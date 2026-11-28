import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Placement } from '@shared/api/spaceApi'
import type {
  EngineeringPlacementObject, EngineeringSpaceObject, PlacementAnchor,
} from '../../../../../src/engineering-objects-contract'
import { assemblyKey, assemblyQueries, ownershipProblem, placementType, requestMessage } from './assembly-api'
import PlacementAssignment from './PlacementAssignment'

function anchorText(anchor: PlacementAnchor | null) {
  if (!anchor) return '未设置'
  if (anchor.kind === 'world') return '隧道坐标 · XYZ ' + anchor.position.join(', ') + ' 米 · 旋转 ' + anchor.rotation.join(', ') + ' 弧度'
  if (anchor.kind === 'space') return '空间参考点 #' + anchor.spaceId + ' · 偏移 ' + anchor.offset.join(', ') +
    ' 米 · 旋转 ' + anchor.rotation.join(', ') + ' 弧度'
  return '线路桩号 · 线路 #' + anchor.lineId + ' · ' + anchor.metres + ' 米 · 横向偏移 ' + anchor.lateral +
    ' 米 · 高程偏移 ' + anchor.vertical + ' 米 · 朝向偏角 ' + anchor.heading + '°'
}

function positioningText(positioning: Placement['positioning']) {
  if (positioning.status === 'resolved' && positioning.position) return '已校验 · XYZ ' + positioning.position.join(', ') + ' 米'
  const candidates = positioning.candidateSegmentIds?.length
    ? ' 候选工程段 ' + positioning.candidateSegmentIds.map(id => '#' + id).join('、') + '。' : ''
  return (positioning.message ?? '定位待处理。') + candidates
}

export default function PlacementDetails({ row, ancestors, roots }: {
  row: EngineeringPlacementObject
  ancestors: EngineeringSpaceObject[]
  roots: EngineeringSpaceObject[]
}) {
  const [editing, setEditing] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'danger' | 'success' }>()
  const client = useQueryClient()
  const location = useQuery(assemblyQueries.positioning(row))
  const pending = row.ownership.status === 'pending'

  async function saved(result: Placement) {
    // The write returns the diagnosis for the same revision; re-read the members and path from EngineeringObjects.
    client.setQueryData(['assembly-positioning', row.ref.id, result.revision], result.positioning)
    await client.invalidateQueries({ queryKey: assemblyKey })
    setEditing(false)
    const status = result.positioning.status
    if (status === 'resolved') setFeedback({ text: '归属已保存，定位已校验。', tone: 'success' })
    else if (status === 'unplaced') setFeedback({ text: '归属已保存，定位锚点尚未设置。', tone: 'success' })
    else setFeedback({ text: '归属已保存，定位待处理。请核对所选工程段和定位锚点后重新保存。', tone: 'danger' })
  }

  async function reload() {
    await client.invalidateQueries({ queryKey: assemblyKey }, { throwOnError: true })
    setEditing(false)
    setFeedback({ tone: 'success', text: '已读取最新摆放。请核对当前归属后再调整。' })
  }

  return <section aria-label="摆放详情">
    <dl className="assembly-facts">
      <dt>摆放类型</dt><dd>{placementType(row)}</dd>
      <dt>模型 ID</dt><dd>#{row.modelId}</dd>
      <dt>修订</dt><dd>{row.revision}</dd>
      <dt>归属</dt><dd>{pending ? '待归属 · ' + ownershipProblem(row.ownership) : ancestors.at(-1)?.name}</dd>
      <dt>定位锚点</dt><dd>{anchorText(row.anchor)}</dd>
      <dt>定位诊断</dt><dd>
        {pending ? '分配工程段后可核对定位。'
          : location.isError ? <>{requestMessage(location.error)} <button className="assembly-link" type="button"
            onClick={() => void location.refetch()}>重试定位读取</button></>
          : location.data ? positioningText(location.data) : '正在读取定位诊断…'}
      </dd>
    </dl>
    {!editing && <button className="btn" type="button" data-variant="primary" onClick={() => {
      setFeedback(undefined)
      setEditing(true)
    }}>调整归属</button>}
    {editing && <PlacementAssignment row={row} ancestors={ancestors} roots={roots} onSaved={saved} onReload={reload}
      onCancel={() => setEditing(false)} />}
    {feedback && <p className="assembly-message" data-tone={feedback.tone} role="status">{feedback.text}</p>}
  </section>
}
