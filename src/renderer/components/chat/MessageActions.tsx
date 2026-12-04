import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { Check, Copy, MessageSquare, Pencil, RotateCcw, Split, Undo2 } from 'lucide-react'
import type { ChatTurnMessage, FileSnapshotPoint } from '@shared/types'
import { copyText } from '@renderer/lib/clipboard'
import { formatFullDateTime, formatMessageTime } from '@renderer/lib/format'
import { useWorkbenchStore, type WorkbenchTab } from '@renderer/store/useWorkbenchStore'

export type MessageActionTab = Pick<
  WorkbenchTab, 'id' | 'cwd' | 'sessionId' | 'snapshots' | 'status' | 'vendor'
>

// A shared clock checks mounted labels; React updates only those whose text has changed.
const clockListeners = new Set<() => void>()
let clockTimer: ReturnType<typeof setInterval> | null = null
let clockTime: number | undefined

function subscribeClock(onTick: () => void): () => void {
  clockListeners.add(onTick)
  if (!clockTimer) {
    clockTime = Date.now()
    clockTimer = setInterval(() => {
      clockTime = Date.now()
      clockListeners.forEach((l) => l())
    }, 30_000)
  }
  return () => {
    clockListeners.delete(onTick)
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
      clockTime = undefined
    }
  }
}

const MessageTime: React.FC<{ ts: number }> = ({ ts }) => {
  const label = useSyncExternalStore(subscribeClock, () => formatMessageTime(ts, clockTime))
  return (
    <span title={formatFullDateTime(ts)} className="px-1 text-2xs text-claude-muted">
      {label}
    </span>
  )
}

const ACTION_BTN =
  'inline-flex h-6 w-6 items-center justify-center rounded-md text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent'
const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-claude-text transition hover:bg-claude-elevated disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent'
const BUSY_TIP = 'Claude 回复完之后才能用'

const CopyButton: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])

  const label = copied ? '已复制' : '复制'
  return (
    <button
      type="button"
      onClick={async () => {
        if (!(await copyText(text))) return
        setCopied(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1500)
      }}
      title={label}
      aria-label={label}
      className={ACTION_BTN}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  )
}

/** A message's text as the user would copy it: its text blocks, without images or quote chips. */
function messageText(msg: ChatTurnMessage): string {
  return msg.blocks
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n\n')
    .trim()
}

function isBusy(tab: MessageActionTab): boolean {
  return (
    tab.status === 'running' ||
    tab.status === 'waiting_permission' ||
    tab.status === 'waiting_question'
  )
}

/** Puts the caret in a tab's composer once it is on screen. */
function focusComposer(tabId: string): void {
  requestAnimationFrame(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(
      `textarea[data-composer-tab="${tabId}"]`
    )
    if (!ta) return
    ta.focus()
    ta.setSelectionRange(ta.value.length, ta.value.length)
  })
}

/**
 * Snapshot points to apply, newest first, to put files back as they were before `msg`. Each
 * point restores the files touched up to its turn to their state before that turn, so going
 * from the newest back to this message's own point also covers files first changed later.
 */
function snapshotsSince(tab: MessageActionTab, msg: ChatTurnMessage): FileSnapshotPoint[] {
  const own = tab.snapshots.find((s) => s.messageId === msg.uuid)
  const since = own ? own.timestamp : msg.timestamp
  return tab.snapshots
    .filter((s) => s.timestamp >= since && s.files.length > 0)
    .sort((a, b) => b.timestamp - a.timestamp)
}

type RewindChoice = 'both' | 'code'

