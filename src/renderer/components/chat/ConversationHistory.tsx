import React, { memo, useMemo, useState } from 'react'
import { Clock, FileText, Folder, GitBranch, Quote } from 'lucide-react'
import type { VendorModelCatalog } from '@shared/types'
import { VENDOR_LABEL, vendorModelLabel } from '@shared/vendors'
import { useWorkbenchStore, type WorkbenchTab } from '@renderer/store/useWorkbenchStore'
import { fileKindLabel, modelDisplayName } from '@renderer/lib/format'
import {
  ErrorNotice,
  MarkdownBlock,
  SnapshotRollbackBadge,
  ThinkingCard,
  ToolCallCapsule,
  ToolStepsGroup,
  looksLikeErrorReply,
  type StepItem
} from './ChatWidgets'
import {
  AssistantMessageActions,
  UserMessageActions,
  UserMessageEditor,
  type MessageActionTab
} from './MessageActions'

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
const ForkNote: React.FC<{ tab: MessageActionTab; msg: Msg; text: string }> = ({ tab, msg, text }) => {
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

const UserRow = memo(function UserRow({ tab, msg, editing, first, setEditingId, onPreviewImage }: {
  tab: MessageActionTab
  msg: Msg
  editing: boolean
  first: boolean
  setEditingId: (id: string | null) => void
  onPreviewImage: (src: string) => void
}) {
  return (
    <div className="group relative flex flex-col items-end">
      {editing && (
        <UserMessageEditor
          tab={tab}
          msg={msg}
          first={first}
          onClose={() => setEditingId(null)}
        />
      )}
      <div
        data-quotable="true"
        data-quote-type="user_message"
        data-quote-source="我的消息"
        className={`max-w-[86%] select-text rounded-2xl bg-claude-elevated px-4 py-3 text-[15px] text-claude-text shadow-sm ring-1 ring-claude-border/60 ${
          editing ? 'hidden' : ''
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
            const src = `data:${b.mediaType};base64,${b.data}`
            return (
              <button
                key={idx}
                type="button"
                onClick={() => onPreviewImage(src)}
                aria-label="查看大图"
                aria-haspopup="dialog"
                title="查看大图"
                className="mb-2 block max-w-full cursor-zoom-in rounded-xl"
              >
                <img
                  src={src}
                  alt="附带的图片"
                  draggable={false}
                  className="max-h-60 rounded-xl border border-claude-border object-contain hover:border-claude-borderStrong"
                />
              </button>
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
      {!editing && (
        <UserMessageActions
          tab={tab}
          msg={msg}
          onEdit={() => setEditingId(msg.id)}
        />
      )}
    </div>
  )
})

// Flatten all blocks of a turn and collapse runs of consecutive
// tool calls / thinking steps (2+) into one ToolStepsGroup row.
function renderTurnBody(msgs: Msg[], tabId: string, actionableErrorId?: string): React.ReactNode[] {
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
              tabId={tabId}
              text={blk.text.trim()}
              accountLabel={m.accountLabel}
              withActions={m.id === actionableErrorId}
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

interface AssistantTurnProps {
  tab: MessageActionTab
  msgs: Msg[]
  vendorModels: VendorModelCatalog | null
  accountId: string
  actionableErrorId?: string
  isLatest: boolean
}

const AssistantTurn = memo(function AssistantTurn({
  tab, msgs, vendorModels, accountId, actionableErrorId, isLatest
}: AssistantTurnProps) {
  const head = msgs[0]
  const model = msgs.find((m) => m.model)?.model
  const snapshots = msgs.filter((m) => m.snapshot)
  return (
    <div className="group/turn space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs text-claude-muted">
          <span className="h-2 w-2 shrink-0 rounded-full bg-claude-accent" />
          <span className="font-semibold text-claude-text">
            {VENDOR_LABEL[tab.vendor || 'claude']}
          </span>
          {model && (
            <span>
              {tab.vendor && tab.vendor !== 'claude'
                ? vendorModelLabel(tab.vendor, model, vendorModels, accountId)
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
        {renderTurnBody(msgs, tab.id, actionableErrorId)}
      </div>

      <AssistantMessageActions
        tab={tab}
        msgs={msgs}
        isLatest={isLatest}
      />
    </div>
  )
}, (a, b) =>
  a.tab === b.tab && a.vendorModels === b.vendorModels && a.accountId === b.accountId &&
  a.actionableErrorId === b.actionableErrorId && a.isLatest === b.isLatest &&
  a.msgs.length === b.msgs.length && a.msgs.every((msg, i) => msg === b.msgs[i])
)

const NoteRow = memo(function NoteRow({ msg, tab }: { msg: Msg; tab: MessageActionTab }) {
  const text = msg.blocks.map((b) => (b.type === 'text' ? b.text : '')).join(' ')
  return msg.fork
    ? <ForkNote tab={tab} msg={msg} text={text} />
    : <ConversationNote text={text} />
})

interface ConversationHistoryProps {
  messages: Msg[]
  tab: MessageActionTab
  accountId: string
  vendorModels: VendorModelCatalog | null
  canActOnLastError: boolean
  editingId: string | null
  setEditingId: (id: string | null) => void
  onPreviewImage: (src: string) => void
}

export const ConversationHistory = memo(function ConversationHistory({
  messages, tab, accountId, vendorModels, canActOnLastError, editingId, setEditingId, onPreviewImage
}: ConversationHistoryProps) {
  // The SDK emits one assistant message per model step (each tool call
  // round-trip). Merge consecutive assistant messages into a single "turn"
  // like Claude.app, so the "Claude" header appears once per reply. A new
  // header is only started if the relay account or model changes mid-turn.
  const renderItems = useMemo(() => {
    const items: RenderItem[] = []
    for (const msg of messages) {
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
  }, [messages])

  // The latest reply always shows its copy row; earlier ones show it on hover
  const latestReplyKey = useMemo(() => {
    for (let i = renderItems.length - 1; i >= 0; i--) {
      const item = renderItems[i]
      if (item.kind === 'assistant') return item.key
    }
    return null
  }, [renderItems])
  const first = messages.find((m) => m.role === 'user' || m.role === 'assistant')
  const last = messages[messages.length - 1]

  return renderItems.map((item) => {
    if (item.kind === 'note') {
      return <NoteRow key={item.msg.id} tab={tab} msg={item.msg} />
    }
    if (item.kind === 'user') {
      return (
        <UserRow
          key={item.msg.id}
          tab={tab}
          msg={item.msg}
          first={item.msg === first}
          editing={item.msg.id === editingId}
          setEditingId={setEditingId}
          onPreviewImage={onPreviewImage}
        />
      )
    }
    const canRetry = canActOnLastError && item.msgs[item.msgs.length - 1] === last
    return (
      <AssistantTurn
        key={item.key}
        tab={tab}
        msgs={item.msgs}
        accountId={accountId}
        vendorModels={vendorModels}
        isLatest={item.key === latestReplyKey}
        actionableErrorId={canRetry ? last.id : undefined}
      />
    )
  })
})
