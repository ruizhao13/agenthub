import React, { useEffect, useState } from 'react'
import { FileDiff, TerminalSquare, Users, X } from 'lucide-react'
import { GitDiffViewer } from './GitDiffViewer'
import { TerminalDrawer } from './TerminalDrawer'
import { AgentTeamsPanel } from '@renderer/components/teams/AgentTeamsPanel'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'

/** Drawer grows with the window (32%) but stays between 320px and 520px. */
export function drawerWidthFor(windowWidth: number): number {
  return Math.round(Math.min(520, Math.max(320, windowWidth * 0.32)))
}

const DRAWER_TABS = [
  { id: 'diff', label: 'Diff', Icon: FileDiff },
  { id: 'teams', label: 'Teams', Icon: Users },
  { id: 'terminal', label: '终端', Icon: TerminalSquare }
] as const

export const RightDrawer: React.FC = () => {
  const open = useWorkbenchStore((s) => s.rightDrawerOpen)
  const activeDrawerTab = useWorkbenchStore((s) => s.rightDrawerTab)
  const setRightDrawer = useWorkbenchStore((s) => s.setRightDrawer)
  const tabs = useWorkbenchStore((s) => s.tabs)
  const focusedPaneTabId = useWorkbenchStore((s) => s.focusedPaneTabId)
  const activeTabId = useWorkbenchStore((s) => s.activeTabId)
  const agentTeams = useWorkbenchStore((s) => s.agentTeams)
  const gitByCwd = useWorkbenchStore((s) => s.gitByCwd)

  const [width, setWidth] = useState(() => drawerWidthFor(window.innerWidth))
  useEffect(() => {
    const onResize = (): void => setWidth(drawerWidthFor(window.innerWidth))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  if (!open) return null

  const currentTab =
    tabs.find((t) => t.id === focusedPaneTabId) ||
    tabs.find((t) => t.id === activeTabId) ||
    tabs[0]

  if (!currentTab) return null

  const changedFiles = gitByCwd[currentTab.cwd]?.files.length || 0

  return (
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col border-l border-claude-border bg-claude-surface"
    >
      <div className="app-drag flex h-12 shrink-0 items-center justify-between border-b border-claude-border px-3">
        <div role="tablist" aria-label="面板" className="app-no-drag flex items-center gap-1">
          {DRAWER_TABS.map(({ id, label, Icon }) => {
            const badge =
              id === 'diff' ? changedFiles : id === 'teams' ? agentTeams.length : 0
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeDrawerTab === id}
                onClick={() => setRightDrawer(true, id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  activeDrawerTab === id
                    ? 'bg-claude-elevated text-claude-text'
                    : 'text-claude-muted hover:text-claude-text'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
                {badge > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-2xs ${
                      id === 'diff'
                        ? 'bg-emerald-500/15 font-mono text-emerald-700 dark:text-emerald-400'
                        : 'bg-claude-accent text-white'
                    }`}
                  >
                    {badge}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <button
          type="button"
          onClick={() => setRightDrawer(false)}
          title="关闭面板"
          aria-label="关闭面板"
          className="app-no-drag rounded-lg p-1.5 text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1">
        {activeDrawerTab === 'diff' && <GitDiffViewer cwd={currentTab.cwd} />}
        {activeDrawerTab === 'teams' && <AgentTeamsPanel />}
        {activeDrawerTab === 'terminal' && (
          <TerminalDrawer
            ptyId={currentTab.id}
            cwd={currentTab.cwd}
            accountId={currentTab.accountId}
          />
        )}
      </div>
    </aside>
  )
}
