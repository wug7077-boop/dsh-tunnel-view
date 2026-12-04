import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@shared/api/client'
import type { ModuleSnapshot } from '../../../../../src/scene-assets-contract'
import type { DeviceBinding, DeviceRoleMap, ProfileKey } from '../../../../../src/device-runtime-contract'
import { base, errorText, get, type Entry, type Live } from './data'
import { object, json } from './BindingEditor'
type Module = ModuleSnapshot['modules'][number]
type Published = NonNullable<ModuleSnapshot['published']>
export default function Roles({
  entry,
  live,
  error,
  binding,
  maps,
  refresh,
}: {
  entry: Entry
  live?: Live
  error: string
  binding: DeviceBinding
  maps: DeviceRoleMap[]
  refresh: () => Promise<unknown>
}) {
  const [open, setOpen] = useState(false),
    [preview, setPreview] = useState(false),
    [msg, setMsg] = useState(''),
    [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState<{ text: string; revision: number }>()
  const [mapping, setMapping] = useState<DeviceRoleMap | 'new'>()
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
  const published = read.data?.published
  const freeRoles = Object.keys(live?.plan.roles ?? {}).filter((role) => !roles.some((r) => r.roleKey === role))
  // 点选模块即按当前发布的摘要与模块修订填入覆写草稿，保留该角色已有的 pivot / axis。
  function fill(role: string, module: Module, sha256: string) {
    try {
      const current = object(draft)
      setEdit({
        text: json({
          ...current,
          [role]: {
            ...current[role],
            moduleKey: module.moduleKey,
            confirmation: {
              moduleKey: module.moduleKey,
              sha256,
              moduleRevision: module.revision,
            },
          },
        }),
        revision,
      })
    } catch {
      setMsg('单台角色覆写 JSON 不是有效对象，请先修正或恢复继承后再填入。')
    }
  }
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
  // 实时流未就绪时说明原因：停用或连接中断不同于仍在加载，未绑定的实例无需等待。
  if (!live)
    return (
      <section className="panel pad" role="status">
        {error
          ? '实时联动暂不可用：' + error
          : !binding.enabled
            ? '该实例未绑定设备（绑定已停用），启用绑定后可配置 3D 动作。'
            : '正在读取 3D 动作计划…'}
      </section>
    )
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
        <div className="subsection">
          <h3>可选模块</h3>
          {published ? (
            <>
              <ul className="rulelist">
                {(read.data?.modules ?? []).map((m) => (
                  <li key={m.moduleKey}>
                    <span className="wrap">
                      <code>{m.moduleKey}</code> · {m.meshPaths.join('、') || '无网格'} · r{m.revision}
                      {m.resourceVersionId !== published.versionId && '（不属于当前发布版本）'}
                    </span>
                    <span className="actions">
                      {Object.keys(live.plan.roles).map((role) => (
                        <button
                          key={role}
                          type="button"
                          disabled={busy || m.resourceVersionId !== published.versionId}
                          onClick={() => fill(role, m, published.sha256)}
                        >
                          填入 {role}
                        </button>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="formnote">
                当前发布 v{published.versionId} · 摘要 {published.sha256}。点选模块即填入上方覆写 JSON，保存单台覆写后生效。
              </p>
            </>
          ) : read.isSuccess ? (
            <p>当前模型没有已发布版本，暂不能按模块填入覆写。</p>
          ) : null}
          <h3>元模型角色映射</h3>
          <p className="formnote">按元模型与动作档案固定「角色 → 模块」，对本模型的同档案设备生效；单台覆写优先于它。</p>
          <ul className="rulelist">
            {roles.map((r) => (
              <li key={r.id}>
                <span className="wrap">
                  {r.roleKey} → {r.moduleKey} · 模块 r{r.confirmedModuleRevision}
                </span>
                <button type="button" aria-label={`编辑 ${r.roleKey} 映射`} disabled={busy} onClick={() => setMapping(r)}>
                  编辑
                </button>
              </li>
            ))}
          </ul>
          {!roles.length && <p>此模型在该档案下还没有角色映射。</p>}
          <div className="actions">
            <button
              type="button"
              disabled={busy || !published || !freeRoles.length}
              onClick={() => setMapping('new')}
            >
              新建角色映射
            </button>
          </div>
          {mapping && published && read.data && (
            <RoleMapForm
              key={mapping === 'new' ? 'new' : mapping.id}
              initial={mapping === 'new' ? undefined : mapping}
              model={model}
              preset={live.profileKey}
              roles={mapping === 'new' ? freeRoles : []}
              published={published}
              modules={read.data.modules}
              done={async () => {
                setMapping(undefined)
                setMsg('已保存角色映射。')
                await refresh()
              }}
              close={() => setMapping(undefined)}
            />
          )}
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
function RoleMapForm({
  initial,
  model,
  preset,
  roles,
  published,
  modules,
  done,
  close,
}: {
  initial?: DeviceRoleMap
  model: number
  preset: ProfileKey
  roles: string[]
  published: Published
  modules: Module[]
  done: () => Promise<void>
  close: () => void
}) {
  const [role, setRole] = useState(initial?.roleKey ?? roles[0] ?? ''),
    [moduleKey, setModuleKey] = useState(initial?.moduleKey ?? ''),
    [msg, setMsg] = useState(''),
    [busy, setBusy] = useState(false)
  const publishedModules = modules.filter((m) => m.resourceVersionId === published.versionId)
  const module = publishedModules.find((m) => m.moduleKey === moduleKey)
  const staleInitial = !!initial && !publishedModules.some((m) => m.moduleKey === initial.moduleKey)
  return (
    <form
      className="subsection"
      aria-label={initial ? '编辑角色映射' : '新建角色映射'}
      onSubmit={async (ev) => {
        ev.preventDefault()
        if (busy || !role || !module) return
        setBusy(true)
        try {
          await apiClient.put(base + 'role-maps', {
            id: initial?.id ?? crypto.randomUUID(),
            metaModelId: model,
            actionPreset: preset,
            roleKey: role,
            moduleKey,
            confirmedModelSha: published.sha256,
            confirmedModuleRevision: module.revision,
            expectRevision: initial?.revision ?? 0,
          })
          await done()
        } catch (e) {
          setMsg(errorText(e))
        } finally {
          setBusy(false)
        }
      }}
    >
      <h3>{initial ? '编辑角色映射' : '新建角色映射'}</h3>
      <div className="fields">
        <label>
          角色
          <select required disabled={!!initial} value={role} onChange={(ev) => setRole(ev.target.value)}>
            <option value="">选择角色</option>
            {(initial ? [initial.roleKey] : roles).map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label>
          模块
          <select required value={moduleKey} onChange={(ev) => setModuleKey(ev.target.value)}>
            <option value="">选择模块</option>
            {staleInitial && (
              <option value={initial.moduleKey} disabled>
                {initial.moduleKey}（不属于当前发布版本）
              </option>
            )}
            {publishedModules.map((m) => (
              <option key={m.moduleKey} value={m.moduleKey}>
                {m.moduleKey} · {m.meshPaths.join('、') || '无网格'}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!publishedModules.length && (
        <p className="formnote">当前发布版本 v{published.versionId} 暂无可选模块，暂不能保存角色映射。</p>
      )}
      {staleInitial && moduleKey === initial.moduleKey && (
        <p className="formnote">当前映射模块不属于已发布版本 v{published.versionId}，请选择当前发布版本下的模块后再保存。</p>
      )}
      <p className="formnote">
        保存即确认当前发布 v{published.versionId} 的模型摘要与所选模块修订；模型或模块更新后需重新确认。
      </p>
      <div className="actions">
        <button className="primary" disabled={busy || !role || !module}>
          保存角色映射
        </button>
        <button type="button" onClick={close}>
          取消
        </button>
      </div>
      <p role="status">{msg}</p>
    </form>
  )
}