/** The rewind button and its menu: restore code, conversation or both to before this message. */
const RewindMenu: React.FC<{
  tab: MessageActionTab
  msg: ChatTurnMessage
  disabled: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}> = ({ tab, msg, disabled, open, onOpenChange }) => {
  const rewindConversation = useWorkbenchStore((s) => s.rewindConversation)
  const refreshGitForCwd = useWorkbenchStore((s) => s.refreshGitForCwd)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [confirm, setConfirm] = useState<RewindChoice | null>(null)
  const [working, setWorking] = useState(false)
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null)
  const [upward, setUpward] = useState(false)

  const points = open ? snapshotsSince(tab, msg) : []
  const files = [...new Set(points.flatMap((p) => p.files.map((f) => f.relPath)))]

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) onOpenChange(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onOpenChange(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onOpenChange])

  const toggle = (): void => {
    if (!open) {
      // Open upward when the chat has more room above the button than below it
      const box = rootRef.current?.getBoundingClientRect()
      const area = rootRef.current?.closest('.overflow-y-auto')?.getBoundingClientRect()
      setUpward(Boolean(box && area && area.bottom - box.bottom < 260 && box.top - area.top > 260))
      setConfirm(null)
      setStatus(null)
    }
    onOpenChange(!open)
  }

  const restoreConversation = (): void => {
    onOpenChange(false)
    rewindConversation(tab.id, msg.id)
    focusComposer(tab.id)
  }

  const restoreCode = async (choice: RewindChoice): Promise<void> => {
    setWorking(true)
    const errors: string[] = []
    let removed = 0
    for (const p of points) {
      const res = await window.agentHub.rollbackSnapshot(p.sessionId, p.messageId)
      removed += res.removedNewCount
      errors.push(...res.errors)
    }
    await refreshGitForCwd(tab.cwd)
    setWorking(false)
    setConfirm(null)
    if (errors.length > 0) {
      setStatus({ ok: false, text: `有文件没能恢复：${[...new Set(errors)].join('；')}` })
      return
    }
    if (choice === 'both') {
      // This message leaves the view with the rewind, and the menu with it
      onOpenChange(false)
      rewindConversation(tab.id, msg.id)
      focusComposer(tab.id)
      return
    }
    setStatus({
      ok: true,
      text: `已恢复 ${files.length} 个文件${removed ? '，删除了之后新建的文件' : ''}`
    })
    setTimeout(() => onOpenChange(false), 2000)
  }

  const noCode = files.length === 0
  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        title={disabled ? BUSY_TIP : '回到这条消息之前'}
        aria-label="回到这条消息之前"
        aria-expanded={open}
        className={ACTION_BTN}
      >
        <RotateCcw className="h-3.5 w-3.5" />
      </button>

      {open && (
        <div
          role="menu"
          className={`absolute right-0 z-30 w-72 rounded-xl border border-claude-border bg-claude-surface p-1.5 shadow-xl ${
            upward ? 'bottom-full mb-1' : 'top-full mt-1'
          }`}
        >
          {confirm ? (
            <div className="p-1.5">
              <div className="text-xs font-semibold text-claude-text">
                把这些文件恢复到这条消息之前？
              </div>
              <div className="mt-1.5 max-h-32 space-y-0.5 overflow-y-auto font-mono text-2xs text-claude-muted">
                {files.map((f) => (
                  <div key={f} className="truncate" title={f}>
                    {f}
                  </div>
                ))}
              </div>
              <p className="mt-1.5 text-2xs leading-relaxed text-claude-muted">
                {confirm === 'both'
                  ? '对话也会回到这里，这条消息会放回输入框。'
                  : '对话保持不变。'}
                恢复前会把现在的版本另存一份。
              </p>
              <div className="mt-2 flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirm(null)}
                  className="rounded-lg px-2.5 py-1 text-xs text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={working}
                  onClick={() => void restoreCode(confirm)}
                  className="rounded-lg bg-claude-accent px-3 py-1 text-xs font-medium text-white shadow-sm hover:bg-claude-accentHover disabled:opacity-40"
                >
                  {working ? '正在恢复…' : '恢复'}
                </button>
              </div>
            </div>
          ) : status ? (
            <div
              role="status"
              className={`p-2 text-xs ${status.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}
            >
              {status.text}
            </div>
          ) : (
            <>
              <div className="px-2.5 pb-1 pt-1 text-2xs font-medium text-claude-muted">
                回到这条消息之前
              </div>
              <button
                type="button"
                role="menuitem"
                disabled={noCode}
                onClick={() => setConfirm('both')}
                className={MENU_ITEM}
              >
                <Undo2 className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                恢复代码和对话
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={restoreConversation}
                className={MENU_ITEM}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                只恢复对话
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={noCode}
                onClick={() => setConfirm('code')}
                className={MENU_ITEM}
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
                只恢复代码
              </button>
              {noCode && (
                <div className="px-2.5 pb-1 pt-0.5 text-2xs text-claude-muted">
                  这之后没有记录到文件改动，只能恢复对话
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The row under a user message that appears on hover, like the official Claude Code app:
 * time, fork, rewind, edit and copy. It sits in the gap below the message (absolutely
 * positioned), so showing it never moves the chat. The parent element needs `group relative`.
 */
export const UserMessageActions: React.FC<{
  tab: MessageActionTab
  msg: ChatTurnMessage
  onEdit: () => void
}> = ({ tab, msg, onEdit }) => {
  const forkFromMessage = useWorkbenchStore((s) => s.forkFromMessage)
  const [menuOpen, setMenuOpen] = useState(false)
  const text = messageText(msg)
  // Fork, rewind and edit continue the Claude Code session from just before this message,
  // which needs its id in the saved transcript (a message just sent gets it when the turn ends)
  const branchable = Boolean(tab.sessionId && msg.uuid)
  const busy = isBusy(tab)

  return (
    <div
      className={`absolute right-0 top-full z-10 flex items-center gap-0.5 pt-1 transition-opacity duration-150 ${
        menuOpen
          ? 'opacity-100'
          : 'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100'
      }`}
    >
      {Number.isFinite(msg.timestamp) && <MessageTime ts={msg.timestamp} />}
      {branchable && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const id = forkFromMessage(tab.id, msg.id)
              if (id) focusComposer(id)
            }}
            title={busy ? BUSY_TIP : '从这里分叉到新会话'}
            aria-label="从这里分叉到新会话"
            className={ACTION_BTN}
          >
            <Split className="h-3.5 w-3.5 rotate-90" />
          </button>
          <RewindMenu
            tab={tab}
            msg={msg}
            disabled={busy}
            open={menuOpen}
            onOpenChange={setMenuOpen}
          />
          <button
            type="button"
            disabled={busy}
            onClick={onEdit}
            title={busy ? BUSY_TIP : '编辑后重新发送'}
            aria-label="编辑后重新发送"
            className={ACTION_BTN}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        </>
      )}
      {text && <CopyButton text={text} />}
    </div>
  )
}

/** In-place editor for a user message: sending it continues the session from just before it. */
/**
 * The row under a reply, as in Claude.app: a copy button for its words (as Markdown, without
 * thinking or tool steps), fork from here, and when it was written. Always shown under the
 * latest reply, on hover under earlier ones (the turn wraps it in `group/turn`); hidden while the
 * reply still streams.
 */
export const AssistantMessageActions: React.FC<{
  tab: MessageActionTab
  msgs: ChatTurnMessage[]
  isLatest: boolean
}> = ({ tab, msgs, isLatest }) => {
  const forkAfterReply = useWorkbenchStore((s) => s.forkAfterReply)
  if (msgs.length === 0 || msgs.some((m) => m.isStreaming)) return null
  const text = msgs.map(messageText).filter(Boolean).join('\n\n')
  const last = msgs[msgs.length - 1]
  // A fork resumes right after the reply's last transcript row (a reply just written gets it when
  // the turn ends); Gemini and Codex chats can't be forked this way
  const forkable = Boolean(
    tab.sessionId && (last.lastUuid || last.uuid) && (tab.vendor || 'claude') === 'claude'
  )
  if (!text && !forkable) return null
  const busy = isBusy(tab)
  return (
    <div
      className={`-mt-1 flex items-center gap-0.5 pl-3 transition-opacity duration-150 ${
        isLatest
          ? 'opacity-100'
          : 'opacity-0 focus-within:opacity-100 group-hover/turn:opacity-100'
      }`}
    >
      {text && <CopyButton text={text} />}
      {forkable && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            const id = forkAfterReply(tab.id, last.id)
            if (id) focusComposer(id)
          }}
          title={busy ? BUSY_TIP : '从这里分叉到新会话'}
          aria-label="从这里分叉到新会话"
          className={ACTION_BTN}
        >
          <Split className="h-3.5 w-3.5 rotate-90" />
        </button>
      )}
      {Number.isFinite(last.timestamp) && <MessageTime ts={last.timestamp} />}
    </div>
  )
}

export const UserMessageEditor: React.FC<{
  tab: MessageActionTab
  msg: ChatTurnMessage
  first: boolean
  onClose: () => void
}> = ({ tab, msg, first, onClose }) => {
  const sendTabPrompt = useWorkbenchStore((s) => s.sendTabPrompt)
  const [text, setText] = useState(() => messageText(msg))
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const busy = isBusy(tab)
  const carriesExtras =
    msg.blocks.some((b) => b.type === 'image') ||
    (msg.quotes?.length ?? 0) > 0 ||
    (msg.files?.length ?? 0) > 0

  const fit = (el: HTMLTextAreaElement): void => {
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    fit(el)
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const send = (): void => {
    if (busy || !text.trim()) return
    onClose()
    void sendTabPrompt(tab.id, { messageId: msg.id, text })
  }

  return (
    <div className="w-full max-w-[86%] rounded-2xl bg-claude-elevated px-4 py-3 shadow-sm ring-1 ring-claude-borderStrong">
      <textarea
        ref={ref}
        value={text}
        rows={1}
        aria-label="编辑这条消息"
        onChange={(e) => {
          setText(e.target.value)
          fit(e.target)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            send()
          }
        }}
        className="block w-full resize-none bg-transparent text-[15px] leading-relaxed text-claude-text outline-none"
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <span className="mr-auto text-2xs leading-relaxed text-claude-muted">
          {first
            ? '这是第一条消息：发送后会开一个新会话，原来的会话保留'
            : '从这条消息起重新回答，原来后面的内容留在旧分支里'}
          {carriesExtras ? '；原来的附件和引用会一起发送' : ''}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-lg px-2.5 py-1 text-xs text-claude-muted transition hover:bg-claude-text/[0.05] hover:text-claude-text"
        >
          取消
        </button>
        <button
          type="button"
          onClick={send}
          disabled={busy || !text.trim()}
          title={busy ? 'Claude 回复完之后才能发送' : undefined}
          className="shrink-0 rounded-lg bg-claude-accent px-3 py-1 text-xs font-medium text-white shadow-sm transition hover:bg-claude-accentHover disabled:cursor-not-allowed disabled:opacity-40"
        >
          发送
        </button>
      </div>
    </div>
  )
}

/** Above the composer while a rewind is waiting to be sent, or in a fork's tab before its first message. */
export const BranchNotice: React.FC<{ tab: WorkbenchTab }> = ({ tab }) => {
  const cancelRewind = useWorkbenchStore((s) => s.cancelRewind)
  const closeTab = useWorkbenchStore((s) => s.closeTab)
  const branch = tab.branchFrom
  if (!branch) return null
  return (
    <div
      role="status"
      className="mx-auto flex w-full max-w-3xl items-start gap-2 px-5 pb-2 text-xs text-claude-muted"
    >
      {branch.fork || branch.resumeAtUuid ? (
        <Split className="mt-0.5 h-3.5 w-3.5 shrink-0 rotate-90 text-claude-accent" />
      ) : (
        <RotateCcw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-claude-accent" />
      )}
      <span className="min-w-0 flex-1 leading-relaxed">
        {branch.fork
          ? `从「${branch.label}」${branch.resumeAtUuid ? '这条回复之后' : '之前'}分叉出来。发出第一条消息后才会建立新会话，原来的会话不受影响。`
          : branch.resumeAtUuid
            ? `现在显示的是「${branch.label}」。发出的新消息会接着它聊，另一支留在记录里，不再显示。`
            : `已回到「${branch.label}」之前。发出的新消息会从这里接着聊，原来后面的内容留在旧分支里，不再显示。`}
      </span>
      <button
        type="button"
        onClick={() => (branch.fork ? closeTab(tab.id) : void cancelRewind(tab.id))}
        className="shrink-0 rounded-md px-1.5 py-0.5 text-claude-text/80 transition hover:bg-claude-text/[0.06] hover:text-claude-text"
      >
        {branch.fork ? '关闭分叉' : '撤销'}
      </button>
    </div>
  )
}
