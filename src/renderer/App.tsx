import React, { useEffect, useLayoutEffect, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Columns2,
  FileDiff,
  Loader2,
  PanelLeft,
  Plus,
  TerminalSquare,
  Users,
  X
} from 'lucide-react'
import { LeftSidebar } from './components/sidebar/LeftSidebar'
import { NewSessionModal } from './components/sidebar/NewSessionModal'
import { StatusDot } from './components/sidebar/StatusDot'
import { AccountManagerModal } from './components/accounts/AccountManagerModal'
import { SessionPane } from './components/chat/SessionPane'
import { RightDrawer, drawerWidthFor } from './components/drawer/RightDrawer'
import { SelectionQuotePopover } from './components/quote/SelectionQuotePopover'
import { readSavedTheme, useWorkbenchStore, type WorkbenchTab } from './store/useWorkbenchStore'

const SIDEBAR_WIDTH = 276
/** Below this, the conversation column gets too cramped, so the sidebar steps aside. */
const MIN_CENTER_WIDTH = 560

const HEADER_PILL =
  'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition'
const HEADER_PILL_IDLE =
  'border-claude-border bg-claude-surface/70 text-claude-text/75 hover:text-claude-text'

const TabButton = React.memo(function TabButton({ tabId, shown }: {
  tabId: string
  shown: boolean
}) {
  const { title, accountLabel, status, unread } = useWorkbenchStore(
    useShallow((s) => {
      const tab = s.tabs.find((t) => t.id === tabId)
      return {
        title: tab?.title || '',
        accountLabel: s.accounts.find((a) => a.id === tab?.accountId)?.label,
        status: tab?.status || 'idle',
        unread: Boolean(tab?.sessionId && s.unreadSessionIds.includes(tab.sessionId))
      }
    })
  )
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab)
  const closeTab = useWorkbenchStore((s) => s.closeTab)
  return (
    <div
      role="tab"
      aria-selected={shown}
      tabIndex={0}
      title={accountLabel ? `${title}\n账号：${accountLabel}` : title}
      onClick={() => setActiveTab(tabId)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          setActiveTab(tabId)
        }
      }}
      className={`group flex min-w-[96px] max-w-[210px] shrink cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition ${
        shown
          ? 'bg-claude-surface font-medium text-claude-text shadow-sm ring-1 ring-claude-border'
          : 'text-claude-text/70 hover:bg-claude-text/[0.05] hover:text-claude-text'
      }`}
    >
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {/* The chat's status dot sits where the close button appears on hover */}
      <span className="relative ml-0.5 flex shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            closeTab(tabId)
          }}
          aria-label={`关闭「${title}」`}
          className="peer rounded p-0.5 text-claude-muted opacity-0 transition hover:bg-claude-text/10 hover:text-claude-text focus-visible:opacity-100 group-hover:opacity-100"
        >
          <X className="h-3 w-3" />
        </button>
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center transition group-hover:opacity-0 peer-focus-visible:opacity-0">
          <StatusDot status={status} unread={unread} />
        </span>
      </span>
    </div>
  )
})

const MemoSessionPane = React.memo(SessionPane)

const TabPane = React.memo(function TabPane({ tabId, visible, focused, split }: {
  tabId: string
  visible: boolean
  focused: boolean
  split: boolean
}) {
  const visibleTab = useWorkbenchStore((s) =>
    visible ? s.tabs.find((t) => t.id === tabId) : undefined
  )
  // Keep local UI state (editors, expanded cards, selections) while hidden. The store
  // continues receiving the run's events. Pick up its latest snapshot when shown again.
  const lastVisibleTab = useRef<WorkbenchTab>()
  useLayoutEffect(() => {
    if (visibleTab) lastVisibleTab.current = visibleTab
  }, [visibleTab])
  const tab = visibleTab ?? lastVisibleTab.current
  return (
    <div className={visible ? 'flex min-w-0 flex-1' : 'hidden'}>
      {tab && <MemoSessionPane tab={tab} isFocusedPane={focused} showPaneHeader={split} />}
    </div>
  )
})

