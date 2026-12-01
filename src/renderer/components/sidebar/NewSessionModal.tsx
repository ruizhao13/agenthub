import React, { useEffect, useState } from 'react'
import { FolderOpen, GitBranch, Plus, X } from 'lucide-react'
import type { AgentVendor } from '@shared/types'
import { labelWithinVendor, VENDOR_LABEL, vendorOf } from '@shared/vendors'
import { accountForVendor, useWorkbenchStore } from '@renderer/store/useWorkbenchStore'

const INPUT =
  'w-full rounded-lg border border-claude-border bg-claude-bg px-3 py-2 text-xs text-claude-text outline-none transition focus:border-claude-accent'

const VENDORS: AgentVendor[] = ['claude', 'gemini', 'codex']

export const NewSessionModal: React.FC = () => {
  const open = useWorkbenchStore((s) => s.newSessionModalOpen)
  const presetCwd = useWorkbenchStore((s) => s.newSessionPresetCwd)
  const close = useWorkbenchStore((s) => s.closeNewSessionModal)
  const projectGroups = useWorkbenchStore((s) => s.projectGroups)
  const accounts = useWorkbenchStore((s) => s.accounts)
  const createDraftTab = useWorkbenchStore((s) => s.createDraftTab)
  const setAccountModalOpen = useWorkbenchStore((s) => s.setAccountModalOpen)

  const defaultCwd = presetCwd || projectGroups[0]?.cwd || ''
  const [cwd, setCwd] = useState(defaultCwd)
  const [vendor, setVendor] = useState<AgentVendor>('claude')
  const [accountId, setAccountId] = useState(
    accountForVendor('claude', accounts)?.id || accounts[0]?.id || ''
  )
  const [useWorktree, setUseWorktree] = useState(false)
  const [worktreeName, setWorktreeName] = useState('')
  const [inSplitPane, setInSplitPane] = useState(false)

  useEffect(() => {
    if (open) {
      setCwd(presetCwd || projectGroups[0]?.cwd || '')
      setVendor('claude')
      setAccountId(accountForVendor('claude', accounts)?.id || accounts[0]?.id || '')
      setUseWorktree(false)
      setWorktreeName('')
      setInSplitPane(false)
    }
    // Only when the dialog opens: account list updates must not undo the user's choices
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, presetCwd])

  const vendorAccounts = accounts.filter((a) => vendorOf(a) === vendor)
  const pickVendor = (v: AgentVendor): void => {
    setVendor(v)
    setAccountId(accountForVendor(v, accounts)?.id || '')
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, close])

  if (!open) return null

  const handlePickFolder = async (): Promise<void> => {
    const picked = await window.agentHub.pickDirectory()
    if (picked) setCwd(picked)
  }

  const handleCreate = (e: React.FormEvent): void => {
    e.preventDefault()
    if (!cwd.trim() || !accountId) return
    createDraftTab({
      cwd: cwd.trim(),
      accountId,
      vendor,
      useWorktree,
      worktreeName: useWorktree ? worktreeName.trim() : '',
      inSplitPane
    })
    close()
  }

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]"
    >
      <form
        onSubmit={handleCreate}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-claude-border bg-claude-surface shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-claude-border px-5 py-4">
          <h3
            id="new-session-title"
            className="text-sm font-semibold text-claude-text"
          >
            新建对话
          </h3>
          <button
            type="button"
            onClick={close}
            aria-label="关闭"
            className="rounded-lg p-1 text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div>
            <label
              htmlFor="new-session-cwd"
              className="block text-xs font-medium text-claude-text"
            >
              项目目录
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id="new-session-cwd"
                type="text"
                required
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="选择或输入项目文件夹的路径"
                className={`${INPUT} flex-1 font-mono`}
              />
              <button
                type="button"
                onClick={handlePickFolder}
                className="inline-flex items-center gap-1.5 rounded-lg border border-claude-border bg-claude-bg px-3 py-2 text-xs font-medium text-claude-text hover:bg-claude-elevated"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择…
              </button>
            </div>
            {projectGroups.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {projectGroups.slice(0, 5).map((g) => (
                  <button
                    key={g.cwd}
                    type="button"
                    onClick={() => setCwd(g.cwd)}
                    aria-pressed={cwd === g.cwd}
                    className={`rounded-md px-2 py-0.5 text-2xs transition ${
                      cwd === g.cwd
                        ? 'bg-claude-accent/15 font-medium text-claude-accent'
                        : 'bg-claude-elevated text-claude-text/75 hover:text-claude-text'
                    }`}
                  >
                    {g.projectName}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="block text-xs font-medium text-claude-text">
              用哪个 AI
              <span className="font-normal text-claude-muted">（发出第一条消息后就固定了）</span>
            </div>
            <div role="radiogroup" aria-label="用哪个 AI" className="mt-1.5 flex gap-1.5">
              {VENDORS.map((v) => {
                const count = accounts.filter((a) => vendorOf(a) === v).length
                return (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={vendor === v}
                    onClick={() => pickVendor(v)}
                    className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                      vendor === v
                        ? 'border-claude-accent bg-claude-accent/10 text-claude-accent'
                        : 'border-claude-border bg-claude-bg text-claude-text/80 hover:text-claude-text'
                    }`}
                  >
                    {VENDOR_LABEL[v]}
                    <span className="ml-1 text-2xs font-normal text-claude-muted">{count}</span>
                  </button>
                )
              })}
            </div>
            {vendor === 'gemini' && (
              <p className="mt-1.5 text-2xs leading-relaxed text-amber-700 dark:text-amber-400">
                Gemini 目前会直接改文件、跑命令，不会先问你，也没有沙箱。只在你信任的项目里用。
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="new-session-account"
              className="block text-xs font-medium text-claude-text"
            >
              账号<span className="font-normal text-claude-muted">（之后可以换同一家的其他账号）</span>
            </label>
            {vendorAccounts.length > 0 ? (
              <select
                id="new-session-account"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                className={`${INPUT} mt-1.5`}
              >
                {vendorAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {/* The AI is picked just above, so the name goes without it */}
                    {labelWithinVendor(a)}
                    {a.email
                      ? `（${a.email}）`
                      : a.kind === 'api_endpoint'
                        ? '（API）'
                        : ''}
                    {!a.loggedIn ? ' · 未登录' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <div className="mt-1.5 flex items-center justify-between gap-3 rounded-lg border border-dashed border-claude-border px-3 py-2 text-xs text-claude-muted">
                <span>还没有 {VENDOR_LABEL[vendor]} 账号</span>
                <button
                  type="button"
                  onClick={() => {
                    close()
                    setAccountModalOpen(true)
                  }}
                  className="inline-flex items-center gap-1 font-medium text-claude-text hover:underline"
                >
                  <Plus className="h-3 w-3" />
                  去添加
                </button>
              </div>
            )}
          </div>

          <div className="rounded-lg border border-claude-border bg-claude-bg/50 p-3">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span className="flex items-center gap-2 text-xs font-medium text-claude-text">
                <GitBranch className="h-3.5 w-3.5 text-claude-muted" />
                在新的 Git worktree 里工作
              </span>
              <input
                type="checkbox"
                checked={useWorktree}
                onChange={(e) => setUseWorktree(e.target.checked)}
                className="accent-claude-accent"
              />
            </label>
            {useWorktree && (
              <input
                type="text"
                required
                autoFocus
                value={worktreeName}
                onChange={(e) => setWorktreeName(e.target.value)}
                placeholder="新分支名，例如 feat/sidebar-tree"
                aria-label="新分支名"
                className={`${INPUT} mt-2.5 bg-claude-surface font-mono`}
              />
            )}
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-claude-text/80">
            <input
              type="checkbox"
              checked={inSplitPane}
              onChange={(e) => setInSplitPane(e.target.checked)}
              className="accent-claude-accent"
            />
            在右侧分屏打开（可以和当前会话用不同账号同时运行）
          </label>
        </div>

        <div className="flex justify-end gap-2 border-t border-claude-border bg-claude-bg/60 px-5 py-3">
          <button
            type="button"
            onClick={close}
            className="rounded-lg border border-claude-border px-4 py-1.5 text-xs font-medium text-claude-text hover:bg-claude-elevated"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!accountId}
            className="rounded-lg bg-claude-accent px-4 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-claude-accentHover disabled:cursor-not-allowed disabled:opacity-40"
          >
            创建
          </button>
        </div>
      </form>
    </div>
  )
}
