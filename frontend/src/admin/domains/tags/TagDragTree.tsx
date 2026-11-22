import { useMemo, useReducer } from 'react'
import { Tree, Button, Space, Input, Tag as AntTag } from 'antd'
import {
  ArrowLeftOutlined,
  ApartmentOutlined,
  FolderOutlined,
  AppstoreOutlined,
  ProfileOutlined,
  QuestionCircleOutlined,
} from '@ant-design/icons'
import type { DataNode } from 'antd/es/tree'
import type { TagWithCount } from '@shared/types'
import {
  TAG_KIND_LABEL,
  TAG_KIND_FILTER_OPTIONS_BY_VIEW,
  convergeKindFilter,
  TAG_TREE_VIEWS,
  TAG_TREE_VIEW_LABEL,
  toTagKind,
  unclassifiedHint,
  searchTags,
  ancestorChain,
  tagsInView,
  isLeafSpace,
  type TagKind,
  type TagKindFilter,
  type TagSearchResult,
  type TagTreeView,
} from './tagKind'
import {
  objectDisplayName,
  memberDetailKind,
  tagEntityIdentity,
  type TreeEntityIdentity,
} from './tagIdentity'
import { nearestSpaceAncestorId } from './unassigned'

/**
 * U1（t3，2026-09-16）**空间树 / 组织树双视图投影 + 受控状态**。
 *
 * 沿革：本文件原名 `TagDragTree`（拖拽已于 2026-09-16 按组织域设计 L18 退役，未恢复）；
 * 命名债保留以收敛 diff，改名须同步 `__tests__/TagDragTree.*` 与任务书接入位置。
 *
 * 本文件只做**投影与状态**（U1），不承担工作台三栏展示（U2/t4）：
 * - 两视图取自同一组织权威（`tags`），只读 `parentId`，**不写入持久父链**、不恢复拖拽/排序；
 * - 选择 / 展开 / 范围 / 勾选 / 关键词各自独立切片，视图切换不改动选择（对象详情保留）；
 * - 稳定身份带实体类别（`tag:` / `member:` / `assembly:`），同值 id 不串选。
 */

// ───────────────────────────────── 状态 ─────────────────────────────────

export interface TagTreeState {
  /** 视图（空间树 / 组织树）——只影响投影，不改动选择 */
  view: TagTreeView
  /** 当前范围（导航范围）：null = 全树 */
  scopeId: number | null
  /** 选中项（稳定实体键）；与范围/勾选/展开互不覆盖 */
  selectedKey: string | null
  /** 勾选集合（批量操作） */
  checkedKeys: string[]
  /** 用户展开集合，按视图分别保存（切视图不丢另一视图） */
  expandedKeys: Record<TagTreeView, string[]>
  /** 搜索关键词（名称 / 业务编号） */
  keyword: string
  /** 类型过滤 */
  kindFilter: TagKindFilter
}

/*
 * 说明：本文件的纯状态/投影逻辑与组件同文件导出，是为了满足 t3 卡面 inScope
 * （只拥有 tagKind.ts / tagIdentity.ts / TagDragTree.tsx 三个源文件，不新建文件）。
 * 文件名沿革保留（历史 `TagDragTree`，拖拽已退役），不重命名以收敛 diff。
 * 逐条 `react-refresh/only-export-components` 抑制与同域 ModelDetail/SeedThreeLodControls 同款。
 */
// eslint-disable-next-line react-refresh/only-export-components
export const initialTagTreeState: TagTreeState = {
  /** 默认组织树：保留原「类型视图」全类型可见的既有能力 */
  view: 'organization',
  scopeId: null,
  selectedKey: null,
  checkedKeys: [],
  expandedKeys: { space: [], organization: [] },
  keyword: '',
  kindFilter: 'all',
}

export type TagTreeAction =
  | { type: 'switchView'; view: TagTreeView; scopeId?: number | null }
  | { type: 'setScope'; scopeId: number | null }
  | { type: 'select'; key: string | null }
  | { type: 'setChecked'; keys: string[] }
  | { type: 'expand'; keys: string[] }
  | { type: 'setKeyword'; keyword: string }
  | { type: 'setKindFilter'; kindFilter: TagKindFilter }
  | { type: 'clearSearch' }

