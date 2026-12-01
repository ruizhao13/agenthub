import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GripVertical,
  Layers,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sun,
  X
} from 'lucide-react'
import type {
  ProjectGroup,
  SessionRunStatus,
  SessionSummary
} from '@shared/types'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'
import { VENDOR_LABEL } from '@shared/vendors'
import { StatusDot } from './StatusDot'
import {
  formatMonthDay,
  formatRelativeTime,
  formatShortDateTime
} from '@renderer/lib/format'

const COLLAPSED_SESSIONS_KEY = 'agenthub.sidebar.collapsedSessions'
const COLLAPSED_PROJECTS_KEY = 'agenthub.sidebar.collapsedProjects'
const SHOW_ARCHIVED_KEY = 'agenthub.sidebar.showArchived'
const PROJECT_ORDER_KEY = 'agenthub.sidebar.projectOrder'
/** Marks a drag as a project being moved, so other drags (files, text) are left alone. */
const PROJECT_DRAG_TYPE = 'application/x-agenthub-project'
const INDENT_PX = 16
const MAX_INDENT_DEPTH = 4

function loadIdSet(key: string): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]')
    return new Set(
      Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []
    )
  } catch {
    return new Set()
  }
}

function saveIdSet(key: string, ids: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...ids]))
  } catch {
    // Storage unavailable: the collapse state just won't survive a restart.
  }
}

