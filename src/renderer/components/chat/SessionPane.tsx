import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, GitBranch, Loader2, X } from 'lucide-react'
import {
  AskUserQuestionCard,
  ErrorNotice,
  PermissionApprovalCard,
  RateLimitRelayBanner
} from './ChatWidgets'
import { JumpToBottomButton, useStickToBottom } from './StickToBottom'
import { BranchNotice, type MessageActionTab } from './MessageActions'
import { ConversationHistory } from './ConversationHistory'
import { ComposerBox } from '@renderer/components/composer/ComposerBox'
import {
  useWorkbenchStore,
  type WorkbenchTab
} from '@renderer/store/useWorkbenchStore'

const STARTER_PROMPTS = [
  '梳理这个项目的整体架构和各模块职责',
  '检查最近的 Git 改动，做一轮代码审查',
  '组建一个 Agent Team，分工拆解当前任务'
]

export const SessionPane: React.FC<{
  tab: WorkbenchTab
  isFocusedPane: boolean
  showPaneHeader?: boolean
}> = ({ tab, isFocusedPane, showPaneHeader }) => {
  const accounts = useWorkbenchStore((s) => s.accounts)
  const vendorModels = useWorkbenchStore((s) => s.vendorModels)
  const setFocusedPaneTab = useWorkbenchStore((s) => s.setFocusedPaneTab)
  const updateTabDraft = useWorkbenchStore((s) => s.updateTabDraft)
  const dismissErrorBanner = useWorkbenchStore((s) => s.dismissErrorBanner)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const imagePreviewRef = useRef<HTMLDialogElement>(null)
  const [imagePreviewSrc, setImagePreviewSrc] = useState<string | null>(null)
  /** The user message being edited in place, if any. */
  const [editingId, setEditingId] = useState<string | null>(null)

  useLayoutEffect(() => {
    if (imagePreviewSrc) imagePreviewRef.current?.showModal()
  }, [imagePreviewSrc])

  const boundAccount = accounts.find((a) => a.id === tab.accountId)

  // Follow the reply only while the reader is at the bottom. A user message appended at the
  // end means it was just sent, so jump down to it (transcript reloads at the end of a turn
  // change message ids, so the id alone is not a signal).
  const lastMsg = tab.messages[tab.messages.length - 1]
  const stick = useStickToBottom(scrollRef, contentRef, {
    sentKey: lastMsg?.role === 'user' ? lastMsg.id : null,
    contentDeps: [tab.messages, tab.pendingPermissions, tab.pendingQuestions, tab.errorBanner]
  })

  const removeResolvedPermission = (requestId: string): void => {
    useWorkbenchStore.setState((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tab.id
          ? {
              ...t,
              status: 'running',
              pendingPermissions: t.pendingPermissions.filter(
                (p) => p.requestId !== requestId
              )
            }
          : t
      )
    }))
  }

  const removeResolvedQuestion = (requestId: string): void => {
    useWorkbenchStore.setState((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tab.id
          ? {
              ...t,
              status: 'running',
              pendingQuestions: t.pendingQuestions.filter(
                (q) => q.requestId !== requestId
              )
            }
          : t
      )
    }))
  }

  const { id, cwd, sessionId, snapshots, status, vendor } = tab
  // History and its action menus only depend on these tab fields. Draft edits and streaming
  // message updates must preserve this object's identity for unchanged history rows.
  const actionTab = useMemo<MessageActionTab>(
    () => ({ id, cwd, sessionId, snapshots, status, vendor }),
    [id, cwd, sessionId, snapshots, status, vendor]
  )

  const folderName = tab.cwd.split('/').filter(Boolean).pop() || tab.cwd

  return (
    <div
      onMouseDown={() => setFocusedPaneTab(tab.id)}
      className={`flex h-full min-w-0 flex-1 flex-col bg-claude-bg ${
        showPaneHeader && isFocusedPane ? 'ring-1 ring-inset ring-claude-accent/30' : ''
      }`}
    >
      {/* Working directory + account for this pane */}
      <div className="flex items-center justify-between gap-3 border-b border-claude-border/60 px-5 py-1.5 text-2xs text-claude-muted">
        <button
          type="button"
          onClick={() => window.agentHub.openPathInFinder(tab.cwd)}
          title="在 Finder 中打开"
          className="inline-flex min-w-0 items-center gap-1.5 rounded-md hover:text-claude-text"
        >
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span className="truncate font-mono">{tab.cwd}</span>
          {tab.useWorktree && tab.worktreeName && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-claude-elevated px-1.5 py-0.5 text-2xs font-medium text-claude-text">
              <GitBranch className="h-2.5 w-2.5" />
              {tab.worktreeName}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {boundAccount && (
            <span className="inline-flex items-center gap-1 rounded-full bg-claude-elevated px-2 py-0.5 text-2xs text-claude-text/80">
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: boundAccount.color }}
              />
              <span>{boundAccount.label}</span>
            </span>
          )}
          {tab.sessionId && (
            <span title="会话 ID" className="font-mono text-2xs text-claude-faint">
              #{tab.sessionId.slice(0, 8)}
            </span>
          )}
        </div>
      </div>

      {/* Conversation */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 py-6">
        <div ref={contentRef} className="mx-auto max-w-3xl space-y-6">
          {tab.isLoadingHistory ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-24 text-xs text-claude-muted"
            >
              <Loader2 className="h-4 w-4 animate-spin text-claude-accent" />
              <span>正在加载会话…</span>
            </div>
          ) : tab.messages.length === 0 ? (
            <div className="py-20 text-center">
              <h2 className="text-xl font-semibold text-claude-text">
                在 {folderName} 里做点什么？
              </h2>
              <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-claude-muted">
                使用账号「{boundAccount?.label || '默认账号'}」，可以随时在输入框下方切换。
              </p>

              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => updateTabDraft(tab.id, prompt)}
                    className="rounded-full border border-claude-border bg-claude-surface px-3.5 py-1.5 text-xs text-claude-text/80 transition hover:border-claude-borderStrong hover:text-claude-text"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ConversationHistory
              tab={actionTab}
              messages={tab.messages}
              accountId={tab.accountId}
              vendorModels={vendorModels}
              canActOnLastError={!tab.errorBanner && !tab.rateLimitAlert && status !== 'running'}
              editingId={editingId}
              setEditingId={setEditingId}
              onPreviewImage={setImagePreviewSrc}
            />
          )}

          {/* Inline approvals */}
          {tab.pendingPermissions.map((perm) => (
            <PermissionApprovalCard
              key={perm.requestId}
              req={perm}
              tabId={tab.id}
              permissionMode={tab.permissionMode}
              onResolved={removeResolvedPermission}
            />
          ))}

          {/* Inline AskUserQuestion cards */}
          {tab.pendingQuestions.map((q) => (
            <AskUserQuestionCard
              key={q.requestId}
              req={q}
              onResolved={removeResolvedQuestion}
            />
          ))}

          {/* Failure of the latest turn, with a next step */}
          {tab.errorBanner && (
            <ErrorNotice
              key={tab.errorBanner}
              tabId={tab.id}
              text={tab.errorBanner}
              withActions={tab.status !== 'running'}
              onDismiss={() => dismissErrorBanner(tab.id)}
            />
          )}
        </div>
      </div>

      <JumpToBottomButton
        visible={stick.isAway}
        hasNewContent={stick.hasNewContent}
        onClick={stick.scrollToBottom}
      />

      <BranchNotice tab={tab} />

      {/* Rate limit: switch account and continue */}
      {tab.rateLimitAlert && (
        <RateLimitRelayBanner tabId={tab.id} alert={tab.rateLimitAlert} />
      )}

      <ComposerBox tab={tab} />

      <dialog
        ref={imagePreviewRef}
        aria-label="图片预览"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close()
        }}
        onClose={() => setImagePreviewSrc(null)}
        className="app-no-drag fixed inset-0 m-0 h-full max-h-none w-full max-w-none items-center justify-center overflow-hidden bg-transparent p-6 pt-14 open:flex backdrop:bg-black/80"
      >
        <button
          type="button"
          onClick={() => imagePreviewRef.current?.close()}
          aria-label="关闭图片预览"
          className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white transition hover:bg-white/20"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
        {imagePreviewSrc && (
          <img
            src={imagePreviewSrc}
            alt="附带的图片"
            draggable={false}
            className="max-h-full max-w-full rounded-md object-contain"
          />
        )}
      </dialog>
    </div>
  )
}
