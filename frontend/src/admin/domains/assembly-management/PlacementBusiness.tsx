import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { engineeringBusinessApi } from '@shared/api/engineeringBusiness'
import type { EngineeringObjectRef, EngineeringPlacementObject } from '../../../../../src/engineering-objects-contract'
import { businessQueries, requestMessage } from './assembly-api'
import BusinessForm, { formText } from './BusinessForm'
import { ObjectBusiness } from './ObjectBusiness'

type TypeSelection = { revision: number; typeId?: number }

function PlacementTypeEditor({ id, initial, close }: { id: number; initial: TypeSelection; close: () => void }) {
  const types = useQuery(businessQueries.types)
  const [selected, setSelected] = useState(initial.typeId ? String(initial.typeId) : '')
  const [adding, setAdding] = useState(false)
  const dictionaryTypes = types.data?.filter(type => type.source === 'dictionary') ?? []
  const customTypes = types.data?.filter(type => type.source !== 'dictionary') ?? []

  if (adding) return <BusinessForm key="add" title="新增对象类型" action="新增类型" close={() => setAdding(false)}
    submit={async data => {
      const type = await engineeringBusinessApi.addType(formText(data, 'name'))
      setSelected(String(type.id))
    }}>
    <label>类型名称<input data-control-kind="input" name="name" required maxLength={180} /></label>
  </BusinessForm>

  return <BusinessForm key="select" title="设置业务对象类型" action="保存类型" close={close}
    disabled={!types.data?.some(type => String(type.id) === selected)}
    submit={() => engineeringBusinessApi.setPlacementType(id, { typeId: Number(selected), expectRevision: initial.revision })}>
    <label>对象类型
      <select data-control-kind="input" required value={selected} onChange={event => setSelected(event.target.value)}>
        <option value="">请选择</option>
        {dictionaryTypes.length > 0 && <optgroup label="字典预置">
          {dictionaryTypes.map(type => <option key={type.id} value={type.id}>{type.name} · #{type.id}</option>)}
        </optgroup>}
        {customTypes.length > 0 && <optgroup label={dictionaryTypes.length ? '自定义类型' : '对象类型'}>
          {customTypes.map(type => <option key={type.id} value={type.id}>{type.name} · #{type.id}</option>)}
        </optgroup>}
      </select>
    </label>
    {dictionaryTypes.length > 0 && <p className="assembly-message">字典预置类型在 <a className="assembly-link" href="/twin/dictionaries" target="_blank" rel="noopener">数据字典</a> 中维护。</p>}
    {types.isPending && <p className="assembly-message" role="status">正在读取对象类型…</p>}
    {types.isError && <p className="assembly-message" data-tone="danger" role="alert">
      {requestMessage(types.error)} <button type="button" className="assembly-link" onClick={() => void types.refetch()}>重试读取</button>
    </p>}
    <button className="assembly-link" type="button" onClick={() => setAdding(true)}>新增对象类型</button>
  </BusinessForm>
}

export default function PlacementBusiness({ row, openInstance, selectObject }: {
  row: EngineeringPlacementObject
  openInstance: (id: string) => void
  selectObject: (ref: EngineeringObjectRef) => void
}) {
  const [editing, setEditing] = useState<TypeSelection>()
  return <>
    <ObjectBusiness object={row.ref} openInstance={openInstance} selectObject={selectObject}
      typeActions={summary => {
        if (row.businessType.kind === 'meta-model') return null
        if (summary.binding) return <p className="assembly-message">更换类型前请先解除当前业务绑定。</p>
        return <button className="btn" type="button" onClick={() => setEditing({
          revision: summary.typeRevision ?? 0, typeId: summary.businessType?.kind === 'catalog' ? summary.businessType.id : undefined,
        })}>设置业务对象类型</button>
      }} />
    {editing && <PlacementTypeEditor id={row.ref.id} initial={editing} close={() => setEditing(undefined)} />}
  </>
}
