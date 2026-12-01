import React, { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'

export const TerminalDrawer: React.FC<{
  ptyId: string
  cwd: string
  accountId: string
}> = ({ ptyId, cwd, accountId }) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const theme = useWorkbenchStore((s) => s.theme)
  const accounts = useWorkbenchStore((s) => s.accounts)
  const acct = accounts.find((a) => a.id === accountId)

  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.35,
      fontFamily: '"SF Mono", "JetBrains Mono", Menlo, Monaco, monospace',
      theme:
        theme === 'dark'
          ? {
              background: '#191918',
              foreground: '#ECE9E1',
              cursor: '#D97757'
            }
          : {
              background: '#FAF9F5',
              foreground: '#1F1E1C',
              cursor: '#D97757'
            }
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(container)

    requestAnimationFrame(() => {
      try {
        fitAddon.fit()
      } catch {
        // Ignore initial layout race
      }
    })

    let disposed = false

    window.agentHub.openPty(ptyId, cwd, accountId).then(({ backlog }) => {
      if (disposed) return
      if (backlog) term.write(backlog)
      if (term.cols && term.rows) {
        window.agentHub.resizePty(ptyId, term.cols, term.rows)
      }
    })

    const inputDispose = term.onData((data) => {
      window.agentHub.writePty(ptyId, data)
    })

    const unsubData = window.agentHub.onPtyData((payload) => {
      if (payload.ptyId === ptyId) {
        term.write(payload.chunk)
      }
    })

    const ro = new ResizeObserver(() => {
      try {
        fitAddon.fit()
        if (term.cols && term.rows) {
          window.agentHub.resizePty(ptyId, term.cols, term.rows)
        }
      } catch {
        // Ignore
      }
    })
    ro.observe(container)

    return () => {
      disposed = true
      ro.disconnect()
      inputDispose.dispose()
      unsubData()
      term.dispose()
    }
  }, [ptyId, cwd, accountId, theme])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-claude-border px-3.5 py-2 text-2xs text-claude-muted">
        <span className="truncate">
          账号环境：
          <strong className="text-claude-text">{acct?.label || '默认'}</strong>
        </span>
        <span className="font-mono text-2xs text-claude-faint">zsh</span>
      </div>
      <div ref={hostRef} className="flex-1 overflow-hidden p-2" />
    </div>
  )
}