export const App: React.FC = () => {
  const initialized = useWorkbenchStore((s) => s.initialized)
  const hydrate = useWorkbenchStore((s) => s.hydrate)
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed)
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed)
  const setTheme = useWorkbenchStore((s) => s.setTheme)
  const tabIds = useWorkbenchStore(useShallow((s) => s.tabs.map((t) => t.id)))
  const activeTabId = useWorkbenchStore((s) => s.activeTabId)
  const splitTabId = useWorkbenchStore((s) => s.splitTabId)
  const focusedPaneTabId = useWorkbenchStore((s) => s.focusedPaneTabId)
  const primaryCwd = useWorkbenchStore((s) =>
    (s.tabs.find((t) => t.id === s.activeTabId) || s.tabs[0])?.cwd
  )
  const changedFiles = useWorkbenchStore((s) => {
    const cwd = s.tabs.find((t) => t.id === s.focusedPaneTabId)?.cwd || primaryCwd
    return cwd ? s.gitByCwd[cwd]?.files.length || 0 : 0
  })
  const teamCount = useWorkbenchStore((s) => s.agentTeams.length)
  const rightDrawerOpen = useWorkbenchStore((s) => s.rightDrawerOpen)

  const toggleSplitView = useWorkbenchStore((s) => s.toggleSplitView)
  const openNewSessionModal = useWorkbenchStore((s) => s.openNewSessionModal)
  const setRightDrawer = useWorkbenchStore((s) => s.setRightDrawer)

  const autoCollapsedRef = useRef(false)
  const manualSidebarRef = useRef(false)

  useEffect(() => {
    hydrate()

    const unsubStream = window.agentHub.onStreamEvent((evt) => {
      useWorkbenchStore.getState().handleStreamEvent(evt)
    })
    // Another chat asked for a turn here, a new chat, or a mode change (AgentHub's chat tools)
    const unsubAgent = window.agentHub.onAgentRequest((req) => {
      void useWorkbenchStore.getState().handleAgentRequest(req)
    })
    const unsubAccounts = window.agentHub.onAccountsUpdated((list) => {
      useWorkbenchStore.getState().setAccounts(list)
    })
    const unsubSessions = window.agentHub.onSessionsUpdated((groups) => {
      useWorkbenchStore.getState().setProjectGroups(groups)
    })
    const unsubTeams = window.agentHub.onTeamsUpdated((teams) => {
      useWorkbenchStore.getState().setAgentTeams(teams)
    })
    const unsubVendorModels = window.agentHub.onVendorModelsUpdated((catalog) => {
      useWorkbenchStore.getState().setVendorModels(catalog)
    })

    return () => {
      unsubStream()
      unsubAgent()
      unsubAccounts()
      unsubSessions()
      unsubTeams()
      unsubVendorModels()
    }
  }, [hydrate])

  // Follow the system appearance until the user picks a theme themselves.
  useEffect(() => {
    let mq: MediaQueryList
    try {
      mq = window.matchMedia('(prefers-color-scheme: dark)')
    } catch {
      return
    }
    const onChange = (e: MediaQueryListEvent): void => {
      if (!readSavedTheme()) setTheme(e.matches ? 'dark' : 'light')
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [setTheme])

  // Keep the conversation readable: when the drawer leaves too little room,
  // hide the sidebar, and bring it back once there is space again.
  useEffect(() => {
    manualSidebarRef.current = false
    const check = (): void => {
      if (manualSidebarRef.current) return
      const width = window.innerWidth
      const drawer = rightDrawerOpen ? drawerWidthFor(width) : 0
      const tooNarrow = width - SIDEBAR_WIDTH - drawer < MIN_CENTER_WIDTH
      const collapsedNow = useWorkbenchStore.getState().sidebarCollapsed
      if (tooNarrow && !collapsedNow) {
        autoCollapsedRef.current = true
        setSidebarCollapsed(true)
      } else if (!tooNarrow && collapsedNow && autoCollapsedRef.current) {
        autoCollapsedRef.current = false
        setSidebarCollapsed(false)
      }
    }
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [rightDrawerOpen, setSidebarCollapsed])

  if (!initialized) {
    return (
      <div
        role="status"
        className="flex h-screen w-screen items-center justify-center gap-2 bg-claude-bg text-sm text-claude-muted"
      >
        <Loader2 className="h-4 w-4 animate-spin text-claude-accent" />
        正在加载会话…
      </div>
    )
  }

  const primaryId = tabIds.includes(activeTabId) ? activeTabId : tabIds[0]
  const secondaryId = splitTabId && tabIds.includes(splitTabId) ? splitTabId : null

  const toggleSidebar = (): void => {
    manualSidebarRef.current = true
    autoCollapsedRef.current = false
    setSidebarCollapsed(!sidebarCollapsed)
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-claude-bg text-claude-text">
      <SelectionQuotePopover />

      <AccountManagerModal />
      <NewSessionModal />

      <LeftSidebar />

      <main className="center-column flex min-w-0 flex-1 flex-col">
        {/* Title bar: tabs on the left, panels on the right */}
        <header
          className={`app-drag flex h-12 shrink-0 items-center justify-between gap-2 border-b border-claude-border bg-claude-bg px-3 ${
            sidebarCollapsed ? 'pl-[78px]' : ''
          }`}
        >
          <div className="app-no-drag no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={toggleSidebar}
              title={sidebarCollapsed ? '显示侧边栏' : '隐藏侧边栏'}
              aria-label={sidebarCollapsed ? '显示侧边栏' : '隐藏侧边栏'}
              className="shrink-0 rounded-lg p-1.5 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text"
            >
              <PanelLeft className="h-4 w-4" />
            </button>

            <div role="tablist" aria-label="打开的会话" className="flex min-w-0 items-center gap-1">
              {tabIds.map((id) => (
                <TabButton key={id} tabId={id} shown={id === activeTabId || id === splitTabId} />
              ))}
            </div>

            <button
              type="button"
              onClick={() => openNewSessionModal(primaryCwd || null)}
              title="新建对话"
              aria-label="新建对话"
              className="shrink-0 rounded-lg p-1.5 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="app-no-drag flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => toggleSplitView()}
              title="分屏：左右两个会话同时运行，可以用不同账号"
              aria-pressed={Boolean(splitTabId)}
              className={`${HEADER_PILL} ${
                splitTabId
                  ? 'border-claude-accent/50 bg-claude-accent/10 text-claude-accent'
                  : HEADER_PILL_IDLE
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" />
              <span className="pill-label">分屏</span>
            </button>

            {/* The drawer has its own tabs; only offer these while it is closed. */}
            {!rightDrawerOpen && (
              <>
                <button
                  type="button"
                  onClick={() => setRightDrawer(true, 'diff')}
                  title="查看改动"
                  className={`${HEADER_PILL} ${HEADER_PILL_IDLE}`}
                >
                  <FileDiff className="h-3.5 w-3.5" />
                  <span className="pill-label">Diff</span>
                  {changedFiles > 0 && (
                    <span className="rounded-full bg-emerald-500/15 px-1.5 font-mono text-2xs text-emerald-700 dark:text-emerald-400">
                      {changedFiles}
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setRightDrawer(true, 'teams')}
                  title="Agent Teams"
                  className={`${HEADER_PILL} ${HEADER_PILL_IDLE}`}
                >
                  <Users className="h-3.5 w-3.5" />
                  <span className="pill-label">Teams</span>
                  {teamCount > 0 && (
                    <span className="rounded-full bg-claude-accent px-1.5 text-2xs text-white">
                      {teamCount}
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setRightDrawer(true, 'terminal')}
                  title="终端"
                  aria-label="终端"
                  className={`${HEADER_PILL} ${HEADER_PILL_IDLE}`}
                >
                  <TerminalSquare className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
        </header>

        {/* Session panes (kept alive), optionally two side by side */}
        <div className="flex min-h-0 flex-1 divide-x divide-claude-border">
          {tabIds.map((id) => (
            <TabPane
              key={id}
              tabId={id}
              visible={id === primaryId || id === secondaryId}
              focused={id === focusedPaneTabId}
              split={Boolean(secondaryId)}
            />
          ))}
        </div>
      </main>

      <RightDrawer />
    </div>
  )
}
