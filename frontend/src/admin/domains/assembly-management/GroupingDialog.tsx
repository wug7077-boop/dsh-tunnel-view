import { useState, type ReactNode } from 'react'
import { Modal } from 'antd'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import type {
  AssemblyGrouping, AssemblyGroupingNodeInput, EngineeringObjectDetail,
} from '../../../../../src/engineering-objects-contract'
import {
  assemblyQueries, assemblyTypeName, groupingApi, groupingQueries, refreshGroupings, requestMessage,
} from './assembly-api'

type EditorNode = AssemblyGroupingNodeInput
type ObjectRow = EngineeringObjectDetail
const isDevice = (row: ObjectRow) => row.object.ref.kind === 'placement'
const parentOf = (row: ObjectRow) => row.ancestors.at(-1)?.ref.id ?? null

/** 新分组的草稿；id 为 0 表示尚未保存。 */
const newGrouping = (): AssemblyGrouping => ({
  id: 0, name: '', levels: ['隧道单体', '线路', '设备'], revision: 0,
  nodes: [{ id: -1, parentId: null, name: '隧道单体', devices: [] }],
})

function GroupingManager({ close, edit, remove }: {
  close: () => void
  edit: (row: AssemblyGrouping) => void
  remove: (row: AssemblyGrouping) => void
}) {
  const rows = useQuery(groupingQueries.list)
  return <Modal open title="装配分组" className="assembly-management-dialog assembly-dialog-manager" width={880}
    onCancel={close} footer={<div className="assembly-dialog-foot">
      <button className="btn assembly-mode" data-variant="primary" type="button" onClick={() => edit(newGrouping())}>新建分组</button>
      <button className="btn assembly-mode" type="button" onClick={close}>关闭</button>
    </div>}>
    <p className="assembly-dialog-note">除「空间对象」外，分组都保存在数据里，可随时增删改；一台设备可以出现在多个分组中。</p>
    {rows.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(rows.error)} <button type="button" className="assembly-link" onClick={() => void rows.refetch()}>重试读取</button>
    </p>}
    {rows.isPending && <p className="assembly-message" role="status">正在读取分组…</p>}
    {rows.data?.length ? <table className="table assembly-grouping-table" aria-label="装配分组">
      <thead><tr><th scope="col">名称</th><th scope="col">层级</th><th scope="col">节点</th><th scope="col">设备</th><th scope="col">操作</th></tr></thead>
      <tbody>{rows.data.map(row => <tr key={row.id}>
        <td data-label="名称"><button type="button" className="assembly-link" onClick={() => edit(row)}>{row.name}</button></td>
        <td data-label="层级">{row.levels.join(' › ')}</td>
        <td data-label="节点">{row.nodes.length}</td>
        <td data-label="设备">{new Set(row.nodes.flatMap(node => node.devices)).size}</td>
        <td data-label="操作"><div className="assembly-row-actions">
          <button className="btn assembly-mode" type="button" onClick={() => edit(row)}>编辑</button>
          <button className="btn assembly-mode" data-variant="danger" type="button" onClick={() => remove(row)}>删除</button>
        </div></td>
      </tr>)}</tbody>
    </table> : rows.isSuccess && <p className="assembly-message">暂无动态分组。</p>}
  </Modal>
}

/** 删除确认。删除只移除分组定义，不动设备和业务资料。修订以最近一次载入的最新值为准。 */
function RemoveGrouping({ row, close, done }: { row: AssemblyGrouping; close: () => void; done: () => void }) {
  const client = useQueryClient()
  const [latest, setLatest] = useState(row)
  const remove = useMutation({
    mutationFn: () => groupingApi.remove(latest.id, latest.revision),
    onSuccess: async () => { await refreshGroupings(client); done() },
    onError: () => { void refreshGroupings(client) },
  })
  const reloading = useMutation({
    mutationFn: () => groupingApi.detail(row.id),
    onSuccess: remote => { setLatest(remote); remove.reset() },
  })
  const conflict = isAxiosError(remove.error) && remove.error.response?.status === 409
  return <Modal open title={'删除分组「' + row.name + '」'} className="assembly-management-dialog"
    onCancel={close} okText="删除" okButtonProps={{ danger: true, loading: remove.isPending }}
    onOk={() => { reloading.reset(); remove.mutate() }}>
    <p>删除只移除分组定义，不会删除设备或业务资料。</p>
    {remove.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(remove.error)}</p>}
    {conflict && <div className="assembly-form-actions">
      <button type="button" className="assembly-link" disabled={reloading.isPending}
        onClick={() => reloading.mutate()}>{reloading.isPending ? '正在载入最新修订…' : '载入最新修订'}</button>
    </div>}
    {reloading.isSuccess && <p className="assembly-message" role="status">
      已载入最新修订 #{reloading.data.revision}（「{reloading.data.name}」），请确认后重新删除。</p>}
    {reloading.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(reloading.error)}</p>}
  </Modal>
}