/** 纯 reducer：每个动作只改一个切片（选择≠范围≠勾选≠展开≠关键词） */
// eslint-disable-next-line react-refresh/only-export-components
export function tagTreeReducer(state: TagTreeState, action: TagTreeAction): TagTreeState {
  switch (action.type) {
    case 'switchView':
      // 切视图时**收敛类型过滤**（与树上/中栏同一权威 `convergeKindFilter`）：
      // 旧口径用六项并集且不收敛 ⇒ 空间视图下可选「分组/对象/未分类」而列表恒空。
      return {
        ...state,
        view: action.view,
        scopeId: action.scopeId ?? state.scopeId,
        kindFilter: convergeKindFilter(action.view, state.kindFilter).filter,
      }
    case 'setScope':
      return { ...state, scopeId: action.scopeId }
    case 'select':
      return { ...state, selectedKey: action.key }
    case 'setChecked':
      return { ...state, checkedKeys: [...action.keys] }
    case 'expand':
      return { ...state, expandedKeys: { ...state.expandedKeys, [state.view]: [...action.keys] } }
    case 'setKeyword':
      return { ...state, keyword: action.keyword }
    case 'setKindFilter':
      return { ...state, kindFilter: action.kindFilter }
    case 'clearSearch':
      return { ...state, keyword: '' }
  }
}

/**
 * 有效展开集合 = 用户展开 ∪（搜索/筛选期间的命中祖先临时展开）。
 * 搜索临时展开**不写入** `state.expandedKeys` ⇒ 清除搜索即恢复用户原展开。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function effectiveExpandedKeys(state: TagTreeState, ancestorKeys: string[] = []): string[] {
  const user = state.expandedKeys[state.view] ?? []
  if (ancestorKeys.length === 0) return [...user]
  return Array.from(new Set([...user, ...ancestorKeys]))
}

// ───────────────────────────── 视图切换诊断 ─────────────────────────────

export type TagViewSwitchNoticeKind =
  | 'none'
  | 'kept'
  | 'located-space'
  | 'unassigned-space'
  | 'invalid-reference'
  | 'assembly-entity'
  | 'member-entity'

export interface TagViewSwitchNotice {
  kind: TagViewSwitchNoticeKind
  selectedKey: string | null
  /** 定位到的所属空间（`located-space`，或选中空间自身） */
  spaceId: number | null
  /** 应转入的待整理类别（不猜测、不自动改选同名项） */
  pendingKind: 'unassigned-space' | 'invalid-reference' | null
  message: string
}

export interface TagViewSwitchResolution {
  /** 切换后应应用的导航范围；null = 保持当前范围 */
  scopeId: number | null
  notice: TagViewSwitchNotice
}

const NO_NOTICE: TagViewSwitchNotice = {
  kind: 'none',
  selectedKey: null,
  spaceId: null,
  pendingKind: null,
  message: '',
}

