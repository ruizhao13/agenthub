import React, { useMemo, useRef, useState } from 'react'
import { Clock, FileText, Folder, FolderOpen, GitBranch, Loader2, Quote } from 'lucide-react'
import {
  AskUserQuestionCard,
  ErrorNotice,
  MarkdownBlock,
  PermissionApprovalCard,
  RateLimitRelayBanner,
  SnapshotRollbackBadge,
  ThinkingCard,
  ToolCallCapsule,
  ToolStepsGroup,
  looksLikeErrorReply,
  type StepItem
} from './ChatWidgets'
import { JumpToBottomButton, useStickToBottom } from './StickToBottom'
import {
  AssistantMessageActions,
  BranchNotice,
  UserMessageActions,
  UserMessageEditor
} from './MessageActions'
import { ComposerBox } from '@renderer/components/composer/ComposerBox'
import {
  useWorkbenchStore,
  type WorkbenchTab
} from '@renderer/store/useWorkbenchStore'
import { fileKindLabel, modelDisplayName } from '@renderer/lib/format'
import { VENDOR_LABEL, vendorModelLabel } from '@shared/vendors'

type Msg = WorkbenchTab['messages'][number]
type RenderItem =
  | { kind: 'user'; msg: Msg }
  | { kind: 'assistant'; key: string; msgs: Msg[] }
  | { kind: 'note'; msg: Msg }

/** A quiet one-line marker, e.g. "switched account" or "context compacted". */
const ConversationNote: React.FC<{ text: string }> = ({ text }) => (
  <div
    role="note"
    className="flex items-center gap-3 py-0.5 text-2xs text-claude-muted"
  >
    <span className="h-px flex-1 bg-claude-border" />
    <span className="max-w-[80%] text-center">{text}</span>
    <span className="h-px flex-1 bg-claude-border" />
  </div>
)

/** One message of a branch that is not shown: its words only, tool calls summed up. */
const HiddenBranchMessage: React.FC<{ msg: Msg }> = ({ msg }) => {
  const text = msg.blocks
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n\n')
  const tools = msg.blocks.filter((b) => b.type === 'tool_use').length
  const quotes = msg.quotes?.length || 0
  if (!text && tools === 0 && quotes === 0) return null
  return (
    <div className="space-y-1">
      <div className="text-2xs font-medium text-claude-muted">
        {msg.role === 'user' ? '你' : 'Claude'}
        {tools > 0 && <span className="font-normal">{` · 用了 ${tools} 个工具`}</span>}
        {quotes > 0 && <span className="font-normal">{` · 引用了 ${quotes} 段`}</span>}
      </div>
      {text && <MarkdownBlock text={text} className="text-[13px]" />}
    </div>
  )
}

/**
 * Where Claude.app and AgentHub each continued the chat from the same point: says so, shows the
 * branch that is not shown, and lets the next message continue that branch instead.
 */