function LevelEditor({ levels, change }: { levels: string[]; change: (levels: string[]) => void }) {
  const lastIndex = levels.length - 1
  const rename = (index: number, value: string) => change(levels.map((row, i) => i === index ? value : row))
  const move = (index: number, delta: number) => {
    const target = index + delta
    if (index === lastIndex || target < 0 || target >= lastIndex) return
    const next = [...levels]
    ;[next[index], next[target]] = [next[target], next[index]]
    change(next)
  }
  return <>
    <ol className="assembly-level-list">{levels.map((level, index) => {
      const isDeviceLevel = index === lastIndex
      return <li key={index}
        className={isDeviceLevel ? 'assembly-level-row is-device-level' : 'assembly-level-row'}>
        <span className="assembly-level-index" aria-hidden="true">{index + 1}</span>
        <input data-control-kind="input" aria-label={'第 ' + (index + 1) + ' 层名称'} value={level}
          onChange={event => rename(index, event.target.value)} />
        <span className="assembly-row-actions">
          <button className="assembly-icon-button" type="button" aria-label={'上移第 ' + (index + 1) + ' 层'}
            disabled={index === 0 || isDeviceLevel} onClick={() => move(index, -1)}>↑</button>
          <button className="assembly-icon-button" type="button" aria-label={'下移第 ' + (index + 1) + ' 层'}
            disabled={index >= lastIndex - 1} onClick={() => move(index, 1)}>↓</button>
          <button className="assembly-icon-button" type="button" aria-label={'删除第 ' + (index + 1) + ' 层'}
            disabled={levels.length <= 2 || isDeviceLevel} onClick={() => change(levels.filter((_, i) => i !== index))}>×</button>
        </span>
      </li>
    })}</ol>
    <p className="assembly-message">最后一层固定为设备层（不可移动或删除），设备勾选到倒数第二层的节点下；至少保留两层。</p>
  </>
}

/** 分组的节点树：每个节点标出所在层和设备数，展开后列出它勾选的设备。 */
function NodeTree({ nodes, levels, selected, choose, deviceName }: {
  nodes: EditorNode[]
  levels: string[]
  selected: number
  choose: (id: number) => void
  deviceName: (id: number) => string
}) {
  const [open, setOpen] = useState<Record<number, boolean>>({})
  const byParent = new Map<number | null, EditorNode[]>()
  for (const node of nodes) {
    const list = byParent.get(node.parentId ?? null) ?? []
    list.push(node)
    byParent.set(node.parentId ?? null, list)
  }
  const branch = (node: EditorNode, depth: number): ReactNode => {
    const id = node.id ?? 0
    const children = byParent.get(id) ?? []
    const expanded = open[id] ?? true
    const note = [levels[depth - 1], node.devices.length ? node.devices.length + ' 台' : ''].filter(Boolean).join(' · ')
    return <li key={id}>
      <div className="assembly-tree-row">
        {children.length || node.devices.length
          ? <button type="button" className="assembly-disclosure" aria-expanded={expanded}
            aria-label={(expanded ? '收起 ' : '展开 ') + node.name}
            onClick={() => setOpen(state => ({ ...state, [id]: !expanded }))} />
          : <span />}
        <button type="button" className="assembly-node" aria-pressed={selected === id} onClick={() => choose(id)}>
          <span>{node.name}</span><small>{note}</small>
        </button>
      </div>
      {expanded && (children.length > 0 || node.devices.length > 0) && <ul className="assembly-list">
        {children.map(child => branch(child, depth + 1))}
        {node.devices.map(id => <li key={'device-' + id}><div className="assembly-tree-row"><span />
          <span className="assembly-node"><span>{deviceName(id)}</span><small>{levels.at(-1)}</small></span>
        </div></li>)}
      </ul>}
    </li>
  }
  return <ul className="assembly-list assembly-editor-tree">{(byParent.get(null) ?? []).map(node => branch(node, 1))}</ul>
}

