import { useState, type ReactNode } from 'react'
import { Button, Input, Popconfirm, Select, Space as Actions, Table, Tag, type TableColumnsType } from 'antd'
import { Link } from 'react-router-dom'
import type { Placement, Space } from '@shared/api/spaceApi'
import { assemblyObjectHref, engineeringObjectKey, ownershipProblem } from '@shared/navigation/engineeringObjects'
import type { EngineeringBusinessSummary, EngineeringObjectRef } from '../../../../../src/engineering-objects-contract'

export const objectType = { tunnel: '隧道单体', line: '线路', segment: '工程段', placement: '摆放实例' }
export const spaceRef = ({ id, kind }: Space) => ({ id, kind })
export const placementRef = ({ id }: Placement) => ({ id, kind: 'placement' as const })
export const showVector = (values: number[]) => values.map(value => value.toFixed(3)).join('，')
export type Summaries = ReadonlyMap<string, EngineeringBusinessSummary> | undefined
export type Binding = EngineeringBusinessSummary['binding']

export function BusinessType({ object, summaries }: { object: EngineeringObjectRef; summaries: Summaries }) {
  return businessTypeName(object, summaries)
}

const businessTypeName = (object: EngineeringObjectRef, summaries: Summaries) => {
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

/** 删除确认里透出当前业务绑定；已绑定时警示业务实例会变为引用失效。 */
export function bindingWarning(binding: Binding | undefined, name: string) {
  if (binding?.status !== 'bound') return undefined
  return '「' + name + '」已绑定业务实例「' + binding.business.name + '」，删除后该业务实例将变为「引用失效」，可在装配管理重新绑定或清理。'
}

const pageSize = 12
const denseRows = 12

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

export function PlacementRows({ rows, summaries, focusedId, edit, remove, pending = false }: {
  rows: Placement[]; summaries: Summaries; focusedId?: number
  /** 待归属表：多一列说明原因。 */
  pending?: boolean
  edit: (id: number) => void; remove: (row: Placement) => void
}) {
  const dense = rows.length > denseRows
  const [keyword, setKeyword] = useState('')
  const [type, setType] = useState('')
  const [binding, setBinding] = useState('')
  /** 用户翻到的页；筛选条件变化后回到第一页。 */
  const [requested, turn] = useState<number>()
  const summaryOf = (row: Placement) => summaries?.get(engineeringObjectKey(placementRef(row)))
  const bindingState = (row: Placement) => {
    const state = summaryOf(row)?.binding
    return state ? (state.status === 'bound' ? 'bound' : 'invalid') : 'unbound'
  }
  const needle = keyword.trim().toLowerCase()
  const types = [...new Set(rows.map(row => businessTypeName(placementRef(row), summaries)))]
  // 行数多时才按条件筛选；小数据量下整表直接列出。
  const matched = !dense || (!needle && !type && !binding) ? rows : rows.filter(row =>
    (!needle || [row.name, row.model.name, engineeringObjectKey(placementRef(row)),
      row.path.map(item => item.name).join(' ')].join(' ').toLowerCase().includes(needle))
    && (!type || businessTypeName(placementRef(row), summaries) === type)
    && (!binding || bindingState(row) === binding))
  const focusIndex = matched.findIndex(row => row.id === focusedId)
  const current = Math.min(requested ?? (focusIndex < 0 ? 1 : Math.floor(focusIndex / pageSize) + 1),
    Math.max(1, Math.ceil(matched.length / pageSize)))
  const reset = () => turn(undefined)
  return <Table<Placement> className="space-object-table" rowKey="id" size="small" dataSource={matched}
    pagination={{ pageSize, showSizeChanger: false, current: current, onChange: turn }}
    title={dense ? () => <div className="space-object-tools" role="search" aria-label="筛选摆放实例">
      <Input type="search" aria-label="搜索摆放实例" placeholder="名称、模型或编号" allowClear value={keyword}
        onChange={event => { setKeyword(event.target.value); reset() }} />
      {types.length > 1 && <Select aria-label="业务对象类型" value={type} className="space-object-filter"
        onChange={value => { setType(value); reset() }}
        options={[{ value: '', label: '全部类型' }, ...types.map(name => ({ value: name, label: name }))]} />}
      <Select aria-label="业务绑定" value={binding} className="space-object-filter"
        onChange={value => { setBinding(value); reset() }} options={[
          { value: '', label: '全部状态' }, { value: 'bound', label: '已绑定' },
          { value: 'unbound', label: '未绑定' }, { value: 'invalid', label: '引用失效' }]} />
    </div> : undefined}
    onRow={row => ({ className: row.id === focusedId ? 'space-object-focused' : undefined })}
    locale={{ emptyText: '暂无摆放实例' }} columns={columns<Placement>([
      { title: '摆放实例', render: row => <><strong>{row.name}</strong><code className="space-object-ref">{engineeringObjectKey(placementRef(row))}</code></> },
      { title: '装配对象类型', render: () => objectType.placement },
      { title: '业务对象类型', render: row => <BusinessType object={placementRef(row)} summaries={summaries} /> },
      { title: '业务绑定', render: row => <BindingSummary object={placementRef(row)} summaries={summaries} /> },
      ...(pending ? [{ title: '待归属原因', render: (row: Placement) => ownershipProblem(row.ownership) }] : []),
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
        {!row.metaModelId && <Popconfirm title="删除该摆放实例？" description={bindingWarning(summaryOf(row)?.binding, row.name)}
          onConfirm={() => remove(row)}>
          <Button type="link" danger>删除</Button>
        </Popconfirm>}
      </Actions> },
    ])} />
}