/**
 * 选中实体切视图时的处置（UI-05）：
 * - 归属可解析 ⇒ 定位所属空间，**详情仍保持该对象**（选择切片不动）；
 * - 无空间祖先 ⇒ 转「无空间归属」待整理；父链断裂/引用失效 ⇒ 转「失效关联」待整理；
 * - Assembly / 成员身份与标签数值 id 相同也**不互相匹配**（不串选）。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function resolveViewSwitch(
  state: TagTreeState,
  nextView: TagTreeView,
  tags: TagWithCount[],
): TagViewSwitchResolution {
  const selectedKey = state.selectedKey
  if (!selectedKey) {
    return { scopeId: null, notice: NO_NOTICE }
  }

  const [category, rawId] = selectedKey.split(':')
  const id = Number(rawId)
  if (!Number.isFinite(id)) {
    return { scopeId: null, notice: invalidReferenceNotice(selectedKey) }
  }

  if (category === 'assembly') {
    return {
      scopeId: null,
      notice: {
        kind: 'assembly-entity',
        selectedKey,
        spaceId: null,
        pendingKind: null,
        message: '选中的是业务对象（Assembly），树中不以其数值 id 匹配标签节点；详情保持不变。',
      },
    }
  }
  if (category === 'member') {
    return {
      scopeId: null,
      notice: {
        kind: 'member-entity',
        selectedKey,
        spaceId: null,
        pendingKind: null,
        message: '选中的是成员记录，不作为组织树节点；详情保持不变。',
      },
    }
  }

  const tag = tags.find(t => t.id === id)
  if (!tag || category !== 'tag') {
    return { scopeId: null, notice: invalidReferenceNotice(selectedKey) }
  }

  // 空间树：空间自身可见（范围跟随该空间）；非空间节点定位到所属空间或转待整理
  if (nextView === 'space') {
    const chain = ancestorChain(tags, tag.id)
    if (chain.unresolvedParentId !== null || chain.cycleAtId !== undefined) {
      return { scopeId: null, notice: invalidReferenceNotice(selectedKey) }
    }
    if (tag.nodeKind === 'space') {
      return {
        scopeId: tag.id,
        notice: {
          kind: 'kept',
          selectedKey,
          spaceId: tag.id,
          pendingKind: null,
          message: '已在空间树中定位到该空间。',
        },
      }
    }
    const spaceId = nearestSpaceAncestorId(tag.id, tags)
    if (spaceId !== null) {
      return {
        scopeId: spaceId,
        notice: {
          kind: 'located-space',
          selectedKey,
          spaceId,
          pendingKind: null,
          message: `选中对象不在空间树中，已定位到所属空间 #${spaceId}，详情保持该对象。`,
        },
      }
    }
    return {
      scopeId: null,
      notice: {
        kind: 'unassigned-space',
        selectedKey,
        spaceId: null,
        pendingKind: 'unassigned-space',
        message: '选中对象沿父链没有空间祖先，已转入「无空间归属」待整理清单，详情保持不变。',
      },
    }
  }

  return {
    scopeId: null,
    notice: {
      kind: 'kept',
      selectedKey,
      spaceId: tag.nodeKind === 'space' ? tag.id : null,
      pendingKind: null,
      message: '已在组织树中保留该选中项。',
    },
  }
}

function invalidReferenceNotice(selectedKey: string): TagViewSwitchNotice {
  return {
    kind: 'invalid-reference',
    selectedKey,
    spaceId: null,
    pendingKind: 'invalid-reference',
    message: '选中项已不存在或父链断裂（失效关联），已转入待整理；未自动改选同名项。',
  }
}

// ───────────────────────────── 树节点投影 ─────────────────────────────

export type TagNodeMatchRole = 'hit' | 'ancestor'

export interface TagTreeNode extends DataNode {
  id: number
  parentId: number | null
  isBuiltin: boolean
  kind: TagKind
  /** 稳定身份（带实体类别） */
  entity: TreeEntityIdentity
  matchRole: TagNodeMatchRole
  /** 空间树：末级空间（无子空间，不因挂对象/成员而改变） */
  leafSpace: boolean
  /** 父链上有祖先未纳入可见集合 ⇒ 路径待确认（诊断，不改 parentId） */
  pathUnconfirmed: boolean
  /**
   * 「平铺命中」档的祖先路径前缀（2026-10-15）：**只由消费方设置**（工作台在命中视图里摊平命中行），
   * 投影本身不产出 —— 树形档的层级已经表达了路径，重复输出只会挤占行宽。
   */
  flatPath?: string
  children?: TagTreeNode[]
}

export interface TagTreeProjectionOptions {
  view: TagTreeView
  /** 搜索/过滤结果（含祖先闭包）；省略 = 视图内全量 */
  search?: TagSearchResult
  selectedKey?: string | null
  /**
   * 紧凑行（2026-10-15 左栏视野改进）：**不再输出类型徽标**，类型由类型图标承载
   * （图标已有 `title={TAG_KIND_LABEL[kind]}` 与 `data-kind`）。
   *
   * 为什么要有这个开关而不是直接删徽标：同一份投影还被独立树组件（`TagDragTree`）使用，
   * 那里的行宽不是瓶颈、且类型徽标是它的既有可见契约 ⇒ 收窄为**消费方选择**，不改别人的面。
   * 成员明细徽标与「路径待确认」徽标**不受本开关影响**（身份与诊断信息不瘦身）。
   */
  compact?: boolean
}