const ForkNote: React.FC<{ tab: WorkbenchTab; msg: Msg; text: string }> = ({ tab, msg, text }) => {
  const continueFromForkBranch = useWorkbenchStore((s) => s.continueFromForkBranch)
  const [open, setOpen] = useState(false)
  const fork = msg.fork
  if (!fork) return null
  const busy =
    tab.status === 'running' ||
    tab.status === 'waiting_permission' ||
    tab.status === 'waiting_question'
  return (
    <div
      role="note"
      className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-claude-text"
    >
      <div className="flex items-start gap-2">
        <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="min-w-0 flex-1 leading-relaxed">{text}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1 pl-5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="rounded-md px-1.5 py-0.5 text-claude-text/80 transition hover:bg-claude-text/[0.06] hover:text-claude-text"
        >
          {open ? '收起' : `看看 ${fork.hiddenBy} 那一支`}
        </button>
        <button
          type="button"
          disabled={busy}
          title={busy ? 'Claude 回复完之后才能用' : `下一条消息接着 ${fork.hiddenBy} 那一支聊`}
          onClick={() => continueFromForkBranch(tab.id, msg.id)}
          className="rounded-md px-1.5 py-0.5 text-claude-text/80 transition hover:bg-claude-text/[0.06] hover:text-claude-text disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
        >
          改从那一支接着聊
        </button>
      </div>
      {open && (
        <div className="mt-2 space-y-3 border-l-2 border-claude-border pl-3">
          {fork.hiddenMessages.map((m) => (
            <HiddenBranchMessage key={m.id} msg={m} />
          ))}
        </div>
      )}
    </div>
  )
}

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
  /** The user message being edited in place, if any. */
  const [editingId, setEditingId] = useState<string | null>(null)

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

  // The SDK emits one assistant message per model step (each tool call
  // round-trip). Merge consecutive assistant messages into a single "turn"
  // like Claude.app, so the "Claude" header appears once per reply. A new
  // header is only started if the relay account or model changes mid-turn.
  const renderItems = useMemo(() => {
    const items: RenderItem[] = []
    for (const msg of tab.messages) {
      const last = items[items.length - 1]
      if (msg.role === 'system') {
        items.push({ kind: 'note', msg })
        continue
      }
      if (msg.role === 'assistant' && last?.kind === 'assistant') {
        const prev = last.msgs[last.msgs.length - 1]
        const sameModel = !prev.model || !msg.model || prev.model === msg.model
        if (sameModel && prev.accountLabel === msg.accountLabel) {
          last.msgs.push(msg)
          continue
        }
      }
      items.push(
        msg.role === 'user'
          ? { kind: 'user', msg }
          : { kind: 'assistant', key: msg.id, msgs: [msg] }
      )
    }
    return items
  }, [tab.messages])

  // The latest reply always shows its copy row; earlier ones show it on hover
  const latestReplyKey = useMemo(() => {
    for (let i = renderItems.length - 1; i >= 0; i--) {
      const item = renderItems[i]
      if (item.kind === 'assistant') return item.key
    }
    return null
  }, [renderItems])

  // Only the most recent failure offers retry buttons; older ones are history.
  const lastMessageId = tab.messages[tab.messages.length - 1]?.id
  const canActOnLastError =
    !tab.errorBanner && !tab.rateLimitAlert && tab.status !== 'running'

  // Flatten all blocks of a turn and collapse runs of consecutive
  // tool calls / thinking steps (2+) into one ToolStepsGroup row.
  const renderTurnBody = (msgs: Msg[]): React.ReactNode[] => {
    const out: React.ReactNode[] = []
    let run: StepItem[] = []
    const flush = (): void => {
      if (run.length === 0) return
      if (run.length === 1) {
        const s = run[0]
        out.push(
          s.block.type === 'thinking' ? (
            <ThinkingCard
              key={s.key}
              thinking={s.block.thinking}
              durationMs={s.block.durationMs}
              isStreaming={s.isStreaming}
            />
          ) : (
            <ToolCallCapsule key={s.key} block={s.block} />
          )
        )
      } else {
        out.push(<ToolStepsGroup key={run[0].key} steps={run} />)
      }
      run = []
    }

    for (const m of msgs) {
      m.blocks.forEach((blk, i) => {
        const key = `${m.id}-${i}`
        if (blk.type === 'tool_use' || blk.type === 'thinking') {
          run.push({ key, block: blk, isStreaming: m.isStreaming })
        } else if (blk.type === 'text') {
          if (!blk.text.trim()) return
          flush()
          const isErrorText =
            m.isError || (m.blocks.length === 1 && looksLikeErrorReply(blk.text))
          out.push(
            isErrorText ? (
              <ErrorNotice
                key={key}
                tabId={tab.id}
                text={blk.text.trim()}
                accountLabel={m.accountLabel}
                withActions={m.id === lastMessageId && canActOnLastError}
              />
            ) : (
              <MarkdownBlock key={key} text={blk.text} />
            )
          )
        }
      })
    }
    flush()
    return out
  }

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
            renderItems.map((item) => {
              if (item.kind === 'note') {
                const text = item.msg.blocks
                  .map((b) => (b.type === 'text' ? b.text : ''))
                  .join(' ')
                if (item.msg.fork) {
                  return <ForkNote key={item.msg.id} tab={tab} msg={item.msg} text={text} />
                }
                return <ConversationNote key={item.msg.id} text={text} />
              }
              if (item.kind === 'user') {
                const msg = item.msg
                return (
                  <div key={msg.id} className="group relative flex flex-col items-end">
                    {editingId === msg.id && (
                      <UserMessageEditor
                        tab={tab}
                        msg={msg}
                        onClose={() => setEditingId(null)}
                      />
                    )}
                    <div
                      data-quotable="true"
                      data-quote-type="user_message"
                      data-quote-source="我的消息"
                      className={`max-w-[86%] select-text rounded-2xl bg-claude-elevated px-4 py-3 text-[15px] text-claude-text shadow-sm ring-1 ring-claude-border/60 ${
                        editingId === msg.id ? 'hidden' : ''
                      } ${msg.queued ? 'opacity-75' : ''}`}
                    >
                      {msg.quotes && msg.quotes.some((q) => q.comment) ? (
                        // Each passage with what was said about it, like Claude.app's replies
                        <div className="mb-2 space-y-2.5">
                          {msg.quotes.map((q) => (
                            <div key={q.id}>
                              <div
                                title={q.text}
                                className="line-clamp-3 border-l-2 border-claude-accent/50 pl-2.5 text-[13px] leading-relaxed text-claude-muted"
                              >
                                {q.text}
                              </div>
                              {q.comment && (
                                <div className="mt-1 whitespace-pre-wrap leading-relaxed">
                                  {q.comment}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : msg.quotes && msg.quotes.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-1.5">
                          {msg.quotes.map((q) => (
                            <div
                              key={q.id}
                              title={q.text}
                              className="inline-flex items-center gap-1 rounded-md bg-claude-surface/90 px-2 py-0.5 text-2xs text-claude-muted ring-1 ring-claude-border"
                            >
                              <Quote className="h-2.5 w-2.5 text-claude-accent" />
                              <span className="max-w-[220px] truncate">
                                {q.sourceLabel}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Files sent by path; a click shows one in Finder */}
                      {msg.files && msg.files.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-1.5">
                          {msg.files.map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() => void window.agentHub.showInFolder(f.path)}
                              title={`${f.path}\n点按在访达中显示`}
                              className="inline-flex max-w-[260px] items-center gap-1.5 rounded-lg bg-claude-surface/90 px-2 py-1 text-xs text-claude-text ring-1 ring-claude-border transition hover:ring-claude-borderStrong"
                            >
                              {f.isDirectory ? (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                              ) : (
                                <FileText className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                              )}
                              <span className="truncate">{f.name}</span>
                              <span className="shrink-0 text-2xs text-claude-muted">
                                {fileKindLabel(f)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}

                      {msg.blocks.map((b, idx) => {
                        if (b.type === 'image') {
                          return (
                            <img
                              key={idx}
                              src={`data:${b.mediaType};base64,${b.data}`}
                              alt="附带的图片"
                              className="mb-2 max-h-60 rounded-xl border border-claude-border object-contain"
                            />
                          )
                        }
                        if (b.type === 'text') {
                          return (
                            <div
                              key={idx}
                              className="whitespace-pre-wrap leading-relaxed"
                            >
                              {b.text}
                            </div>
                          )
                        }
                        return null
                      })}
                    </div>

                    {/* Sent while Claude was working: not part of the transcript yet */}
                    {msg.queued && (
                      <div className="mt-1 flex items-center gap-1 text-2xs text-claude-muted">
                        <Clock className="h-3 w-3" />
                        {msg.queued === 'claude'
                          ? 'Claude 下一步就能看到'
                          : '这一轮结束后发出'}
                      </div>
                    )}

                    {/* Hover row; restoring files lives in its rewind menu */}
                    {editingId !== msg.id && (
                      <UserMessageActions
                        tab={tab}
                        msg={msg}
                        onEdit={() => setEditingId(msg.id)}
                      />
                    )}
                  </div>
                )
              }

              // Assistant turn (one or more merged SDK messages)
              const head = item.msgs[0]
              const model = item.msgs.find((m) => m.model)?.model
              const snapshots = item.msgs.filter((m) => m.snapshot)
              return (
                <div key={item.key} className="group/turn space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2 text-xs text-claude-muted">
                      <span className="h-2 w-2 shrink-0 rounded-full bg-claude-accent" />
                      <span className="font-semibold text-claude-text">
                        {VENDOR_LABEL[tab.vendor || 'claude']}
                      </span>
                      {model && (
                        <span>
                          {tab.vendor && tab.vendor !== 'claude'
                            ? vendorModelLabel(tab.vendor, model, vendorModels, tab.accountId)
                            : modelDisplayName(model)}
                        </span>
                      )}
                      {head.accountLabel && (
                        <span className="truncate">· {head.accountLabel}</span>
                      )}
                    </div>

                    {snapshots.length > 0 && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {snapshots.map((m) => (
                          <SnapshotRollbackBadge
                            key={m.id}
                            snapshot={m.snapshot!}
                            cwd={tab.cwd}
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  <div
                    data-quotable="true"
                    data-quote-type="assistant_message"
                    data-quote-source={`${VENDOR_LABEL[tab.vendor || 'claude']}${model ? ` · ${modelDisplayName(model)}` : ''}`}
                    className="select-text space-y-2 pl-4"
                  >
                    {renderTurnBody(item.msgs)}
                  </div>

                  <AssistantMessageActions
                    tab={tab}
                    msgs={item.msgs}
                    isLatest={item.key === latestReplyKey}
                  />
                </div>
              )
            })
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
    </div>
  )
}
