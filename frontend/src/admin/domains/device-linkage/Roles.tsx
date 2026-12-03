import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
import type { ModuleSnapshot } from '../../../../../src/scene-assets-contract'
import type { DeviceBinding, DeviceRoleMap } from '../../../../../src/device-runtime-contract'
import { base, errorText, get, type Entry, type Live } from './data'
import { object, json } from './BindingEditor'
export default function Roles({
  entry,
  live,
  binding,
  maps,
  refresh,
}: {
  entry: Entry
  live?: Live
  binding: DeviceBinding
  maps: DeviceRoleMap[]
  refresh: () => Promise<unknown>
}) {
  const [open, setOpen] = useState(false),
    [preview, setPreview] = useState(false),
    [msg, setMsg] = useState(''),
    [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState<{ text: string; revision: number }>()
  const revision = edit?.revision ?? binding.revision
  const draft = edit?.text ?? json(binding.roleOverrides)
  const type = entry.placement?.businessType ?? entry.instance.businessType
  const model = type?.kind === 'meta-model' ? type.metaModelId : 0
  const read = useQuery({
    queryKey: ['linkage', 'modules', model],
    enabled: !!model && (open || preview),
    queryFn: ({ signal }) =>
      get<ModuleSnapshot | null>(base + 'module-snapshot?metaModelId=' + model, signal),
  })
  const roles = maps.filter((m) => m.metaModelId === model && m.actionPreset === live?.profileKey)
  const save = async (restore: boolean) => {
    setBusy(true)
    try {
      const overrides = restore ? {} : object(draft)
      await apiClient.put(base + 'bindings', {
        ...binding,
        roleOverrides: overrides,
        expectRevision: revision,
      })
      setEdit(undefined)
      setMsg('已保存动作配置。')
      await refresh()
    } catch (e) {
      setMsg(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  if (!live) return <section className="panel pad">正在读取 3D 动作计划…</section>
  return (
    <section className="panel pad" aria-label="3D 动作与单台覆写">
      <h2>3D 动作与单台覆写</h2>
      <p>
        {Object.keys(binding.roleOverrides).length ? '单台稀疏覆写' : '继承元模型模块'} · SHA{' '}
        <code>{live.plan.sha256 ?? '不可验证'}</code>
      </p>
      {live.plan.frozen && (
        <div className="notice" role="status">
          动作已冻结 ·{' '}
          {Object.entries(live.plan.diagnostics)
            .map(([r, v]) => r + ' ' + v)
            .join(' / ')}
          <button onClick={() => setPreview(!preview)}>预览确认新摘要</button>
        </div>
      )}
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>查看继承与配置单台覆写</summary>
        <p>
          模型 {read.data?.published?.modelId ?? '—'} / 版本 {read.data?.published?.versionId ?? '—'}
        </p>
        {Object.entries(live.plan.roles).map(([k, v]) => (
          <p key={k}>
            <b>{k}</b> → {v.join('、') || '模型缺省'}
          </p>
        ))}
        <p>
          pivot {json(live.plan.rule.pivot ?? '包围盒中心')} · axis {json(live.plan.rule.axis ?? '默认轴')}
        </p>
        <label>
          单台角色覆写 JSON
          <textarea value={draft} onChange={(e) => setEdit({ text: e.target.value, revision })} />
        </label>
        <small>按角色指定 moduleKey、pivot 或 axis。改选模块时，请核对并填写 confirmation 中的 moduleKey、sha256 和 moduleRevision。</small>
        <div className="actions">
          <button disabled={busy} onClick={() => save(false)}>
            保存单台覆写
          </button>
          <button disabled={busy} onClick={() => save(true)}>
            恢复继承
          </button>
        </div>
      </details>
      {(open || preview) && read.isError && <p role="alert">{errorText(read.error)}</p>}
      {preview && (
        <div>
          {read.data?.published && (
            <p>
              当前发布 v{read.data.published.versionId} · {read.data.published.sha256}
            </p>
          )}
          {roles.map((r) => {
            const m = read.data?.modules.find((s) => s.moduleKey === r.moduleKey),
              p = read.data?.published
            return (
              <div key={r.id}>
                <p>
                  {r.roleKey} → {r.moduleKey} · {m?.meshPaths.join('、')} · r{r.confirmedModuleRevision} → r
                  {m?.revision ?? '—'}
                </p>
                <button
                  disabled={busy || !m || !p || m.resourceVersionId !== p.versionId}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      await apiClient.post(base + 'role-maps/confirm', {
                        id: r.id,
                        expectRevision: r.revision,
                        sha256: p!.sha256,
                        moduleRevision: m!.revision,
                      })
                      setMsg('已确认当前模型与模块修订。')
                      await refresh()
                    } catch (e) {
                      setMsg(errorText(e))
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  确认 {r.roleKey} 新摘要
                </button>
              </div>
            )
          })}
          {!roles.length && <p>此模型使用预设角色，没有可确认的模块映射。</p>}
        </div>
      )}
      <p role="status">{msg}</p>
      {msg.includes('409') && (
        <button
          onClick={async () => {
            await refresh()
            setMsg('已重读配置，请核对后重新载入草稿。')
          }}
        >
          重读修订
        </button>
      )}
      {binding.revision !== revision && (
        <button
          onClick={() => {
            setEdit(undefined)
          }}
        >
          载入服务器覆写 r{binding.revision}
        </button>
      )}
    </section>
  )
}