/** 按空间树勾选设备；搜索时只留命中的设备和它们的上级空间。 */
function DevicePicker({ objects, selected, pick }: {
  objects: ObjectRow[]
  selected: number[]
  pick: (id: number, checked: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const needle = query.trim().toLowerCase()
  const keyOf = (row: ObjectRow) => row.object.ref.kind + ':' + row.object.ref.id
  const text = (row: ObjectRow) => (row.object.name + ' ' + row.ancestors.map(item => item.name).join(' ')).toLowerCase()
  const devices = objects.filter(isDevice)
  const matchedDevices = needle ? devices.filter(row => text(row).includes(needle)) : devices
  const parents = new Set<string>()
  for (const row of matchedDevices) {
    for (const item of row.ancestors) parents.add(item.ref.kind + ':' + item.ref.id)
  }
  const spaces = objects.filter(row => !isDevice(row) && (!needle || parents.has(keyOf(row)) || text(row).includes(needle)))
  const bySpace = new Map<number, ObjectRow[]>()
  for (const row of matchedDevices) {
    const key = parentOf(row)
    if (key === null) continue
    const list = bySpace.get(key) ?? []
    list.push(row)
    bySpace.set(key, list)
  }
  const toggle = (key: string) => setOpen(state => ({ ...state, [key]: !state[key] }))
  const typeName = (row: ObjectRow) => {
    const type = 'businessType' in row.object ? row.object.businessType : null
    return type?.kind === 'meta-model' ? type.name ?? '元模型' : '普通模型'
  }
  const deviceRow = (row: ObjectRow) => {
    const id = row.object.ref.id
    return <li key={keyOf(row)} className="assembly-tree-row">
      <input id={'assembly-pick-' + id} type="checkbox" aria-label={'勾选 ' + row.object.name}
        checked={selected.includes(id)} onChange={event => pick(id, event.target.checked)} />
      <span />
      <label className="assembly-picker-device" htmlFor={'assembly-pick-' + id}>
        <span>{row.object.name}</span><small>{typeName(row)}</small>
      </label>
    </li>
  }
  const branch = (row: ObjectRow): ReactNode => {
    const key = keyOf(row)
    const children = spaces.filter(child => parentOf(child) === row.object.ref.id)
    const members = bySpace.get(row.object.ref.id) ?? []
    const expanded = Boolean(query) || Boolean(open[key])
    const note = [assemblyTypeName[row.object.ref.kind], row.object.ref.kind === 'segment' && members.length ? members.length + ' 台' : '']
      .filter(Boolean).join(' · ')
    return <li key={key}>
      <div className="assembly-tree-row">
        {children.length || members.length
          ? <button type="button" className="assembly-disclosure" aria-expanded={expanded}
            aria-label={(expanded ? '收起 ' : '展开 ') + row.object.name} onClick={() => toggle(key)} />
          : <span />}
        <button type="button" className="assembly-node" onClick={() => toggle(key)}>
          <span>{row.object.name}</span><small>{note}</small>
        </button>
      </div>
      {expanded && <ul className="assembly-list">
        {children.map(branch)}
        {members.map(deviceRow)}
      </ul>}
    </li>
  }
  const pending = matchedDevices.filter(row => !row.ancestors.length)
  const pendingOpen = Boolean(needle) || Boolean(open.pending)
  return <>
    <label>添加设备
      <input data-control-kind="input" type="search" placeholder="搜索设备名称，或按隧道单体、线路、工程段展开勾选"
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    <ul className="assembly-list assembly-picker" aria-label="可选设备">
      {spaces.filter(row => parentOf(row) === null).map(branch)}
      {pending.length > 0 && <li>
        <div className="assembly-tree-row">
          <span />
          <button type="button" className="assembly-node" aria-expanded={pendingOpen} onClick={() => toggle('pending')}>
            <span>待归属摆放</span><small>{pending.length}</small>
          </button>
        </div>
        {pendingOpen && <ul className="assembly-list">{pending.map(deviceRow)}</ul>}
      </li>}
      {!spaces.some(row => parentOf(row) === null) && !pending.length && <li>
        <p className="assembly-message">没有匹配的设备。</p>
      </li>}
    </ul>
  </>
}

function GroupingEditor({ row, close, remove }: {
  row: AssemblyGrouping
  close: () => void
  remove: () => void
}) {
  const client = useQueryClient()
  const [name, setName] = useState(row.name)
  const [levels, setLevels] = useState(row.levels)
  const [nodes, setNodes] = useState<EditorNode[]>(row.nodes.map(node => ({ ...node, devices: [...node.devices] })))
  const [selectedNode, setSelectedNode] = useState(row.nodes.find(node => node.devices.length)?.id ?? row.nodes.at(-1)?.id ?? -1)
  const [dropping, setDropping] = useState(false)
  /** 提交用的修订基线；遇 409 载入最新修订后更新，草稿（名称、层级、节点）保持不动。 */
  const [baseline, setBaseline] = useState(row)
  const objects = useQuery(assemblyQueries.objectsForGrouping)
  const save = useMutation({
    mutationFn: () => baseline.id
      ? groupingApi.update(baseline.id, { name, levels, nodes, expectRevision: baseline.revision })
      : groupingApi.create({ name, levels, nodes }),
    onSuccess: async () => { await refreshGroupings(client); close() },
    onError: () => { void refreshGroupings(client) },
  })
  const reloading = useMutation({
    mutationFn: () => groupingApi.detail(row.id),
    onSuccess: remote => { setBaseline(remote); save.reset() },
  })
  const conflict = isAxiosError(save.error) && save.error.response?.status === 409
  const active = nodes.find(node => node.id === selectedNode)
  // 设备只能挂在节点层的最后一级下：节点占满层定义里除设备层以外的各层。
  const holder = levels.length - 1
  const depthOf = (node: EditorNode) => {
    let depth = 1
    for (let parentId = node.parentId; parentId !== null && depth <= nodes.length;) {
      const parent = nodes.find(item => item.id === parentId)
      if (!parent) break
      depth++
      parentId = parent.parentId
    }
    return depth
  }
  const depth = active ? depthOf(active) : 0
  const childrenOf = (id: number) => nodes.filter(node => node.parentId === id)
  const canPick = Boolean(active) && depth === holder
  const newNode = (parentId: number | null) => {
    const id = Math.min(0, ...nodes.map(node => Number(node?.id ?? 0))) - 1
    setNodes(previous => [...previous, { id, parentId, name: '新节点', devices: [] }])
    setSelectedNode(id)
  }
  // 递归删除当前节点及全部后代，避免深层子树留下不可见孤儿导致保存 400。
  const dropNode = () => {
    setNodes(previous => {
      const removed = new Set<number>([selectedNode])
      let added = true
      while (added) {
        added = false
        for (const node of previous) {
          if (node.id != null && !removed.has(node.id) && node.parentId != null && removed.has(node.parentId)) {
            removed.add(node.id)
            added = true
          }
        }
      }
      return previous.filter(node => node.id == null || !removed.has(node.id))
    })
    setSelectedNode(nodes.find(node => node.id === active?.parentId && node.id !== selectedNode)?.id ?? -1)
    setDropping(false)
  }
  const pick = (id: number, checked: boolean) => setNodes(previous => previous.map(node => node.id !== selectedNode ? node : {
    ...node, devices: checked ? [...node.devices, id] : node.devices.filter(value => value !== id),
  }))
  const deviceName = (id: number) =>
    objects.data?.find(row => isDevice(row) && row.object.ref.id === id)?.object.name ?? '已失效 #' + id
  return <Modal open title={row.id ? '编辑分组「' + row.name + '」' : '新建分组'}
    className="assembly-management-dialog assembly-dialog-editor" width={1120}
    onCancel={close} closable={!save.isPending} keyboard={!save.isPending} mask={{ closable: false }}
    footer={<div className="assembly-dialog-foot">
      {row.id > 0 && <button type="button" className="btn assembly-mode" data-variant="danger" onClick={remove}>删除分组</button>}
      <span className="assembly-dialog-foot-spacer" />
      <button type="button" className="btn assembly-mode" onClick={close}>取消</button>
      <button type="button" className="btn assembly-mode" data-variant="primary" disabled={save.isPending}
        onClick={() => { reloading.reset(); save.mutate() }}>保存</button>
    </div>}>
    <div className="assembly-editor">
      <div className="assembly-editor-column">
        <label>分组名称<input data-control-kind="input" value={name} maxLength={180} onChange={event => setName(event.target.value)} /></label>
        <section className="assembly-editor-section">
          <div className="assembly-object-head"><h3>层级</h3>
            <button type="button" className="assembly-link" disabled={levels.length >= 6}
              onClick={() => setLevels([...levels.slice(0, -1), '新层级', levels.at(-1) ?? '设备'])}>添加层级</button>
          </div>
          <LevelEditor levels={levels} change={setLevels} />
        </section>
        <section className="assembly-editor-section"><div className="assembly-object-head"><h3>节点</h3>
          <div className="assembly-row-actions">
            <button type="button" className="btn assembly-mode"
              disabled={nodes.some(node => node.parentId === null)} onClick={() => newNode(null)}>添加根节点</button>
            <button type="button" className="btn assembly-mode" disabled={!active || depth >= holder}
              onClick={() => newNode(selectedNode)}>添加下级</button>
            <button type="button" className="assembly-mode btn" data-variant="danger"
              disabled={!active || nodes.length <= 1 || (active.parentId === null && nodes.filter(node => node.parentId === null).length <= 1)}
              onClick={() => childrenOf(selectedNode).length ? setDropping(true) : dropNode()}>删除节点</button>
          </div></div>
          <NodeTree nodes={nodes} levels={levels} selected={selectedNode} choose={setSelectedNode} deviceName={deviceName} />
        </section>
      </div>
      <div className="assembly-editor-column">
        {!active ? <p className="assembly-message">请在左侧选择节点。</p> : <>
          <section className="assembly-editor-section">
            <div className="assembly-object-head"><h3>所选节点</h3>
              <span className="assembly-level-tag">第 {depth} 层 · {levels[depth - 1] ?? '超出层数'}</span></div>
            <label>节点名称<input data-control-kind="input" value={active.name} maxLength={180}
              onChange={event => setNodes(previous => previous.map(node => node.id === selectedNode
                ? { ...node, name: event.target.value } : node))} /></label>
          </section>
          <section className="assembly-editor-section">
            <div className="assembly-object-head"><h3>设备</h3>
              <span className="assembly-dialog-note">已勾选 {active.devices.length} 台</span></div>
            <ul className="assembly-chips" aria-label="已勾选设备">{active.devices.map(id => <li key={id}>
              <span>{deviceName(id)}</span>
              <button type="button" className="assembly-icon-button" aria-label={'移除 ' + deviceName(id)}
                onClick={() => pick(id, false)}>×</button></li>)}</ul>
            {objects.isError && <p className="assembly-message" data-tone="danger" role="alert">
              {requestMessage(objects.error)} <button type="button" className="assembly-link"
                onClick={() => void objects.refetch()}>重试读取</button></p>}
            {objects.isPending && <p className="assembly-message" role="status">正在读取设备…</p>}
            {objects.isSuccess && (depth > holder
              ? <p className="assembly-message" data-tone="danger">节点超出了当前层数，请删除这个节点或添加层级。</p>
              : canPick ? <DevicePicker objects={objects.data} selected={active.devices} pick={pick} />
                : <p className="assembly-message">设备勾选在「{levels[holder - 1]}」层的节点下，请在左侧选中该层节点。</p>)}
          </section>
        </>}
      </div>
    </div>
    {save.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(save.error)}</p>}
    {conflict && row.id > 0 && <div className="assembly-form-actions">
      <button type="button" className="assembly-link" disabled={reloading.isPending}
        onClick={() => reloading.mutate()}>{reloading.isPending ? '正在载入最新修订…' : '载入最新修订'}</button>
    </div>}
    {reloading.isSuccess && <p className="assembly-message" role="status">
      已载入最新修订 #{reloading.data.revision}（远端「{reloading.data.name}」，{reloading.data.nodes.length} 个节点）；
      当前草稿已保留，保存会覆盖远端内容，请核对后重新保存。</p>}
    {reloading.isError && <p className="assembly-message" data-tone="danger" role="alert">{requestMessage(reloading.error)}</p>}
    {dropping && <Modal open title={'删除节点「' + active?.name + '」'} className="assembly-management-dialog"
      onCancel={() => setDropping(false)} okText="删除" okButtonProps={{ danger: true }} onOk={dropNode}>
      <p>这个节点还有下级节点，会一并删除。保存后才生效。</p>
    </Modal>}
  </Modal>
}

export default function GroupingDialog({ close }: { close: () => void }) {
  const [editing, setEditing] = useState<AssemblyGrouping>()
  const [removing, setRemoving] = useState<AssemblyGrouping>()
  const cancelRemoval = () => setRemoving(undefined) // 取消删除保留正在编辑的分组。
  return <>
    {removing && <RemoveGrouping row={removing} close={cancelRemoval}
      done={() => { setRemoving(undefined); setEditing(undefined) }} />}
    {editing
      ? <GroupingEditor key={editing.id || 'new'} row={editing} close={() => setEditing(undefined)}
        remove={() => setRemoving(editing)} />
      : <GroupingManager close={close} edit={setEditing} remove={setRemoving} />}
  </>
}