/** 类型图标（F1）：各类有独立图标，并以 data-kind 暴露给测试/样式 */
function KindIcon({ kind }: { kind: TagKind }) {
  const icon =
    kind === 'space' ? (
      <ApartmentOutlined />
    ) : kind === 'group' ? (
      <FolderOutlined />
    ) : kind === 'object' ? (
      <AppstoreOutlined />
    ) : kind === 'member' ? (
      <ProfileOutlined />
    ) : (
      <QuestionCircleOutlined />
    )
  return (
    <span
      data-testid="tag-kind-icon"
      data-kind={kind}
      title={TAG_KIND_LABEL[kind]}
      style={{ marginRight: 6, color: kind === 'unclassified' ? 'var(--faint)' : undefined }}
    >
      {icon}
    </span>
  )
}

function renderNodeTitle(node: {
  tag: TagWithCount
  kind: TagKind
  entity: TreeEntityIdentity
  matchRole: TagNodeMatchRole
  pathUnconfirmed: boolean
  leafSpace: boolean
  selected: boolean
  /** 紧凑行：类型徽标让位给类型图标（见 `TagTreeProjectionOptions.compact`） */
  compact: boolean
}) {
  const { tag, kind, entity, matchRole, pathUnconfirmed, leafSpace, selected, compact } = node
  return (
    <span
      data-testid="tag-node"
      data-node-key={entity.key}
      data-entity-category={entity.category}
      data-match-role={matchRole}
      data-path-unconfirmed={pathUnconfirmed ? 'true' : 'false'}
      data-leaf-space={leafSpace ? 'true' : 'false'}
      data-selected={selected ? 'true' : 'false'}
      style={matchRole === 'ancestor' ? { color: 'var(--muted)' } : undefined}
    >
      <KindIcon kind={kind} />
      <span data-testid="tag-node-name">{objectDisplayName(tag)}</span>
      {tag.isBuiltin ? ' [系统]' : ''}
      {memberDetailKind(tag) === 'member-detail' && (
        <AntTag
          data-testid="member-detail-badge"
          data-member-kind="member-detail"
          color="purple"
          style={{ marginLeft: 6 }}
        >
          成员明细
        </AntTag>
      )}
      {pathUnconfirmed && (
        <AntTag data-testid="path-unconfirmed-badge" color="orange" style={{ marginLeft: 6 }}>
          路径待确认
        </AntTag>
      )}
      {/*
        成员明细的类型标记 = 上面的紫色徽标；此处**不再**重复输出「成员明细」类型标签
        （旧实现对成员输出蓝色「未分类」，正是"成员明细被算进未分类"的可见症状）。
        紧凑行（`compact`）连普通类型徽标也一并去掉：类型已由类型图标承载（title + data-kind），
        在同一行里再输出一遍只是把名称挤窄（左栏 320px 下尤其明显）。
      */}
      {!compact && kind !== 'member' && (
        <AntTag style={{ marginLeft: 6 }} color={kind === 'unclassified' ? 'default' : 'blue'}>
          {TAG_KIND_LABEL[kind]}
        </AntTag>
      )}
    </span>
  )
}

