import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Space, Tree } from 'antd'
import type { TagWithCount } from '@shared/types'
import {
  TAG_KIND_LABEL,
  ancestorChain,
  searchTags,
  unclassifiedHint,
  type TagKindFilter,
  type TagTreeView,
} from '../tagKind'
import {
  effectiveExpandedKeys,
  buildTagTreeNodes,
  type TagTreeNode,
  type TagTreeState,
} from '../TagDragTree'
import { tagEntityIdentity, type TreeEntityIdentity } from '../tagIdentity'
import { focusRefOf, type TreeFocusRef } from '../focusRef'
import { PENDING_KINDS, PENDING_KIND_LABEL, type PendingKind } from '../unassigned'
import {
  projectWorkbenchTree,
  WORKBENCH_TREE_FILTERS,
  workbenchScopeForNode,
} from './workbenchProjection'
import { IconClose, IconMonitor } from '../../../components/navIcons'
import { buildScopePath, parseEntityKey, type WorkbenchContent } from './workbenchState'

/** 布局权威未就绪时的空集（不冒充段；模块级常量 ⇒ 引用稳定，不制造每次渲染的新对象） */
const EMPTY_LINE_TAG_IDS: ReadonlySet<number> = new Set<number>()

/** 视口兜底上限（实测前的首帧）：不是固定高度，只是"别把页面拉爆" */
const VIEWPORT_FALLBACK_MAX_HEIGHT = '60dvh'

/** 命中视图档位：树形（含祖先行）/ 平铺命中（只列命中 + 祖先路径前缀） */
type HitView = 'tree' | 'flat'

/** 仅消费公开滚动能力，避免依赖底层树实例的内部类型。 */
interface TreeScrollHandle {
  scrollTo: (options: { key: string; align: 'auto' }) => void
}

export interface WorkbenchTreeProps {
  tags: TagWithCount[]
  view: TagTreeView
  scopeId: number | null
  selectedKey: string | null
  revealGroupId?: number | null
  content: WorkbenchContent
  pendingKind: PendingKind | null
  pendingCounts: Record<PendingKind, number>
  onScopeChange: (scopeId: number | null) => void
  onSelectEntity: (identity: TreeEntityIdentity | null, scopeId?: number | null) => void
  onOpenPending: (kind: PendingKind) => void
  /**
   * §P1 行级动作「在大屏聚焦」：回报**目标引用**（`kind`/`id`/`nodeKind`/`lineTagId`）与该行标签，
   * 由外层按既有命令面下发。**不接即不渲染该动作**（不产生死按钮）。
   */
  onFocusInScreen?: (ref: TreeFocusRef, tag: TagWithCount) => void
  /**
   * §P1 段身份权威输入：**有布局行**的线标签 id 集（`segment-layout` 读面的投影；
   * 与后端 `linearLayouts`「有布局行」同源）。缺省/空集 ⇒ 没有任何标签被判为段
   * （**不冒充段**，全按 `space` 档 + `nodeKind` 加注）。
   */
  layoutLineTagIds?: ReadonlySet<number>
  /** 空间管理页隐藏旧版标签工作台退役控件（全库范围、全部/空间冗余过滤与 3 个占位待整理队列） */
  hideLegacyControls?: boolean
}