function loadProjectOrder(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROJECT_ORDER_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function saveProjectOrder(order: string[]): void {
  try {
    localStorage.setItem(PROJECT_ORDER_KEY, JSON.stringify(order))
  } catch {
    // Storage unavailable: the order holds until the window reloads
  }
}

/** Each of Claude.app's temporary chats gets a folder of its own here. */
const SCRATCH_WORKSPACE = /\/Library\/Application Support\/Claude[^/]*\/scratch-workspaces\//

/** Claude.app's temporary chats stay below the real projects, so a new one never pushes them down. */
const isScratchWorkspace = (cwd: string): boolean => SCRATCH_WORKSPACE.test(cwd)

/** When a project was first used: its oldest chat, archived ones included. */
function firstUsedAt(group: ProjectGroup): number {
  let first = Infinity
  for (const s of group.sessions) {
    if (s.createdAt > 0 && s.createdAt < first) first = s.createdAt
  }
  return Number.isFinite(first) ? first : group.latestUpdatedAt
}

/**
 * Projects keep the place they were given: chatting in one never moves it, only a drag does.
 * Projects without a place yet go on top, the most recently started first, so the first time
 * the list is ordered by when each project was first used.
 */
function placeNewProjects(order: string[], groups: ProjectGroup[]): string[] {
  const placed = new Set(order)
  const fresh = groups
    .filter((g) => !placed.has(g.cwd))
    .sort((a, b) => firstUsedAt(b) - firstUsedAt(a))
    .map((g) => g.cwd)
  return fresh.length > 0 ? [...fresh, ...order] : order
}

/** The order with `cwd` moved to just before, or just after, `target`. */
function moveProject(order: string[], cwd: string, target: string, after: boolean): string[] {
  if (cwd === target) return order
  const rest = order.filter((c) => c !== cwd)
  const at = rest.indexOf(target)
  if (at < 0) return order
  rest.splice(after ? at + 1 : at, 0, cwd)
  return rest
}

const sameOrder = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((c, i) => c === b[i])

interface TreeRow {
  session: SessionSummary
  depth: number
  /** Direct children, so the toggle can show whether there is anything to expand. */
  childCount: number
  /** All descendants currently hidden because this row is collapsed. */
  hiddenCount: number
  collapsed: boolean
}

/**
 * Flattens a project's sessions into an indented tree of any depth, the way
 * Claude.app nests spawned and side sessions under their parent.
 */
function buildSessionRows(
  sessions: SessionSummary[],
  collapsedIds: Set<string>,
  forceExpand: boolean
): TreeRow[] {
  const byLocalId = new Map<string, SessionSummary>()
  for (const s of sessions) {
    if (s.desktopLocalId) byLocalId.set(s.desktopLocalId, s)
  }

  const childrenOf = new Map<string, SessionSummary[]>()
  const roots: SessionSummary[] = []
  for (const s of sessions) {
    const parentId = s.parentDesktopLocalId
    if (parentId && parentId !== s.desktopLocalId && byLocalId.has(parentId)) {
      const list = childrenOf.get(parentId) || []
      list.push(s)
      childrenOf.set(parentId, list)
    } else {
      roots.push(s)
    }
  }

  const kidsOf = (s: SessionSummary): SessionSummary[] =>
    (s.desktopLocalId && childrenOf.get(s.desktopLocalId)) || []

  const rows: TreeRow[] = []
  const placed = new Set<string>()

  const hide = (s: SessionSummary): number => {
    if (placed.has(s.sessionId)) return 0
    placed.add(s.sessionId)
    let count = 1
    for (const kid of kidsOf(s)) count += hide(kid)
    return count
  }

  const walk = (s: SessionSummary, depth: number): void => {
    if (placed.has(s.sessionId)) return
    placed.add(s.sessionId)
    const kids = kidsOf(s)
    const collapsed =
      !forceExpand && kids.length > 0 && collapsedIds.has(s.sessionId)
    const row: TreeRow = {
      session: s,
      depth,
      childCount: kids.length,
      hiddenCount: 0,
      collapsed
    }
    rows.push(row)
    for (const kid of kids) {
      if (collapsed) row.hiddenCount += hide(kid)
      else walk(kid, depth + 1)
    }
  }

  for (const root of roots) walk(root, 0)
  // Sessions caught in a parent cycle are never reached from a root; still show them.
  for (const s of sessions) walk(s, 0)
  return rows
}

/**
 * Sessions sharing a title get a short creation date (with time when the
 * dates collide too) so they can be told apart at a glance.
 */
function duplicateTitleLabels(sessions: SessionSummary[]): Map<string, string> {
  const byTitle = new Map<string, SessionSummary[]>()
  for (const s of sessions) {
    const list = byTitle.get(s.title) || []
    list.push(s)
    byTitle.set(s.title, list)
  }
  const labels = new Map<string, string>()
  for (const list of byTitle.values()) {
    if (list.length < 2) continue
    const days = list.map((s) => formatMonthDay(s.createdAt))
    const candidates =
      new Set(days).size === days.length
        ? days
        : list.map((s) => formatShortDateTime(s.createdAt))
    // A label that doesn't tell them apart is just noise; the relative time still differs.
    if (new Set(candidates).size < candidates.length) continue
    list.forEach((s, i) => labels.set(s.sessionId, candidates[i]))
  }
  return labels
}

/** The index can list one session twice; show it once. */
function uniqueSessions(sessions: SessionSummary[]): SessionSummary[] {
  const seen = new Set<string>()
  return sessions.filter((s) => {
    if (seen.has(s.sessionId)) return false
    seen.add(s.sessionId)
    return true
  })
}

/** Search keeps each match's ancestors so a nested result stays under its parent. */
function filterGroupSessions(
  group: ProjectGroup,
  query: string
): { sessions: SessionSummary[]; matchedIds: Set<string> } {
  if (group.projectName.toLowerCase().includes(query)) {
    return {
      sessions: group.sessions,
      matchedIds: new Set(group.sessions.map((s) => s.sessionId))
    }
  }

  const matches = group.sessions.filter(
    (s) =>
      s.title.toLowerCase().includes(query) ||
      Boolean(s.boundAccountLabel?.toLowerCase().includes(query))
  )
  const matchedIds = new Set(matches.map((s) => s.sessionId))
  if (matches.length === 0) return { sessions: [], matchedIds }

  const byLocalId = new Map<string, SessionSummary>()
  for (const s of group.sessions) {
    if (s.desktopLocalId) byLocalId.set(s.desktopLocalId, s)
  }
  const keep = new Set<string>()
  for (const m of matches) {
    let cur: SessionSummary | undefined = m
    while (cur && !keep.has(cur.sessionId)) {
      keep.add(cur.sessionId)
      cur = cur.parentDesktopLocalId
        ? byLocalId.get(cur.parentDesktopLocalId)
        : undefined
    }
  }
  return {
    sessions: group.sessions.filter((s) => keep.has(s.sessionId)),
    matchedIds
  }
}

export const LeftSidebar: React.FC = () => {
  const collapsed = useWorkbenchStore((s) => s.sidebarCollapsed)
  const search = useWorkbenchStore((s) => s.sidebarSearch)
  const setSearch = useWorkbenchStore((s) => s.setSidebarSearch)
  const projectGroups = useWorkbenchStore((s) => s.projectGroups)
  const setProjectGroups = useWorkbenchStore((s) => s.setProjectGroups)
  const accounts = useWorkbenchStore((s) => s.accounts)
  const tabs = useWorkbenchStore((s) => s.tabs)
  const activeTabId = useWorkbenchStore((s) => s.activeTabId)
  const splitTabId = useWorkbenchStore((s) => s.splitTabId)
  const unreadSessionIds = useWorkbenchStore((s) => s.unreadSessionIds)
  const openHistoricalSession = useWorkbenchStore((s) => s.openHistoricalSession)
  const openNewSessionModal = useWorkbenchStore((s) => s.openNewSessionModal)
  const setAccountModalOpen = useWorkbenchStore((s) => s.setAccountModalOpen)
  const theme = useWorkbenchStore((s) => s.theme)
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme)

  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadIdSet(COLLAPSED_PROJECTS_KEY)
  )
  const [collapsedSessions, setCollapsedSessions] = useState<Set<string>>(() =>
    loadIdSet(COLLAPSED_SESSIONS_KEY)
  )
  const [showArchived, setShowArchived] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SHOW_ARCHIVED_KEY) === '1'
    } catch {
      return false
    }
  })
  const [savedProjectOrder, setSavedProjectOrder] = useState<string[]>(loadProjectOrder)
  const [draggingCwd, setDraggingCwd] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ cwd: string; after: boolean } | null>(null)
  /** A project moved with the keyboard, whose header gets focus back once it is in place. */
  const refocusCwd = useRef<string | null>(null)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [syncingBridge, setSyncingBridge] = useState(false)
  const [syncToast, setSyncToast] = useState<{
    ok: boolean
    text: string
  } | null>(null)

  const activeSessionIds = useMemo(() => {
    const activeTab = tabs.find((t) => t.id === activeTabId)
    const splitTab = tabs.find((t) => t.id === splitTabId)
    return new Set(
      [activeTab?.sessionId, splitTab?.sessionId].filter(Boolean) as string[]
    )
  }, [tabs, activeTabId, splitTabId])

  const liveStatusBySessionId = useMemo(() => {
    const map = new Map<string, SessionRunStatus>()
    for (const t of tabs) {
      if (t.sessionId && t.status !== 'idle') {
        map.set(t.sessionId, t.status)
      }
    }
    return map
  }, [tabs])

  const unread = useMemo(() => new Set(unreadSessionIds), [unreadSessionIds])

  const query = search.trim().toLowerCase()

  // The index lists projects by their latest chat; the sidebar keeps its own steady order.
  // A project seen for the first time is placed on top and its place saved, so it holds
  // even after the project's oldest chats are cleaned up.
  const projectOrder = useMemo(
    () => placeNewProjects(savedProjectOrder, projectGroups),
    [savedProjectOrder, projectGroups]
  )
  useEffect(() => {
    if (projectOrder === savedProjectOrder) return
    saveProjectOrder(projectOrder)
    setSavedProjectOrder(projectOrder)
  }, [projectOrder, savedProjectOrder])

  useEffect(() => {
    const cwd = refocusCwd.current
    if (!cwd) return
    refocusCwd.current = null
    for (const el of document.querySelectorAll<HTMLElement>('[data-project-toggle]')) {
      if (el.dataset.projectToggle === cwd) el.focus()
    }
  }, [projectOrder])

  const allGroups = useMemo(() => {
    const place = new Map(projectOrder.map((cwd, i) => [cwd, i]))
    // Real projects first, then Claude.app's temporary chats, each in the saved order
    const rank = (cwd: string): number =>
      (isScratchWorkspace(cwd) ? projectOrder.length : 0) + (place.get(cwd) ?? -1)
    return projectGroups
      .map((g) => ({ ...g, sessions: uniqueSessions(g.sessions) }))
      .sort((a, b) => rank(a.cwd) - rank(b.cwd))
  }, [projectGroups, projectOrder])

  const archivedCount = useMemo(
    () =>
      allGroups.reduce(
        (acc, g) => acc + g.sessions.filter((s) => s.isArchived).length,
        0
      ),
    [allGroups]
  )

  // Sessions archived in Claude.app stay out of the way (search still finds them),
  // except one that is open right now
  const uniqueGroups = useMemo(
    () =>
      showArchived || query
        ? allGroups
        : allGroups
            .map((g) => ({
              ...g,
              sessions: g.sessions.filter(
                (s) => !s.isArchived || activeSessionIds.has(s.sessionId)
              )
            }))
            .filter((g) => g.sessions.length > 0),
    [allGroups, showArchived, query, activeSessionIds]
  )

  const toggleShowArchived = (): void => {
    setShowArchived((prev) => {
      const next = !prev
      try {
        localStorage.setItem(SHOW_ARCHIVED_KEY, next ? '1' : '0')
      } catch {
        // Storage unavailable: the choice lasts until the window reloads
      }
      return next
    })
  }

  const visibleGroups = useMemo(() => {
    return uniqueGroups
      .map((group) => {
        const { sessions, matchedIds } = query
          ? filterGroupSessions(group, query)
          : { sessions: group.sessions, matchedIds: null }
        return {
          group,
          matchedIds,
          dupLabels: duplicateTitleLabels(group.sessions),
          rows: buildSessionRows(sessions, collapsedSessions, Boolean(query))
        }
      })
      .filter((g) => g.rows.length > 0)
  }, [uniqueGroups, query, collapsedSessions])

  const totalSessionsCount = useMemo(
    () => allGroups.reduce((acc, g) => acc + g.sessions.length, 0),
    [allGroups]
  )

  if (collapsed) return null

  const toggleProject = (cwd: string): void => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(cwd)) next.delete(cwd)
      else next.add(cwd)
      saveIdSet(COLLAPSED_PROJECTS_KEY, next)
      return next
    })
  }

  const reorderProjects = (next: string[]): void => {
    if (sameOrder(next, projectOrder)) return
    saveProjectOrder(next)
    setSavedProjectOrder(next)
  }

  const endProjectDrag = (): void => {
    setDraggingCwd(null)
    setDropAt(null)
  }

  // Over a project, the drop goes above it in its top half and below it in its bottom half;
  // over the gap between two projects, the last place shown stays
  const onTreeDragOver = (e: React.DragEvent): void => {
    if (!draggingCwd) return
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-project-cwd]')
    const cwd = el?.dataset.projectCwd
    if (el && cwd && isScratchWorkspace(cwd) !== isScratchWorkspace(draggingCwd)) {
      // Projects and Claude.app's temporary chats each move only among themselves:
      // no drop here (the cursor says so)
      if (dropAt) setDropAt(null)
      return
    }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (!el || !cwd) return
    const rect = el.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    if (dropAt?.cwd !== cwd || dropAt.after !== after) setDropAt({ cwd, after })
  }

  const onTreeDrop = (e: React.DragEvent): void => {
    if (!draggingCwd) return
    e.preventDefault()
    if (dropAt) reorderProjects(moveProject(projectOrder, draggingCwd, dropAt.cwd, dropAt.after))
    endProjectDrag()
  }

  /** Where a drop would land, unless it would leave the project where it is. */
  const dropLineFor = (cwd: string): 'before' | 'after' | null => {
    if (!draggingCwd || dropAt?.cwd !== cwd) return null
    if (sameOrder(moveProject(projectOrder, draggingCwd, cwd, dropAt.after), projectOrder)) {
      return null
    }
    return dropAt.after ? 'after' : 'before'
  }

  /** ⌥↑ / ⌥↓ on a project header moves it past the project shown above or below it. */
  const moveProjectByKey = (cwd: string, up: boolean): void => {
    const i = visibleGroups.findIndex((v) => v.group.cwd === cwd)
    const neighbor = visibleGroups[up ? i - 1 : i + 1]
    if (i < 0 || !neighbor) return
    if (isScratchWorkspace(neighbor.group.cwd) !== isScratchWorkspace(cwd)) return
    refocusCwd.current = cwd
    reorderProjects(moveProject(projectOrder, cwd, neighbor.group.cwd, !up))
  }

  const toggleSession = (sessionId: string): void => {
    setCollapsedSessions((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      saveIdSet(COLLAPSED_SESSIONS_KEY, next)
      return next
    })
  }

  const handleRebuild = async (): Promise<void> => {
    setRefreshing(true)
    try {
      const next = await window.agentHub.rebuildSessionIndex()
      setProjectGroups(next)
    } finally {
      setRefreshing(false)
    }
  }

  const handleSyncOfficialApp = async (): Promise<void> => {
    setSyncingBridge(true)
    try {
      const res = await window.agentHub.runDesktopBridgeAction('sync')
      setSyncToast({
        ok: true,
        text: `已同步 ${res.canonicalSessionCount} 条会话到 ${res.accountTargets.length} 个 Claude.app 账号，在 Claude.app 里按 Cmd+R 刷新即可看到`
      })
    } catch (err: any) {
      setSyncToast({
        ok: false,
        text: `同步失败：${err?.message || String(err)}`
      })
    } finally {
      setSyncingBridge(false)
      setTimeout(() => setSyncToast(null), 4500)
    }
  }

  const commitRename = async (s: SessionSummary): Promise<void> => {
    setEditingSessionId(null)
    if (editingTitle.trim() && editingTitle.trim() !== s.title) {
      await window.agentHub.renameSession(
        s.sessionId,
        s.projectSlug,
        editingTitle.trim()
      )
    }
  }

  return (
    <aside className="flex h-full w-[276px] shrink-0 select-none flex-col border-r border-claude-border bg-claude-sidebar">
      {/* Title bar zone: the macOS traffic lights sit on the left */}
      <div className="app-drag flex h-12 shrink-0 items-center justify-end gap-1 px-3 pt-1">
        <button
          type="button"
          onClick={handleRebuild}
          title="重新扫描本机会话"
          aria-label="重新扫描本机会话"
          className="app-no-drag rounded-lg p-1.5 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
          />
        </button>
        <button
          type="button"
          onClick={() => openNewSessionModal(null)}
          className="app-no-drag inline-flex items-center gap-1 rounded-lg bg-claude-surface px-2.5 py-1 text-xs font-medium text-claude-text shadow-sm ring-1 ring-claude-border transition hover:ring-claude-borderStrong"
        >
          <Plus className="h-3.5 w-3.5 text-claude-accent" />
          <span>新对话</span>
        </button>
      </div>

      {/* Search */}
      <div className="px-3 pb-2">
        <div className="flex items-center gap-2 rounded-lg border border-claude-border bg-claude-surface/75 px-2.5 py-1.5 transition focus-within:border-claude-borderStrong focus-within:bg-claude-surface">
          <Search className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearch('')
            }}
            placeholder={`搜索 ${totalSessionsCount} 个会话`}
            aria-label="搜索会话"
            className="w-full bg-transparent text-xs text-claude-text placeholder:text-claude-faint focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="清除搜索"
              className="rounded p-0.5 text-claude-muted hover:text-claude-text"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Project groups with their nested session trees */}
      <div
        role="tree"
        aria-label="会话"
        onDragOver={onTreeDragOver}
        onDrop={onTreeDrop}
        className="flex-1 space-y-3 overflow-y-auto px-2 pb-2 pt-1"
      >
        {visibleGroups.length === 0 ? (
          <div className="px-3 py-10 text-center text-xs text-claude-muted">
            {query ? (
              <>
                <div>没有找到包含「{search.trim()}」的会话</div>
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="mt-2 rounded-lg px-2.5 py-1 text-xs font-medium text-claude-accent hover:bg-claude-accent/10"
                >
                  清除搜索
                </button>
              </>
            ) : (
              <>
                <div>还没有会话</div>
                <button
                  type="button"
                  onClick={() => openNewSessionModal(null)}
                  className="mt-2 rounded-lg px-2.5 py-1 text-xs font-medium text-claude-accent hover:bg-claude-accent/10"
                >
                  新建对话
                </button>
              </>
            )}
          </div>
        ) : (
          visibleGroups.map(({ group, rows, matchedIds, dupLabels }, groupIndex) => {
            const isClosed = !query && collapsedProjects.has(group.cwd)
            // Moving projects works on the full list, so not while it is filtered by a search
            const canMove = !query
            const dropLine = dropLineFor(group.cwd)
            const startsTempChats =
              isScratchWorkspace(group.cwd) &&
              (groupIndex === 0 || !isScratchWorkspace(visibleGroups[groupIndex - 1].group.cwd))

            return (
              <React.Fragment key={group.cwd}>
                {startsTempChats && (
                  <div
                    aria-hidden
                    className="px-2 pt-1 text-2xs font-medium text-claude-faint"
                  >
                    Claude.app 临时对话
                  </div>
                )}
                <div
                  role="group"
                  data-project-cwd={group.cwd}
                  className={`relative space-y-px transition-opacity ${
                    draggingCwd === group.cwd ? 'opacity-40' : ''
                  }`}
                >
                  <div
                    draggable={canMove}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData(PROJECT_DRAG_TYPE, group.cwd)
                      setDraggingCwd(group.cwd)
                    }}
                    onDragEnd={endProjectDrag}
                    className="group flex h-7 items-center gap-1 rounded-lg pl-1 pr-1 hover:bg-claude-text/[0.04]"
                  >
                    <button
                      type="button"
                      onClick={() => toggleProject(group.cwd)}
                      onKeyDown={(e) => {
                        if (!canMove || !e.altKey) return
                        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
                        e.preventDefault()
                        moveProjectByKey(group.cwd, e.key === 'ArrowUp')
                      }}
                      data-project-toggle={group.cwd}
                      aria-expanded={!isClosed}
                      aria-keyshortcuts={canMove ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left"
                    >
                      {isClosed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                      )}
                      {/* On hover the folder turns into a grip: the header can be dragged */}
                      <span className="relative h-3.5 w-3.5 shrink-0">
                        <FolderGit2
                          className={`h-3.5 w-3.5 text-claude-muted ${canMove ? 'group-hover:opacity-0' : ''}`}
                        />
                        {canMove && (
                          <span
                            title="拖动可调整项目顺序（也可以用 ⌥↑ ⌥↓）"
                            className="absolute inset-0 cursor-grab opacity-0 group-hover:opacity-100"
                          >
                            <GripVertical className="h-3.5 w-3.5 text-claude-muted" />
                          </span>
                        )}
                      </span>
                      <span className="truncate text-[12.5px] font-semibold text-claude-text/90">
                        {group.projectName}
                      </span>
                      <span className="text-2xs tabular-nums text-claude-muted">
                        {group.sessions.length}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openNewSessionModal(group.cwd)}
                      title={`在 ${group.projectName} 新建对话`}
                      aria-label={`在 ${group.projectName} 新建对话`}
                      className="rounded-md p-0.5 text-claude-muted opacity-0 transition hover:bg-claude-text/[0.06] hover:text-claude-text focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {!isClosed &&
                    rows.map((row) => {
                      const s = row.session
                      const isSelected = activeSessionIds.has(s.sessionId)
                      const isContextOnly = Boolean(
                        matchedIds && !matchedIds.has(s.sessionId)
                      )
                      const effectiveStatus =
                        liveStatusBySessionId.get(s.sessionId) || s.status
                      const dupLabel = dupLabels.get(s.sessionId)
                      const rowTitle = [
                        s.title,
                        s.boundAccountLabel ? `账号：${s.boundAccountLabel}` : '',
                        s.isWorktree
                          ? `Worktree：${s.gitBranch || '独立分支'}`
                          : '',
                        s.isArchived ? '已在 Claude.app 归档' : ''
                      ]
                        .filter(Boolean)
                        .join('\n')

                      return (
                        <div
                          key={s.sessionId}
                          role="treeitem"
                          aria-level={row.depth + 1}
                          aria-selected={isSelected}
                          aria-expanded={
                            row.childCount > 0 ? !row.collapsed : undefined
                          }
                          tabIndex={0}
                          title={rowTitle}
                          onClick={(e) =>
                            openHistoricalSession(s, {
                              inNewTab: e.metaKey || e.ctrlKey,
                              inSplitPane: e.altKey
                            })
                          }
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return
                            if (e.key === 'Enter') openHistoricalSession(s)
                            if (row.childCount > 0) {
                              if (e.key === 'ArrowLeft' && !row.collapsed) {
                                toggleSession(s.sessionId)
                              }
                              if (e.key === 'ArrowRight' && row.collapsed) {
                                toggleSession(s.sessionId)
                              }
                            }
                          }}
                          style={{
                            // Titles line up under the project's folder icon
                            paddingLeft:
                              24 + Math.min(row.depth, MAX_INDENT_DEPTH) * INDENT_PX
                          }}
                          className={`group relative flex h-8 cursor-pointer items-center gap-2 rounded-lg pr-2 transition ${
                            isSelected
                              ? 'bg-claude-surface text-claude-text shadow-sm ring-1 ring-claude-border'
                              : 'text-claude-text/80 hover:bg-claude-text/[0.05] hover:text-claude-text'
                          } ${isContextOnly || s.isArchived ? 'opacity-60' : ''}`}
                        >
                          {editingSessionId === s.sessionId ? (
                            <input
                              autoFocus
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onBlur={() => commitRename(s)}
                              onKeyDown={(e) => {
                                e.stopPropagation()
                                if (e.key === 'Enter') commitRename(s)
                                if (e.key === 'Escape') setEditingSessionId(null)
                              }}
                              onClick={(e) => e.stopPropagation()}
                              aria-label="会话名称"
                              className="min-w-0 flex-1 rounded-md bg-claude-bg px-1.5 py-0.5 text-[13px] text-claude-text outline-none ring-1 ring-claude-accent"
                            />
                          ) : (
                            <span className="fade-truncate min-w-0 flex-1 text-[13px] leading-5">
                              {s.title}
                            </span>
                          )}

                          {s.vendor && s.vendor !== 'claude' && editingSessionId !== s.sessionId && (
                            <span
                              title={`${VENDOR_LABEL[s.vendor]} 对话`}
                              className="shrink-0 rounded px-1 text-2xs font-medium leading-4 text-claude-muted ring-1 ring-inset ring-claude-border"
                            >
                              {VENDOR_LABEL[s.vendor]}
                            </span>
                          )}

                          {dupLabel && editingSessionId !== s.sessionId && (
                            <span
                              title="同名会话的创建时间"
                              className="shrink-0 text-2xs tabular-nums text-claude-muted"
                            >
                              {dupLabel}
                            </span>
                          )}

                          {s.isWorktree && (
                            <GitBranch
                              aria-label="Worktree"
                              className="h-3.5 w-3.5 shrink-0 text-claude-muted"
                            />
                          )}

                          {row.childCount > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                toggleSession(s.sessionId)
                              }}
                              aria-label={
                                row.collapsed
                                  ? `展开 ${row.hiddenCount} 个子会话`
                                  : '收起子会话'
                              }
                              title={
                                row.collapsed
                                  ? `展开 ${row.hiddenCount} 个子会话`
                                  : '收起子会话'
                              }
                              className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md px-0.5 text-claude-muted transition hover:bg-claude-text/[0.08] hover:text-claude-text"
                            >
                              {row.collapsed ? (
                                <>
                                  <ChevronRight className="h-3.5 w-3.5" />
                                  <span className="pr-0.5 text-2xs tabular-nums">
                                    {row.hiddenCount}
                                  </span>
                                </>
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}

                          <StatusDot
                            status={effectiveStatus}
                            unread={unread.has(s.sessionId)}
                          />

                          <span className="shrink-0 text-2xs tabular-nums text-claude-muted group-hover:hidden">
                            {formatRelativeTime(s.updatedAt)}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setEditingSessionId(s.sessionId)
                              setEditingTitle(s.title)
                            }}
                            title="重命名"
                            aria-label="重命名会话"
                            className="hidden shrink-0 rounded-md p-0.5 text-claude-muted hover:text-claude-text group-hover:inline-flex"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                        </div>
                      )
                    })}

                  {/* Where the dragged project would go: the middle of the gap above or below */}
                  {dropLine && (
                    <div
                      aria-hidden
                      className={`pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-claude-accent ${
                        dropLine === 'after'
                          ? '-bottom-[7px]'
                          : groupIndex === 0
                            ? '-top-[3px]'
                            : '-top-[7px]'
                      }`}
                    />
                  )}
                </div>
              </React.Fragment>
            )
          })
        )}
      </div>

      {archivedCount > 0 && !query && (
        <button
          type="button"
          onClick={toggleShowArchived}
          aria-pressed={showArchived}
          className="mx-2 mb-1 rounded-lg px-2 py-1 text-left text-2xs text-claude-muted transition hover:bg-claude-text/[0.05] hover:text-claude-text"
        >
          {showArchived
            ? '隐藏已归档的会话'
            : `显示 ${archivedCount} 个已归档的会话`}
        </button>
      )}

      {syncToast && (
        <div
          role="status"
          className={`mx-3 mb-2 rounded-lg px-2.5 py-1.5 text-2xs font-medium ${
            syncToast.ok
              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-500/10 text-rose-600 dark:text-rose-300'
          }`}
        >
          {syncToast.text}
        </div>
      )}

      {/* Footer: accounts, Claude.app sync, theme */}
      <div className="flex items-center gap-1 border-t border-claude-border px-2 py-2">
        <button
          type="button"
          onClick={() => setAccountModalOpen(true)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-claude-text/[0.05]"
        >
          <div className="flex -space-x-1">
            {accounts.slice(0, 3).map((a) => (
              <span
                key={a.id}
                className="h-3 w-3 rounded-full ring-2 ring-claude-sidebar"
                style={{ backgroundColor: a.color }}
              />
            ))}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-claude-text">
              账号管理
            </div>
            <div className="truncate text-2xs text-claude-muted">
              {accounts.length} 个账号
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={handleSyncOfficialApp}
          disabled={syncingBridge}
          title="同步会话到 Claude.app 侧边栏"
          aria-label="同步会话到 Claude.app 侧边栏"
          className="rounded-lg p-2 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text disabled:opacity-60"
        >
          <Layers
            className={`h-4 w-4 ${syncingBridge ? 'animate-pulse' : ''}`}
          />
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          title={theme === 'light' ? '切换到深色' : '切换到浅色'}
          aria-label={theme === 'light' ? '切换到深色' : '切换到浅色'}
          className="rounded-lg p-2 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text"
        >
          {theme === 'light' ? (
            <Moon className="h-4 w-4" />
          ) : (
            <Sun className="h-4 w-4" />
          )}
        </button>
      </div>
    </aside>
  )
}
