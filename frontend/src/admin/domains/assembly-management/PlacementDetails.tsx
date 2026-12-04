import { useQuery } from '@tanstack/react-query'
import { modelApi } from '@shared/api/models'
import type { Placement } from '@shared/api/spaceApi'
import { currentTwinPath, spaceManagementHref } from '@shared/navigation/engineeringObjects'
import type {
  EngineeringPlacementObject, EngineeringSpaceObject, PlacementAnchor,
} from '../../../../../src/engineering-objects-contract'
import { assemblyQueries, ownershipProblem, placementType, requestMessage } from './assembly-api'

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

export default function PlacementDetails({ row, ancestors }: {
  row: EngineeringPlacementObject
  ancestors: EngineeringSpaceObject[]
}) {
  const location = useQuery(assemblyQueries.positioning(row))
  const model = useQuery({
    queryKey: ['assembly-model', row.modelId],
    queryFn: async () => (await modelApi.get(row.modelId)).data,
  })
  const pending = row.ownership.status === 'pending'
  const current = model.data?.currentVersion ?? model.data?.versions?.find(version => version.isCurrent)
  const metaModel = row.businessType.kind === 'meta-model' ? row.businessType : null

  return <section aria-label="摆放详情">
    <dl className="assembly-facts">
      <dt>摆放类型</dt><dd>{placementType(row)}</dd>
      <dt>模型</dt><dd>
        {model.data ? <>
          <a className="assembly-link" href={'/twin/models#/models/' + row.modelId}>{model.data.name}</a>
          {' · 版本 ' + (current?.version ?? '未发布') + ' · '}<code>#{row.modelId}</code>
        </> : model.isError ? <>{'#' + row.modelId + ' · '}<span role="alert">
          {requestMessage(model.error)} <button className="assembly-link" type="button"
            onClick={() => void model.refetch()}>重试读取模型</button></span></>
          : '#' + row.modelId + ' · 正在读取模型…'}
      </dd>
      {metaModel && <><dt>元模型</dt><dd>
        <a className="assembly-link" href={'/twin/meta-models#/meta-models/' + metaModel.metaModelId}>
          {metaModel.name ?? '元模型 #' + metaModel.metaModelId}</a> · <code>#{metaModel.metaModelId}</code>
      </dd></>}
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
    <div className="assembly-form-actions">
      <a className="btn" data-variant="primary" href={spaceManagementHref(row.ref, currentTwinPath())}>调整归属与定位</a>
      {current && <a className="assembly-link"
        href={'/twin/models#/mesh-manager?modelId=' + row.modelId + '&placementId=' + row.ref.id + '&versionId=' + current.id}>查看网格目录</a>}
    </div>
  </section>
}