/**
 * 建树：父子关系只取自 `parentId`（不合成组成子节点、不改写父链）。
 * 父级不在可见集合内 ⇒ 该节点成为根；仅当父级**真的缺失**（断链/不可读）才标「路径待确认」。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function buildTagTreeNodes(
  tags: TagWithCount[],
  opts: TagTreeProjectionOptions,
): TagTreeNode[] {
  const visible = opts.search ? new Set(opts.search.visibleIds) : null
  const matched = opts.search ? new Set(opts.search.matchedIds) : null
  const source = tagsInView(tags, opts.view).filter(t => !visible || visible.has(t.id))
  const inTree = new Set(source.map(t => t.id))
  /** 全库 id 集合：区分「父级真的缺失」与「父级只是不在本视图/本次筛选中」 */
  const allIds = new Set(tags.map(t => t.id))
  const selectedKey = opts.selectedKey ?? null

  const map = new Map<number, TagTreeNode>()
  for (const t of source) {
    const kind = toTagKind(t)
    const entity = tagEntityIdentity(t)
    const pathUnconfirmed =
      t.parentId !== null && !inTree.has(t.parentId) && !allIds.has(t.parentId)
    const leafSpace = opts.view === 'space' && isLeafSpace(tags, t.id)
    map.set(t.id, {
      id: t.id,
      key: entity.key,
      parentId: t.parentId,
      isBuiltin: t.isBuiltin,
      kind,
      entity,
      matchRole: matched && !matched.has(t.id) ? 'ancestor' : 'hit',
      leafSpace,
      pathUnconfirmed,
      title: renderNodeTitle({
        tag: t,
        kind,
        entity,
        matchRole: matched && !matched.has(t.id) ? 'ancestor' : 'hit',
        pathUnconfirmed,
        leafSpace,
        selected: selectedKey === entity.key,
        compact: opts.compact === true,
      }),
      children: [],
    })
  }

  const roots: TagTreeNode[] = []
  for (const t of source) {
    const node = map.get(t.id)!
    if (t.parentId !== null && map.has(t.parentId)) {
      map.get(t.parentId)!.children!.push(node)
    } else {
      roots.push(node)
    }
  }

  function removeEmptyChildren(nodes: TagTreeNode[]) {
    for (const n of nodes) {
      if (n.children && n.children.length === 0) delete n.children
      else if (n.children) removeEmptyChildren(n.children)
    }
  }
  removeEmptyChildren(roots)
  return roots
}

// ─────────────────────────────── 组件 ───────────────────────────────

interface TagDragTreeProps {
  tags: TagWithCount[]
  /** 返回列表 */
  onExit: () => void
  /** 受控初值（URL 恢复 / 工作台集成）；此后由组件内部受控 */
  initialState?: Partial<TagTreeState>
  /** 选中实体变化（带实体类别的稳定身份）；null = 取消选中 */
  onSelectEntity?: (identity: TreeEntityIdentity | null) => void
}

