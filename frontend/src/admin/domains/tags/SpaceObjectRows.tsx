import type { ReactNode } from 'react'
import { Button, Popconfirm, Space as Actions, Table, Tag, type TableColumnsType } from 'antd'
import { Link } from 'react-router-dom'
import type { Placement, Space } from '@shared/api/spaceApi'
import { assemblyObjectHref, engineeringObjectKey } from '@shared/navigation/engineeringObjects'
import type { EngineeringBusinessSummary, EngineeringObjectRef } from '../../../../../src/engineering-objects-contract'

export const objectType = { tunnel: '单体', line: '线路', segment: '段', placement: '摆放实例' }
export const spaceRef = ({ id, kind }: Space) => ({ id, kind })
export const placementRef = ({ id }: Placement) => ({ id, kind: 'placement' as const })
export const showVector = (values: number[]) => values.map(value => value.toFixed(3)).join('，')
export type Summaries = ReadonlyMap<string, EngineeringBusinessSummary> | undefined

export function BusinessType({ object, summaries }: { object: EngineeringObjectRef; summaries: Summaries }) {
  const summary = summaries?.get(engineeringObjectKey(object))
  if (!summary) return '—'
  const type = summary.businessType
  if (type?.kind === 'meta-model') return type.name ?? '元模型 #' + type.metaModelId
  return type?.name ?? (object.kind === 'placement' ? '待定型' : '—')
}

export function BindingSummary({ object, summaries }: { object: EngineeringObjectRef; summaries: Summaries }) {
  const summary = summaries?.get(engineeringObjectKey(object))
  if (!summary) return '—'
  const binding = summary.binding
  if (!binding) return <Tag>未绑定</Tag>
  return <><Tag color={binding.status === 'bound' ? 'success' : 'warning'}>
    {binding.status === 'bound' ? '已绑定' : '引用失效'}
  </Tag> <span>{binding.business.name}</span></>
}

const pageSize = 12

function columns<T>(definitions: { title: string; render: (row: T) => ReactNode }[]): TableColumnsType<T> {
  return definitions.map(({ title, render }) => ({
    title,
    key: title,
    onCell: () => ({ role: 'cell', 'data-label': title }),
    render: (_, row) => <div className="space-table-cell">{render(row)}</div>,
  }))
}

export function ChildSpaces({ rows, summaries, select }: {
  rows: Space[]; summaries: Summaries; select: (id: number) => void
}) {
  return <Table<Space> className="space-object-table" rowKey="id" size="small" dataSource={rows}
    pagination={{ pageSize, showSizeChanger: false }} columns={columns<Space>([
      { title: '名称', render: row => <Button type="link" onClick={() => select(row.id)}>{row.name}</Button> },
      { title: '装配对象类型', render: row => objectType[row.kind] },
      { title: '业务对象类型', render: row => <BusinessType object={spaceRef(row)} summaries={summaries} /> },
      { title: '业务绑定', render: row => <BindingSummary object={spaceRef(row)} summaries={summaries} /> },
    ])} />
}

export function PlacementRows({ rows, summaries, focusedId, edit, remove }: {
  rows: Placement[]; summaries: Summaries; focusedId?: number
  edit: (id: number) => void; remove: (row: Placement) => void
}) {
  const focusIndex = rows.findIndex(row => row.id === focusedId)
  const page = focusIndex < 0 ? 1 : Math.floor(focusIndex / pageSize) + 1
  return <Table<Placement> key={focusedId + ':' + page} className="space-object-table" rowKey="id" size="small"
    dataSource={rows} pagination={{ pageSize, defaultCurrent: page, showSizeChanger: false }}
    onRow={row => ({ className: row.id === focusedId ? 'space-object-focused' : undefined })}
    locale={{ emptyText: '暂无摆放实例' }} columns={columns<Placement>([
      { title: '摆放实例', render: row => <><strong>{row.name}</strong><code className="space-object-ref">{engineeringObjectKey(placementRef(row))}</code></> },
      { title: '装配对象类型', render: () => objectType.placement },
      { title: '业务对象类型', render: row => <BusinessType object={placementRef(row)} summaries={summaries} /> },
      { title: '业务绑定', render: row => <BindingSummary object={placementRef(row)} summaries={summaries} /> },
      { title: '归属空间', render: row => row.path.map(item => item.name).join(' / ') || '待归属' },
      { title: '模型与版本', render: row => <Actions wrap>
        <Link to={'/models/' + row.modelId}>{row.model.name}</Link>
        {row.resource && <Link to={'/mesh-manager?modelId=' + row.modelId + '&placementId=' + row.id + '&versionId=' + row.resource.id}>
          {row.resource.version} · {row.resource.meshCount} 个网格
        </Link>}
      </Actions> },
      { title: '定位', render: row => row.positioning.position ? showVector(row.positioning.position) : row.positioning.message },
      { title: '操作', render: row => <Actions wrap>
        <Button type="link" onClick={() => edit(row.id)}>调整归属与定位</Button>
        <a href={assemblyObjectHref(placementRef(row))}>查看装配详情</a>
        {!row.metaModelId && <Popconfirm title="删除该摆放实例？" onConfirm={() => remove(row)}>
          <Button type="link" danger>删除</Button>
        </Popconfirm>}
      </Actions> },
    ])} />
}