export default function WorkbenchTree({
  tags,
  view,
  scopeId,
  selectedKey,
  revealGroupId,
  content,
  pendingKind,
  pendingCounts,
  onScopeChange,
  onSelectEntity,
  onOpenPending,
  onFocusInScreen,
  layoutLineTagIds,
  hideLegacyControls = false,
}: WorkbenchTreeProps) {
  const [expandedKeys, setExpandedKeys] = useState<Record<TagTreeView, string[]>>({
    space: [],
    organization: [],
  })
  const [browseByPage, setBrowseByPage] = useState<
    Partial<
      Record<
        TagTreeView,
        {
          keyword: string
          kindFilter: TagKindFilter
          hitView: HitView
          revealGroupId?: number | null
        }
      >
    >
  >({})
  const storedBrowse = browseByPage[view]
  const browse =
    view === 'organization' && (storedBrowse?.revealGroupId ?? null) !== (revealGroupId ?? null)
      ? { keyword: '', kindFilter: 'all' as const, hitView: 'tree' as const }
      : (storedBrowse ?? { keyword: '', kindFilter: 'all' as const, hitView: 'tree' as const })
  const { keyword, kindFilter, hitView } = browse
  const setBrowse = (patch: Partial<typeof browse>) =>
    setBrowseByPage(prev => ({ ...prev, [view]: { ...browse, ...patch, revealGroupId } }))
  const treeTags = useMemo(() => projectWorkbenchTree(tags, view), [tags, view])
  /** 视口实测高度（0 = 未测到：首帧 / 无布局引擎）⇒ 不传 `Tree height`，不声称虚拟滚动 */
  const [viewportHeight, setViewportHeight] = useState(0)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<TreeScrollHandle | null>(null)
  const attachTree = useCallback((tree: TreeScrollHandle | null) => {
    treeRef.current = tree
  }, [])
  const scrolledSelection = useRef<string | null>(null)

  const queryActive = keyword.trim() !== '' || kindFilter !== 'all'
  const projection = useMemo(
    () => searchTags(treeTags, { view, keyword, kindFilter }),
    [treeTags, view, keyword, kindFilter],
  )
  /**
   * `compact`：类型徽标让位给类型图标（`tag-kind-icon` 已带 `title` 与 `data-kind`）。
   * 这是**消费方选择**——独立树组件不传 ⇒ 行为不变（见 `TagTreeProjectionOptions.compact`）。
   */
  const treeData = useMemo(
    () => buildTagTreeNodes(treeTags, { view, search: projection, selectedKey, compact: true }),
    [treeTags, view, projection, selectedKey],
  )
  const ancestorKeys = useMemo(() => {
    if (!queryActive) return []
    const byId = new Map(tags.map(t => [t.id, t]))
    return projection.ancestorIds.flatMap(id => {
      const t = byId.get(id)
      return t ? [tagEntityIdentity(t).key] : []
    })
  }, [queryActive, projection, tags])

  const treeState: TagTreeState = {
    view,
    scopeId,
    selectedKey,
    checkedKeys: [],
    expandedKeys,
    keyword,
    kindFilter,
  }
  const effectiveKeys = effectiveExpandedKeys(treeState, ancestorKeys)
  const identityByKey = useMemo(
    () => new Map(tags.map(t => [tagEntityIdentity(t).key, tagEntityIdentity(t)] as const)),
    [tags],
  )

  /**
   * 「平铺命中」档（2026-10-15）：命中行摊平成根级行 + 祖先路径前缀（路径来自 `buildScopePath`，
   * 与范围说明同一实现）。**只在命中档生效**：无关键词/无过滤时不摊平（那时"命中"= 全量，没有意义）。
   */
  const flatNodes = useMemo<TagTreeNode[] | null>(() => {
    if (hitView !== 'flat' || !queryActive) return null
    const matched = new Set(projection.matchedIds)
    const flat: TagTreeNode[] = []
    const walk = (nodes: TagTreeNode[]) => {
      for (const node of nodes) {
        if (matched.has(node.id)) {
          const { names } = buildScopePath(tags, node.id)
          flat.push({
            ...node,
            children: undefined,
            flatPath: names.slice(0, -1).join(' / '),
          })
        }
        if (node.children) walk(node.children)
      }
    }
    walk(treeData)
    return flat
  }, [hitView, queryActive, projection, treeData, tags])
  const displayData = flatNodes ?? treeData

  /**
   * R1/F3：**选中的实体必须真的出现在树渲染集合里，否则无法被标记**。
   *
   * 树是按需展开的（默认不全展开），因此深链/程序化选中一个嵌套节点时，它的祖先尚未展开 ⇒
   * 节点根本不渲染 ⇒ antd Tree 的 selectedKeys 落空（root 节点天然可见，所以只有嵌套节点暴露该问题）。
   * 这里在「视图 × 选中键」变化时把该节点的**祖先链**并入用户展开集合，且同一组合只做一次
   * （`autoExpandedRef`）⇒ 之后用户仍可自由折叠，不与用户意图打架。
   */
  const autoExpandedRef = useRef<Partial<Record<TagTreeView, string | null>>>({})
  useEffect(() => {
    if (autoExpandedRef.current[view] === selectedKey) return
    autoExpandedRef.current[view] = selectedKey
    if (!selectedKey) return
    const ref = parseEntityKey(selectedKey)
    if (!ref || ref.category === 'assembly') return
    const byId = new Map(tags.map(t => [t.id, t]))
    const ancestorKeys = ancestorChain(treeTags, ref.id).ancestorIds.flatMap(id => {
      const ancestor = byId.get(id)
      return ancestor ? [tagEntityIdentity(ancestor).key] : []
    })
    if (ancestorKeys.length === 0) return
    setExpandedKeys(prev => ({
      ...prev,
      [view]: Array.from(new Set([...(prev[view] ?? []), ...ancestorKeys])),
    }))
  }, [selectedKey, view, tags, treeTags])

  // 虚拟树中仅设置 selectedKeys 不会滚动；等祖先展开和视口就绪后让程序选中的记录可见。
  useEffect(() => {
    if (!selectedKey || viewportHeight <= 0 || !treeRef.current) return
    const signature = `${view}:${selectedKey}`
    if (scrolledSelection.current === signature) return
    const selected = treeTags.find(tag => tagEntityIdentity(tag).key === selectedKey)
    if (!selected) return
    if (
      queryActive &&
      !projection.matchedIds.includes(selected.id) &&
      !projection.ancestorIds.includes(selected.id)
    )
      return
    const parents = ancestorChain(treeTags, selected.id).ancestorIds
    if (!flatNodes && parents.some(id => !effectiveKeys.includes(`tag:${id}`))) return
    const frame = requestAnimationFrame(() => {
      treeRef.current?.scrollTo({ key: selectedKey, align: 'auto' })
      scrolledSelection.current = signature
    })
    return () => cancelAnimationFrame(frame)
  }, [
    selectedKey,
    view,
    viewportHeight,
    treeTags,
    queryActive,
    projection,
    flatNodes,
    effectiveKeys,
  ])

  /**
   * 视口高度实测（2026-10-15）：高度必须来自**容器**而不是常量。
   * `ResizeObserver` 在 observe 后立即回调一次（规范行为）；环境没有 RO（或测试未驱动）时保持 0，
   * 由 `data-virtual=false` + CSS 兜底上限显式降级 —— 不谎称虚拟滚动。
   */
  useEffect(() => {
    const el = viewportRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      const measured = entry?.contentRect?.height ?? el.clientHeight ?? 0
      const next = Number.isFinite(measured) && measured > 0 ? Math.round(measured) : 0
      setViewportHeight(prev => (prev === next ? prev : next))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const hint = view === 'organization' ? unclassifiedHint(tags) : null

  /**
   * §P1：段身份权威输入 = **有布局行**的线标签集合（由外层从 `segment-layout` 读面传入；
   * 未就绪 ⇒ 空集 ⇒ **不冒充段**）。判据（段 = 该线的直接子标签，排除组织节点）见 `focusRef.ts`。
   */
  const lineTagIds = layoutLineTagIds ?? EMPTY_LINE_TAG_IDS

  /** 行级动作「在大屏聚焦」：**只回报目标引用**，不触碰选中/范围（与点击行的手势分离） */
  const focusActionOf = (node: TagTreeNode) => {
    if (!onFocusInScreen) return null
    const tag = tags.find(t => t.id === node.id)
    if (!tag) return null
    const ref = focusRefOf(tag, lineTagIds)
    const label = `在大屏聚焦该节点（${ref.kind}${ref.nodeKind === 'object' ? ' · 对象' : ref.nodeKind === 'member' ? ' · 摆放实例' : ''}）`
    return (
      <Button
        size="small"
        type="text"
        className="space-object-tree-focus"
        data-testid={`tree-focus-${node.entity.key}`}
        title={label}
        aria-label={label}
        icon={<IconMonitor style={{ width: 13, height: 13 }} />}
        // 关键：**阻断冒泡** ⇒ 不触发 Tree 的 onSelect（选中 + 范围跟随是另一条手势，避免误触）
        onClick={event => {
          event.stopPropagation()
          onFocusInScreen(ref, tag)
        }}
      />
    )
  }

  return (
    <div
      data-testid="workbench-tree"
      className="space-object-tree"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, height: '100%' }}
    >
      {/* 工具区（2026-10-15 压缩）：第一行 = 视图 + 搜索；第二行 = 范围 + 类型过滤 */}
      <div className="space-object-tree-toolbar">
        <div className="space-object-tree-toolbar-row">
          <Input
            data-testid="tree-search"
            className="space-object-tree-search"
            size="small"
            allowClear={false}
            placeholder="名称或业务编号"
            value={keyword}
            onChange={e => setBrowse({ keyword: e.target.value })}
            aria-label="树搜索"
            // min-width 压到 96：260px 两栏档里「视图 + 搜索」才能同排一行（120 会折行多吃 30px）
            style={{ minWidth: 96 }}
          />
        </div>

        <Space wrap size={4}>
          <Button
            size="small"
            className="space-object-tree-icon-button"
            data-testid="tree-search-clear"
            title="清除搜索"
            aria-label="清除搜索"
            icon={<IconClose style={{ width: 13, height: 13 }} />}
            onClick={() => setBrowse({ keyword: '' })}
          />
          {!hideLegacyControls && (
            <>
              <Button
                size="small"
                data-testid="scope-reset"
                data-active={scopeId === null ? 'true' : 'false'}
                type={scopeId === null ? 'primary' : 'default'}
                onClick={() => onScopeChange(null)}
              >
                全库范围
              </Button>
              {WORKBENCH_TREE_FILTERS[view].map(option => (
                <Button
                  key={option}
                  size="small"
                  data-testid={`kind-filter-${option}`}
                  data-active={kindFilter === option ? 'true' : 'false'}
                  type={kindFilter === option ? 'primary' : 'default'}
                  onClick={() => setBrowse({ kindFilter: option })}
                >
                  {option === 'all' ? '全部' : TAG_KIND_LABEL[option]}
                </Button>
              ))}
            </>
          )}
        </Space>
      </div>

      {hint && (
        <div
          data-testid="unclassified-hint"
          style={{
            color: 'var(--color-warning)',
            background: 'var(--orange-50)',
            padding: '4px 8px',
            fontSize: 12,
          }}
        >
          {hint}
        </div>
      )}

      {/*
        命中读数（2026-10-15）：命中数与「仅作路径的祖先数」都直接读投影，不重算匹配。
        只在**真的在查**（有关键词或类型过滤）且**有命中**时出现：未命中时下方 `empty-result`
        已经说明「合法空集」，再显示一次「命中 0 条」只会像失败读数。
      */}
      {queryActive && !projection.isEmpty && (
        <div data-testid="tree-hit-summary" className="space-object-tree-summary">
          <span data-testid="tree-hit-count">
            命中 {projection.matchedIds.length} 条 · 祖先 {projection.ancestorIds.length} 条仅作路径
          </span>
          <Space size={4}>
            <Button
              size="small"
              data-testid="hit-view-tree"
              data-active={hitView === 'tree' ? 'true' : 'false'}
              type={hitView === 'tree' ? 'primary' : 'default'}
              onClick={() => setBrowse({ hitView: 'tree' })}
            >
              树形
            </Button>
            <Button
              size="small"
              data-testid="hit-view-flat"
              data-active={hitView === 'flat' ? 'true' : 'false'}
              type={hitView === 'flat' ? 'primary' : 'default'}
              onClick={() => setBrowse({ hitView: 'flat' })}
            >
              平铺命中
            </Button>
          </Space>
        </div>
      )}

      {projection.isEmpty && (
        <div data-testid="empty-result" style={{ color: 'var(--muted)', fontSize: 12 }}>
          没有匹配的节点（合法空集）；请调整关键词或类型过滤。
        </div>
      )}

      {/*
        树视口：高度由容器实测驱动（`data-viewport-height`），实测值直接交给 antd `Tree height`
        ⇒ 大子树走虚拟滚动。实测前用 `60dvh` 兜底并允许自身滚动（`data-virtual=false`），
        避免首帧/无布局引擎时内容被裁掉。
      */}
      <div
        ref={viewportRef}
        data-testid="tree-viewport"
        className="space-object-tree-viewport"
        data-viewport-height={viewportHeight}
        data-virtual={viewportHeight > 0 ? 'true' : 'false'}
        style={{
          ['--workbench-tree-max-height' as string]: VIEWPORT_FALLBACK_MAX_HEIGHT,
          flex: '1 1 auto',
          minHeight: 240,
          overflow: viewportHeight > 0 ? 'hidden' : 'auto',
          maxHeight: viewportHeight > 0 ? undefined : VIEWPORT_FALLBACK_MAX_HEIGHT,
        }}
      >
        {displayData.length === 0 ? (
          <div
            data-testid="tree-empty"
            style={{ color: 'var(--muted)', fontSize: 12, padding: '8px 0' }}
          >
            当前页面没有可见节点。
          </div>
        ) : (
          <Tree
            ref={attachTree}
            key={view}
            selectable
            treeData={displayData}
            height={viewportHeight > 0 ? viewportHeight : undefined}
            // 平铺档的节点没有子级 ⇒ 展开集合无意义（传空集合避免残留展开态影响首帧）
            expandedKeys={flatNodes ? [] : effectiveKeys}
            selectedKeys={selectedKey ? [selectedKey] : []}
            onExpand={keys => setExpandedKeys(prev => ({ ...prev, [view]: keys.map(String) }))}
            // §P1 行级动作：标题右侧追加「在大屏聚焦」（未接线回调 ⇒ 不渲染，不产生死按钮）
            titleRender={node => {
              const tagNode = node as TagTreeNode
              const action = focusActionOf(tagNode)
              // antd `DataNode.title` 的联合里含**函数形态**（懒渲染回调）；本域标题恒由
              // `renderNodeTitle` 产出 ReactNode ⇒ 就地收窄（不改运行时取值）
              const title = tagNode.title as ReactNode
              const flatPath = tagNode.flatPath ?? ''
              if (!action && !flatPath) return title
              return (
                <span
                  className="space-object-tree-row"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
                  data-testid={`tree-row-${tagNode.entity.key}`}
                >
                  {flatPath && (
                    <span
                      data-testid={`flat-path-${tagNode.entity.key}`}
                      className="space-object-tree-flat-path"
                      title={flatPath}
                    >
                      {flatPath} /
                    </span>
                  )}
                  {title}
                  {action}
                </span>
              )
            }}
            onSelect={(_keys, info) => {
              const key = info.selected ? String(info.node.key) : null
              const identity = key ? (identityByKey.get(key) ?? null) : null
              const tag = identity ? tags.find(t => t.id === identity.id) : undefined
              onSelectEntity(identity, tag ? workbenchScopeForNode(tag, treeTags) : undefined)
            }}
            style={{ padding: '4px 0' }}
          />
        )}
      </div>

      <div
        data-testid="pending-entries"
        className="space-object-tree-pending"
        style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}
      >
        <span
          className="space-object-tree-pending-label"
          title="待整理（派生清单，非新空间）"
          style={{ color: 'var(--muted)', fontSize: 12, marginRight: 8 }}
        >
          待整理
        </span>
        <Space wrap size={4}>
          {(hideLegacyControls ? (['no-space'] as const) : PENDING_KINDS).map(kind => (
            <Button
              key={kind}
              size="small"
              data-testid={`pending-entry-${kind}`}
              data-active={content === 'pending' && pendingKind === kind ? 'true' : 'false'}
              type={content === 'pending' && pendingKind === kind ? 'primary' : 'default'}
              onClick={() => onOpenPending(kind)}
            >
              {PENDING_KIND_LABEL[kind]}（{pendingCounts[kind]}）
            </Button>
          ))}
        </Space>
      </div>
    </div>
  )
}