export default function TagDragTree({
  tags,
  onExit,
  initialState,
  onSelectEntity,
}: TagDragTreeProps) {
  const [state, dispatch] = useReducer(tagTreeReducer, {
    ...initialTagTreeState,
    ...initialState,
    expandedKeys: { ...initialTagTreeState.expandedKeys, ...(initialState?.expandedKeys ?? {}) },
  })

  const queryActive = state.keyword.trim() !== '' || state.kindFilter !== 'all'
  const projection = useMemo(
    () =>
      searchTags(tags, {
        view: state.view,
        keyword: state.keyword,
        kindFilter: state.kindFilter,
      }),
    [tags, state.view, state.keyword, state.kindFilter],
  )
  const treeData = useMemo(
    () =>
      buildTagTreeNodes(tags, {
        view: state.view,
        search: projection,
        selectedKey: state.selectedKey,
      }),
    [tags, state.view, projection, state.selectedKey],
  )
  const ancestorKeys = useMemo(() => {
    if (!queryActive) return []
    const byId = new Map(tags.map(t => [t.id, t]))
    return projection.ancestorIds.flatMap(id => {
      const t = byId.get(id)
      return t ? [tagEntityIdentity(t).key] : []
    })
  }, [queryActive, projection, tags])
  const identityByKey = useMemo(
    () => new Map(tags.map(t => [tagEntityIdentity(t).key, tagEntityIdentity(t)] as const)),
    [tags],
  )
  const expandedKeys = effectiveExpandedKeys(state, ancestorKeys)
  const hint = unclassifiedHint(tags)
  const notice = useMemo(() => resolveViewSwitch(state, state.view, tags).notice, [state, tags])

  const handleSwitchView = (view: TagTreeView) => {
    const resolution = resolveViewSwitch(state, view, tags)
    dispatch({ type: 'switchView', view, scopeId: resolution.scopeId ?? state.scopeId })
  }

  return (
    <div>
      <div
        style={{
          marginBottom: 12,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <span style={{ color: 'var(--muted)' }}>
          按视图与类型查看标签（只读，按需展开）；调整层级请在列表中「编辑」该标签的父标签。
        </span>
        <Space>
          <Button icon={<ArrowLeftOutlined />} onClick={onExit}>
            返回列表
          </Button>
        </Space>
      </div>

      <Space style={{ marginBottom: 8 }} wrap>
        <span style={{ color: 'var(--muted)' }}>视图：</span>
        {TAG_TREE_VIEWS.map(view => (
          <Button
            key={view}
            size="small"
            data-testid={`tree-view-${view}`}
            data-active={state.view === view ? 'true' : 'false'}
            type={state.view === view ? 'primary' : 'default'}
            onClick={() => handleSwitchView(view)}
          >
            {TAG_TREE_VIEW_LABEL[view]}
          </Button>
        ))}
        <span style={{ color: 'var(--muted)', marginLeft: 12 }}>搜索：</span>
        <Input
          data-testid="tree-search"
          size="small"
          allowClear={false}
          style={{ width: 200 }}
          placeholder="名称或业务编号"
          value={state.keyword}
          onChange={e => dispatch({ type: 'setKeyword', keyword: e.target.value })}
        />
        <Button
          size="small"
          data-testid="tree-search-clear"
          onClick={() => dispatch({ type: 'clearSearch' })}
        >
          清除
        </Button>
      </Space>

      <Space style={{ marginBottom: 8 }} wrap>
        <span style={{ color: 'var(--muted)' }}>类型过滤：</span>
        {/* 选项**按视图**给（`TAG_KIND_FILTER_OPTIONS_BY_VIEW` 是唯一权威）：
            旧口径用六项并集 ⇒ 空间视图下的「分组/对象/未分类」选了必然空。 */}
        {TAG_KIND_FILTER_OPTIONS_BY_VIEW[state.view].map(option => (
          <Button
            key={option}
            size="small"
            data-testid={`kind-filter-${option}`}
            type={state.kindFilter === option ? 'primary' : 'default'}
            onClick={() => dispatch({ type: 'setKindFilter', kindFilter: option })}
          >
            {option === 'all' ? '全部' : TAG_KIND_LABEL[option]}
          </Button>
        ))}
      </Space>

      {hint && (
        <div
          data-testid="unclassified-hint"
          style={{
            marginBottom: 8,
            color: 'var(--color-warning)',
            background: 'var(--orange-50)',
            padding: '4px 8px',
          }}
        >
          {hint}
        </div>
      )}

      {notice.kind !== 'none' && notice.kind !== 'kept' && (
        <div
          data-testid="view-switch-notice"
          data-notice-kind={notice.kind}
          style={{
            marginBottom: 8,
            color: 'var(--color-info)',
            background: 'var(--blue-50)',
            padding: '4px 8px',
          }}
        >
          {notice.message}
        </div>
      )}

      {projection.isEmpty && (
        <div data-testid="empty-result" style={{ marginBottom: 8, color: 'var(--muted)' }}>
          没有匹配的节点（合法空集）；请调整关键词或类型过滤。
        </div>
      )}

      <Tree
        key={state.view}
        checkable
        selectable
        treeData={treeData}
        expandedKeys={expandedKeys}
        selectedKeys={state.selectedKey ? [state.selectedKey] : []}
        checkedKeys={state.checkedKeys}
        onExpand={keys => dispatch({ type: 'expand', keys: keys.map(String) })}
        onSelect={(_selectedKeys, info) => {
          const key = info.selected ? String(info.node.key) : null
          dispatch({ type: 'select', key })
          onSelectEntity?.(key ? (identityByKey.get(key) ?? null) : null)
        }}
        onCheck={keys => {
          const list = Array.isArray(keys) ? keys : keys.checked
          dispatch({ type: 'setChecked', keys: list.map(String) })
        }}
        style={{ padding: '8px 0' }}
      />
    </div>
  )
}
