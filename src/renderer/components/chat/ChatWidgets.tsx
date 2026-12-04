import React, { memo, useEffect, useRef, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  HelpCircle,
  Layers,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Terminal,
  Wrench,
  Zap
} from 'lucide-react'
import type {
  ChatContentBlock,
  FileSnapshotPoint,
  PendingAskQuestionRequest,
  PendingPermissionRequest,
  RateLimitAlert,
  UiPermissionMode
} from '@shared/types'
import { describeAllowRule, PERMISSION_MODE_LABELS } from '@shared/permissionMode'
import { copyText } from '@renderer/lib/clipboard'
import {
  readDefaultPermissionMode,
  useWorkbenchStore
} from '@renderer/store/useWorkbenchStore'
import {
  familyLimitedUntil,
  modelBase,
  modelFamily,
  modelFamilyLabel,
  vendorModelOptions,
  vendorOf
} from '@shared/vendors'

const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-claude-accent px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-claude-accentHover disabled:cursor-not-allowed disabled:opacity-40'
const BTN_SECONDARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-claude-border bg-claude-surface px-3 py-1.5 text-xs font-medium text-claude-text transition hover:bg-claude-elevated'
const BTN_GHOST =
  'inline-flex items-center justify-center rounded-lg px-2.5 py-1.5 text-xs text-claude-muted transition hover:bg-claude-text/[0.05] hover:text-claude-text'
const SELECT =
  'rounded-lg border border-claude-border bg-claude-surface px-2.5 py-1.5 text-xs text-claude-text outline-none focus:border-claude-borderStrong'

export const ThinkingCard = memo(function ThinkingCard({ thinking, durationMs, isStreaming }: {
  thinking: string
  durationMs?: number
  isStreaming?: boolean
}) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="rounded-xl border border-claude-border/80 bg-claude-elevated/45 px-3 py-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 text-left text-xs text-claude-muted hover:text-claude-text"
      >
        <Brain
          className={`h-3.5 w-3.5 shrink-0 ${
            isStreaming ? 'animate-pulse text-claude-accent' : 'text-claude-muted'
          }`}
        />
        <span className="font-medium">
          {isStreaming ? '正在思考…' : '思考过程'}
        </span>
        {durationMs ? (
          <span className="text-2xs text-claude-muted">
            {(durationMs / 1000).toFixed(1)}s
          </span>
        ) : null}
        <span className="ml-auto">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div
          data-quotable="true"
          data-quote-type="assistant_message"
          data-quote-source="Claude 的思考过程"
          className="mt-2 select-text whitespace-pre-wrap border-t border-claude-border/60 pt-2 text-xs leading-relaxed text-claude-muted"
        >
          {thinking}
        </div>
      )}
    </div>
  )
})

function summarizeToolInput(
  name: string,
  input: Record<string, unknown>
): string {
  if (typeof input.command === 'string') return input.command.slice(0, 90)
  if (typeof input.file_path === 'string') {
    const parts = input.file_path.split('/')
    return parts.slice(-2).join('/')
  }
  if (typeof input.path === 'string') return input.path
  if (typeof input.pattern === 'string') return input.pattern
  if (typeof input.query === 'string') return input.query
  if (typeof input.description === 'string') return input.description
  if (name === 'AskUserQuestion') return '向你确认问题'
  const keys = Object.keys(input)
  if (keys.length === 0) return ''
  const firstVal = input[keys[0]]
  if (typeof firstVal === 'string') return firstVal.slice(0, 72)
  return ''
}

type ToolUseBlock = Extract<ChatContentBlock, { type: 'tool_use' }>

const isFailedTool = (b: ToolUseBlock): boolean => Boolean(b.isError) || b.status === 'error'

function clipText(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/**
 * How a tool call reads in a sentence: a verb ("读取"), what it acted on ("MEMORY.md"; file
 * paths by name alone, like the official app), and how several targets are counted.
 */
function toolPhrase(b: ToolUseBlock): {
  kind: string
  verb: string
  target: string
  many: (n: number) => string
  /** Count repeated calls on one target too ("调用了 navigate 3 次"). */
  countCalls?: boolean
} {
  const s = (k: string): string => (typeof b.input[k] === 'string' ? (b.input[k] as string) : '')
  const path = s('file_path') || s('notebook_path') || s('path')
  const file = path.split('/').filter(Boolean).pop() || path
  switch (b.name) {
    case 'Read':
      return { kind: 'read', verb: '读取', target: file, many: (n) => `${n} 个文件` }
    case 'Write':
      return { kind: 'write', verb: '写入', target: file, many: (n) => `${n} 个文件` }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'edit', verb: '修改', target: file, many: (n) => `${n} 个文件` }
    case 'Bash':
      return { kind: 'bash', verb: '运行', target: clipText(s('command'), 32), many: (n) => `${n} 条命令` }
    case 'Grep':
      return {
        kind: 'grep',
        verb: '搜索',
        target: s('pattern') && `「${clipText(s('pattern'), 24)}」`,
        many: (n) => `${n} 次`
      }
    case 'Glob':
      return { kind: 'glob', verb: '查找', target: clipText(s('pattern'), 32), many: (n) => `${n} 组文件` }
    case 'WebSearch':
      return {
        kind: 'websearch',
        verb: '搜索',
        target: s('query') && `网页「${clipText(s('query'), 24)}」`,
        many: (n) => `${n} 次网页`
      }
    case 'WebFetch': {
      let host = s('url')
      try {
        host = new URL(host).host
      } catch {
        host = clipText(host, 32)
      }
      return { kind: 'webfetch', verb: '打开', target: host, many: (n) => `${n} 个网页` }
    }
    case 'Task':
    case 'Agent':
      return {
        kind: 'task',
        verb: '派出',
        target: s('description') && `子任务「${clipText(s('description'), 24)}」`,
        many: (n) => `${n} 个子任务`
      }
    case 'TodoWrite':
      return { kind: 'todo', verb: '更新', target: '待办', many: () => '待办' }
    case 'AskUserQuestion':
      return { kind: 'ask', verb: '询问', target: '你的意见', many: () => '你的意见' }
    default: {
      const name = b.name.startsWith('mcp__') ? b.name.split('__').pop() || b.name : b.name
      return {
        kind: `tool:${b.name}`,
        verb: '调用',
        target: name,
        many: (n) => `${name} ${n} 次`,
        countCalls: true
      }
    }
  }
}

/**
 * One plain sentence for a finished run of tool calls, like the official app's
 * "Tried to read MEMORY.md": "读取了 MEMORY.md，写入了 2 个文件". A kind of call that failed
 * every time reads "尝试读取 …"; failure counts are shown separately.
 */
function summarizeToolRun(tools: ToolUseBlock[]): string {
  const kinds = new Map<
    string,
    { phrase: ReturnType<typeof toolPhrase>; targets: Set<string>; calls: number; failed: number }
  >()
  for (const t of tools) {
    const phrase = toolPhrase(t)
    let k = kinds.get(phrase.kind)
    if (!k) {
      k = { phrase, targets: new Set(), calls: 0, failed: 0 }
      kinds.set(phrase.kind, k)
    }
    k.calls++
    if (phrase.target) k.targets.add(phrase.target)
    if (isFailedTool(t)) k.failed++
  }
  const clauses = [...kinds.values()].map(({ phrase, targets, calls, failed }) => {
    const named = targets.size === 1 && (calls === 1 || !phrase.countCalls)
    const obj = named ? [...targets][0] : phrase.many(targets.size > 1 ? targets.size : calls)
    // A space between Chinese and Latin text or digits, none before Chinese
    const sep = /^[\x21-\x7e]/.test(obj) ? ' ' : ''
    return failed === calls ? `尝试${phrase.verb}${sep}${obj}` : `${phrase.verb}了${sep}${obj}`
  })
  if (clauses.length <= 3) return clauses.join('，')
  const shown = clauses.slice(0, 3).join('，')
  return `${shown}${/[\x21-\x7e]$/.test(shown) ? ' ' : ''}等`
}

export const ToolCallCapsule = memo(function ToolCallCapsule({ block }: {
  block: Extract<ChatContentBlock, { type: 'tool_use' }>
}) {
  const [open, setOpen] = useState(false)
  const summary = summarizeToolInput(block.name, block.input)
  const failed = block.isError || block.status === 'error'

  return (
    <div className="overflow-hidden rounded-xl border border-claude-border bg-claude-surface/70">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition hover:bg-claude-elevated/60"
      >
        {block.status === 'running' ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-claude-accent" />
        ) : block.name === 'Bash' ? (
          <Terminal className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
        ) : (
          <Wrench className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
        )}

        <span className="rounded-md bg-claude-elevated px-1.5 py-0.5 font-mono text-2xs font-semibold text-claude-text">
          {block.name}
        </span>

        {summary && (
          <span className="truncate font-mono text-xs text-claude-muted">
            {summary}
          </span>
        )}

        {/* Like the official app: only the word is red, the reason is inside */}
        {failed && (
          <span className="shrink-0 text-xs text-rose-600 dark:text-rose-400">失败</span>
        )}

        <span className="ml-auto shrink-0 text-claude-muted">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {open && (
        <div
          data-quotable="true"
          data-quote-type="tool_output"
          data-quote-source={`工具 · ${block.name}`}
          className="select-text space-y-2 border-t border-claude-border bg-claude-bg/60 p-3 font-mono text-xs"
        >
          <div>
            <div className="mb-1 font-sans text-2xs font-medium text-claude-muted">
              输入
            </div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-claude-elevated/70 p-2 text-claude-text">
              {JSON.stringify(block.input, null, 2)}
            </pre>
          </div>
          {block.resultText && (
            <div>
              <div className="mb-1 font-sans text-2xs font-medium text-claude-muted">
                输出
              </div>
              <pre
                className={`max-h-60 overflow-auto whitespace-pre-wrap rounded-lg p-2 ${
                  block.isError
                    ? 'bg-rose-500/10 text-rose-600 dark:text-rose-300'
                    : 'bg-claude-elevated/70 text-claude-muted'
                }`}
              >
                {block.resultText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

export type StepItem = {
  key: string
  block: Extract<ChatContentBlock, { type: 'tool_use' | 'thinking' }>
  isStreaming?: boolean
}

/**
 * Claude.app-style collapsed run of consecutive tool calls / thinking steps.
 * Shows a single summary row ("执行了 N 个操作 · Bash ×3 · WebSearch");
 * while a step is in flight it shows the live step instead.
 */
export const ToolStepsGroup = memo(function ToolStepsGroup({ steps }: { steps: StepItem[] }) {
  const [open, setOpen] = useState(false)

  const tools = steps
    .map((s) => s.block)
    .filter((b): b is ToolUseBlock => b.type === 'tool_use')
  const errorCount = tools.filter(isFailedTool).length
  const running = steps.some((s) =>
    s.block.type === 'tool_use' ? s.block.status === 'running' : !!s.isStreaming
  )

  const last = steps[steps.length - 1].block
  let title: string
  let subtitle: string
  if (running) {
    title = last.type === 'tool_use' ? `正在执行 ${last.name}` : '正在思考…'
    subtitle =
      last.type === 'tool_use' ? summarizeToolInput(last.name, last.input) : ''
  } else {
    title = tools.length > 0 ? summarizeToolRun(tools) : '思考过程'
    subtitle = ''
  }

  return (
    <div className="overflow-hidden rounded-xl border border-claude-border bg-claude-surface/70">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition hover:bg-claude-elevated/60"
      >
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-claude-accent" />
        ) : (
          <Layers className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
        )}

        {running ? (
          <span className="shrink-0 font-medium text-claude-text">{title}</span>
        ) : (
          <span title={title} className="min-w-0 truncate text-claude-text">
            {title}
          </span>
        )}

        {subtitle && (
          <span className="truncate font-mono text-xs text-claude-muted">
            {subtitle}
          </span>
        )}

        {/* Like the official app's "(1 failed)": plain grey words, no badge */}
        {!running && errorCount > 0 && (
          // The full-width bracket brings its own space, so the row gap is taken back
          <span className="-ml-1.5 shrink-0 text-claude-muted">（{errorCount} 个失败）</span>
        )}

        <span className="ml-auto shrink-0 text-claude-muted">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {open && (
        <div className="space-y-1 border-t border-claude-border bg-claude-bg/40 p-2">
          {steps.map((s) =>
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
          )}
        </div>
      )}
    </div>
  )
}, (a, b) =>
  a.steps.length === b.steps.length && a.steps.every((step, i) => {
    const next = b.steps[i]
    return step.key === next.key && step.block === next.block && step.isStreaming === next.isStreaming
  })
)

/** "npm test *、git status" — what "allow for this session" covers, kept short. */
function sessionRulesLabel(rules: string[]): string {
  const text = rules.map(describeAllowRule).join('、')
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

export const PermissionApprovalCard: React.FC<{
  req: PendingPermissionRequest
  tabId: string
  /** The tab's current mode: Ask offers "allow and switch to Auto". */
  permissionMode: UiPermissionMode
  onResolved: (requestId: string) => void
}> = ({ req, tabId, permissionMode, onResolved }) => {
  const [denyFeedback, setDenyFeedback] = useState('')
  const [showDenyInput, setShowDenyInput] = useState(false)
  const setTabPermissionMode = useWorkbenchStore((s) => s.setTabPermissionMode)
  const isPlanApproval = req.toolName === 'ExitPlanMode'
  // After a plan, work goes on in the mode new sessions use (Plan itself never is)
  const afterPlanMode = readDefaultPermissionMode()

  const decide = async (
    behavior: 'allow' | 'allow_session' | 'deny',
    nextMode?: UiPermissionMode
  ): Promise<void> => {
    // The runner switches the running turn as part of the approval; the tab follows here
    if (nextMode) setTabPermissionMode(tabId, nextMode, { localOnly: true })
    await window.agentHub.resolvePermission({
      requestId: req.requestId,
      behavior,
      message: behavior === 'deny' ? denyFeedback : undefined,
      nextMode
    })
    onResolved(req.requestId)
  }

  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/[0.06] p-4 shadow-sm">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-medium text-claude-text">
              Claude 想使用
            </span>
            <span className="rounded-md bg-claude-surface px-2 py-0.5 font-mono text-xs font-semibold text-claude-text ring-1 ring-claude-border">
              {req.toolName}
            </span>
          </div>
          {req.decisionReason && (
            <p className="mt-1 text-xs text-claude-muted">{req.decisionReason}</p>
          )}
          <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-claude-border bg-claude-surface p-2.5 font-mono text-xs text-claude-text">
            {typeof req.input.command === 'string'
              ? req.input.command
              : JSON.stringify(req.input, null, 2)}
          </pre>

          {showDenyInput && (
            <input
              type="text"
              autoFocus
              value={denyFeedback}
              onChange={(e) => setDenyFeedback(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') decide('deny')
                if (e.key === 'Escape') setShowDenyInput(false)
              }}
              placeholder="告诉 Claude 为什么拒绝，或者应该怎么做（可选）"
              aria-label="拒绝理由"
              className="mt-2.5 w-full rounded-lg border border-claude-border bg-claude-surface px-3 py-1.5 text-xs text-claude-text outline-none focus:border-claude-accent"
            />
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {!showDenyInput ? (
              <>
                {isPlanApproval ? (
                  <button
                    type="button"
                    onClick={() => decide('allow', afterPlanMode)}
                    className={BTN_PRIMARY}
                  >
                    <Check className="h-3.5 w-3.5" />
                    批准计划，用 {PERMISSION_MODE_LABELS[afterPlanMode]} 继续
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => decide('allow')}
                    className={BTN_PRIMARY}
                  >
                    <Check className="h-3.5 w-3.5" />
                    允许
                  </button>
                )}
                {!isPlanApproval && permissionMode === 'ask' && (
                  <button
                    type="button"
                    onClick={() => decide('allow', 'auto')}
                    title="和 Claude.app 的 Auto 一样：常规操作不再逐个问你，有风险的由安全检查拦下"
                    className={BTN_SECONDARY}
                  >
                    允许，并切到 Auto
                  </button>
                )}
                {req.sessionAllowRules && req.sessionAllowRules.length > 0 && (
                  <button
                    type="button"
                    onClick={() => decide('allow_session')}
                    title={`这个会话以后不再问：${req.sessionAllowRules.join('、')}`}
                    className={BTN_SECONDARY}
                  >
                    本会话都允许 {sessionRulesLabel(req.sessionAllowRules)}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowDenyInput(true)}
                  className="inline-flex items-center rounded-lg border border-rose-500/30 px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/10 dark:text-rose-400"
                >
                  拒绝
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => decide('deny')}
                  className="inline-flex items-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-rose-700"
                >
                  拒绝并发送
                </button>
                <button
                  type="button"
                  onClick={() => setShowDenyInput(false)}
                  className={BTN_GHOST}
                >
                  取消
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export const AskUserQuestionCard: React.FC<{
  req: PendingAskQuestionRequest
  onResolved: (requestId: string) => void
}> = ({ req, onResolved }) => {
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({})
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({})

  const toggleOption = (
    questionText: string,
    label: string,
    multiSelect?: boolean
  ): void => {
    setSelectedByQ((prev) => {
      const current = prev[questionText] || []
      if (multiSelect) {
        return {
          ...prev,
          [questionText]: current.includes(label)
            ? current.filter((x) => x !== label)
            : [...current, label]
        }
      }
      return {
        ...prev,
        [questionText]: [label]
      }
    })
  }

  const answerFor = (question: string): string => {
    const chosen = selectedByQ[question] || []
    const extra = (customByQ[question] || '').trim()
    return [...chosen, ...(extra ? [extra] : [])].join(', ')
  }
  const unanswered = req.questions.filter((q) => !answerFor(q.question)).length

  const handleSubmit = async (): Promise<void> => {
    if (unanswered > 0) return
    const answers: Record<string, string> = {}
    for (const q of req.questions) answers[q.question] = answerFor(q.question)
    await window.agentHub.resolveAskQuestion({
      requestId: req.requestId,
      answers
    })
    onResolved(req.requestId)
  }

  const handleSkip = async (): Promise<void> => {
    await window.agentHub.resolveAskQuestion({
      requestId: req.requestId,
      answers: {},
      cancelled: true
    })
    onResolved(req.requestId)
  }

  return (
    <div className="rounded-xl border border-claude-accent/40 bg-claude-surface p-4 shadow-md">
      <div className="mb-3 flex items-center gap-2 text-[13px] font-medium text-claude-text">
        <HelpCircle className="h-4 w-4 text-claude-accent" />
        <span>Claude 想先确认一下</span>
      </div>

      <div className="space-y-4">
        {req.questions.map((q, idx) => {
          const selected = selectedByQ[q.question] || []
          return (
            <div key={idx} className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {q.header && (
                  <span className="rounded-md bg-claude-elevated px-2 py-0.5 text-2xs font-medium text-claude-muted">
                    {q.header}
                  </span>
                )}
                <span className="text-sm font-medium text-claude-text">
                  {q.question}
                </span>
                {q.multiSelect && (
                  <span className="text-2xs text-claude-muted">可多选</span>
                )}
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                {(q.options || []).map((opt) => {
                  const isChecked = selected.includes(opt.label)
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      aria-pressed={isChecked}
                      onClick={() =>
                        toggleOption(q.question, opt.label, q.multiSelect)
                      }
                      className={`flex flex-col items-start rounded-lg border p-2.5 text-left transition ${
                        isChecked
                          ? 'border-claude-accent bg-claude-accent/10 ring-1 ring-claude-accent'
                          : 'border-claude-border bg-claude-bg/50 hover:border-claude-borderStrong'
                      }`}
                    >
                      <span className="text-xs font-semibold text-claude-text">
                        {opt.label}
                      </span>
                      {opt.description && (
                        <span className="mt-0.5 text-2xs leading-snug text-claude-muted">
                          {opt.description}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              <input
                type="text"
                value={customByQ[q.question] || ''}
                onChange={(e) =>
                  setCustomByQ((p) => ({ ...p, [q.question]: e.target.value }))
                }
                placeholder="其他想法（可选）"
                aria-label={`${q.question}：其他想法`}
                className="w-full rounded-lg border border-claude-border bg-claude-bg px-3 py-1.5 text-xs text-claude-text outline-none focus:border-claude-accent"
              />
            </div>
          )
        })}
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        {unanswered > 0 && req.questions.length > 1 && (
          <span className="mr-auto text-2xs text-claude-muted">
            还有 {unanswered} 个问题没回答
          </span>
        )}
        <button type="button" onClick={handleSkip} className={BTN_GHOST}>
          跳过
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={unanswered > 0}
          title={unanswered > 0 ? '先选一个答案，或写下你的想法' : undefined}
          className={BTN_PRIMARY}
        >
          提交
        </button>
      </div>
    </div>
  )
}

export const SnapshotRollbackBadge: React.FC<{
  snapshot: FileSnapshotPoint
  cwd: string
}> = ({ snapshot, cwd }) => {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(
    null
  )
  const refreshGitForCwd = useWorkbenchStore((s) => s.refreshGitForCwd)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!confirmOpen) return
    const onDown = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setConfirmOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [confirmOpen])

  const executeRollback = async (): Promise<void> => {
    const res = await window.agentHub.rollbackSnapshot(
      snapshot.sessionId,
      snapshot.messageId
    )
    await refreshGitForCwd(cwd)
    setStatus(
      res.ok
        ? {
            ok: true,
            text: `已恢复 ${res.restoredCount} 个文件${res.removedNewCount ? `，删除了 ${res.removedNewCount} 个新建的文件` : ''}`
          }
        : { ok: false, text: `有文件没能恢复：${res.errors.join('；')}` }
    )
    setTimeout(() => {
      setConfirmOpen(false)
      setStatus(null)
    }, 2400)
  }

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setConfirmOpen((v) => !v)}
        title="把这一轮改过的文件恢复原样"
        className="inline-flex items-center gap-1 rounded-full border border-claude-border bg-claude-surface px-2 py-0.5 text-2xs text-claude-muted transition hover:border-claude-accent hover:text-claude-accent"
      >
        <RotateCcw className="h-3 w-3" />
        <span>回滚 {snapshot.files.length} 个文件</span>
      </button>

      {confirmOpen && (
        <div className="absolute right-0 top-7 z-30 w-72 rounded-xl border border-claude-border bg-claude-surface p-3 shadow-xl">
          <div className="text-xs font-semibold text-claude-text">
            把这些文件恢复到这一轮之前？
          </div>
          <div className="mt-1.5 max-h-32 space-y-1 overflow-y-auto text-2xs text-claude-muted">
            {snapshot.files.map((f) => (
              <div
                key={f.relPath}
                className="flex items-center justify-between gap-2 font-mono"
              >
                <span className="truncate">{f.relPath}</span>
                <span className="shrink-0 text-2xs text-claude-muted">
                  {f.backupFileName ? `v${f.version}` : '删除新建'}
                </span>
              </div>
            ))}
          </div>

          {status ? (
            <div
              role="status"
              className={`mt-2 rounded-lg px-2.5 py-1.5 text-2xs ${
                status.ok
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : 'bg-rose-500/10 text-rose-600 dark:text-rose-300'
              }`}
            >
              {status.text}
            </div>
          ) : (
            <div className="mt-2.5 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmOpen(false)}
                className={BTN_GHOST}
              >
                取消
              </button>
              <button
                type="button"
                onClick={executeRollback}
                className={BTN_PRIMARY}
              >
                恢复文件
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export const RateLimitRelayBanner: React.FC<{
  tabId: string
  alert: RateLimitAlert
}> = ({ tabId, alert }) => {
  const accounts = useWorkbenchStore((s) => s.accounts)
  const relayToNextAccountAndRetry = useWorkbenchStore(
    (s) => s.relayToNextAccountAndRetry
  )
  const dismissRateLimitAlert = useWorkbenchStore(
    (s) => s.dismissRateLimitAlert
  )
  const setAccountModalOpen = useWorkbenchStore((s) => s.setAccountModalOpen)
  const autoRelay = useWorkbenchStore((s) => s.autoRelay)
  const tabVendor = useWorkbenchStore((s) => s.tabs.find((t) => t.id === tabId)?.vendor) || 'claude'
  const tabModel = useWorkbenchStore((s) => s.tabs.find((t) => t.id === tabId)?.model) || ''

  // Only accounts that can continue this chat: same vendor (a Gemini chat cannot move to Claude)
  const canTakeOver = (a: (typeof accounts)[number]): boolean => {
    if (vendorOf(a) !== tabVendor) return false
    return a.id !== alert.failedAccountId
  }
  const candidates = accounts.filter(canTakeOver)
  /** When `a` comes back; for Gemini/Codex only this chat's model family counts. */
  const limitedUntil = (a: (typeof accounts)[number]): number | null =>
    tabVendor === 'claude'
      ? a.rateLimitedUntil && a.rateLimitedUntil > Date.now()
        ? a.rateLimitedUntil
        : null
      : familyLimitedUntil(a, tabVendor, tabModel)
  const isLimited = (a: (typeof accounts)[number]): boolean => Boolean(limitedUntil(a))
  const ready = candidates.find((a) => a.loggedIn && !isLimited(a))
  const [chosenId, setChosenId] = useState(
    alert.suggestedAccountId || ready?.id || candidates[0]?.id || ''
  )
  const optionNote = (a: (typeof accounts)[number]): string => {
    const until = limitedUntil(a)
    if (until) {
      const at = new Date(until)
      return `（限流中，约 ${at.getMonth() + 1}-${at.getDate()} ${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')} 恢复）`
    }
    if (!a.loggedIn) return '（未登录）'
    return a.kind === 'api_endpoint' ? '（API，按量计费）' : ''
  }
  const resetHint = alert.resetAt
    ? `大约 ${new Date(alert.resetAt).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })} 恢复。`
    : ''

  return (
    <div className="px-4 pb-3">
      <div
        role="alert"
        className="mx-auto max-w-3xl rounded-xl border border-claude-accent/40 bg-claude-accent/[0.07] p-3.5 shadow-sm"
      >
        <div className="flex items-start gap-2.5">
          <Zap className="mt-0.5 h-4 w-4 shrink-0 text-claude-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-claude-text">
              「{alert.failedAccountLabel}」的
              {tabVendor === 'claude' ? '' : modelFamilyLabel(modelFamily(tabVendor, tabModel))}
              额度用完了
            </div>
            <div className="mt-0.5 text-xs text-claude-muted">
              {resetHint}换一个账号，接着这个会话继续。
              {autoRelay &&
                '没有自动换：其他账号都在限流、没登录，或者是按量计费的 API。'}
            </div>
            {alert.message && (
              <div className="mt-1 break-words font-mono text-2xs text-claude-muted">
                {alert.message}
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {candidates.length > 0 ? (
            <>
              <select
                value={chosenId}
                onChange={(e) => setChosenId(e.target.value)}
                aria-label="换到哪个账号"
                className={SELECT}
              >
                {candidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                    {optionNote(c)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => relayToNextAccountAndRetry(tabId, chosenId)}
                className={BTN_PRIMARY}
              >
                换号继续
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setAccountModalOpen(true)}
              className={BTN_PRIMARY}
            >
              添加账号
            </button>
          )}
          <button
            type="button"
            onClick={() => dismissRateLimitAlert(tabId)}
            className={BTN_GHOST}
          >
            忽略
          </button>
        </div>
      </div>
    </div>
  )
}

type ErrorKind =
  | 'auth'
  | 'model'
  | 'generic'

function classifyError(text: string): ErrorKind {
  const t = text.toLowerCase()
  // The account cannot use the chosen model: retrying it unchanged fails again
  if (
    /请换一个模型|invalid model selection|model \S+ is not recognized|do(es)? not have access to (the )?model/.test(
      t
    )
  ) {
    return 'model'
  }
  if (
    /not logged in|\/login|invalid api key|authentication|oauth token|unauthorized|未登录|登录已过期/.test(
      t
    )
  ) {
    return 'auth'
  }
  return 'generic'
}

/** The headline and next-step hint shown for each kind of failed turn. */
function errorNoticeText(kind: ErrorKind, label: string): { title: string; hint: string | null } {
  if (kind === 'auth') {
    return {
      title: `「${label}」没有登录，或登录已过期`,
      hint: '去账号管理重新登录，或换一个账号重试。'
    }
  }
  if (kind === 'model') {
    return {
      title: `「${label}」用不了这个模型`,
      hint: '原样重试还会失败。换一个这个账号有的模型，再把刚才的消息发一次。'
    }
  }
  return { title: '这一轮没有完成', hint: null }
}

/** Older transcripts carry no error flag, so catch the common account failures by their text. */
export function looksLikeErrorReply(text: string): boolean {
  const t = text.trim()
  return (
    t.length < 300 &&
    /^(not logged in|invalid api key|api error|oauth token has expired|credit balance is too low)/i.test(
      t
    )
  )
}

/**
 * A failed turn: says what went wrong in plain words and, for the latest
 * failure, offers the next step (retry, switch account, sign in).
 */
export const ErrorNotice: React.FC<{
  tabId: string
  text: string
  accountLabel?: string
  withActions?: boolean
  onDismiss?: () => void
}> = ({ tabId, text, accountLabel, withActions, onDismiss }) => {
  const kind = classifyError(text)
  const allAccounts = useWorkbenchStore((s) => s.accounts)
  const currentAccountId = useWorkbenchStore(
    (s) => s.tabs.find((t) => t.id === tabId)?.accountId
  )
  const tabVendor = useWorkbenchStore((s) => s.tabs.find((t) => t.id === tabId)?.vendor) || 'claude'
  const tabModel = useWorkbenchStore((s) => s.tabs.find((t) => t.id === tabId)?.model) || ''
  const vendorModels = useWorkbenchStore((s) => s.vendorModels)
  const setTabModel = useWorkbenchStore((s) => s.setTabModel)
  const retryLastPrompt = useWorkbenchStore((s) => s.retryLastPrompt)
  const setAccountModalOpen = useWorkbenchStore((s) => s.setAccountModalOpen)
  // Only accounts that can continue this chat (same vendor)
  const accounts = allAccounts.filter((a) => vendorOf(a) === tabVendor)

  const isLimited = (a: (typeof accounts)[number]): boolean =>
    tabVendor === 'claude'
      ? Boolean(a.rateLimitedUntil && a.rateLimitedUntil > Date.now())
      : Boolean(familyLimitedUntil(a, tabVendor, tabModel))

  const [chosenId, setChosenId] = useState<string>(() => {
    if (kind === 'generic' || kind === 'model') return currentAccountId || ''
    // Suggest an account that can actually run right now.
    const alternative = accounts.find(
      (a) => a.id !== currentAccountId && a.loggedIn && !isLimited(a)
    )
    return alternative?.id || currentAccountId || ''
  })

  // The account refused the model: offer the models this account does have
  const modelChoices =
    kind === 'model' && tabVendor !== 'claude'
      ? vendorModelOptions(tabVendor, vendorModels, currentAccountId).filter(
          (m) => m.value !== modelBase(tabVendor, tabModel)
        )
      : []
  const [chosenModel, setChosenModel] = useState<string>(() => modelChoices[0]?.value || '')

  const label =
    accountLabel ||
    accounts.find((a) => a.id === currentAccountId)?.label ||
    '当前账号'
  const { title, hint } = errorNoticeText(kind, label)

  return (
    <div
      role="alert"
      className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-claude-text">{title}</div>
          {hint && <div className="mt-0.5 text-xs text-claude-muted">{hint}</div>}
          <div className="mt-1.5 break-words font-mono text-2xs text-claude-muted">
            {text}
          </div>

          {withActions && kind === 'model' && modelChoices.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <select
                value={chosenModel}
                onChange={(e) => setChosenModel(e.target.value)}
                aria-label="换成哪个模型"
                className={SELECT}
              >
                {modelChoices.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  if (!chosenModel) return
                  setTabModel(tabId, chosenModel)
                  void retryLastPrompt(tabId)
                }}
                className={BTN_PRIMARY}
              >
                换这个模型重发
              </button>
              {onDismiss && (
                <button type="button" onClick={onDismiss} className={BTN_GHOST}>
                  关闭
                </button>
              )}
            </div>
          )}

          {withActions && !(kind === 'model' && modelChoices.length > 0) && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {accounts.length > 1 && (
                <select
                  value={chosenId}
                  onChange={(e) => setChosenId(e.target.value)}
                  aria-label="用哪个账号重试"
                  className={SELECT}
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                      {a.id === currentAccountId ? '（当前）' : ''}
                      {isLimited(a) ? '（限流中）' : !a.loggedIn ? '（未登录）' : ''}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() => retryLastPrompt(tabId, chosenId || undefined)}
                className={BTN_PRIMARY}
              >
                {chosenId && chosenId !== currentAccountId ? '换号重试' : '重试'}
              </button>
              {kind !== 'generic' && (
                <button
                  type="button"
                  onClick={() => setAccountModalOpen(true)}
                  className={BTN_SECONDARY}
                >
                  账号管理
                </button>
              )}
              {onDismiss && (
                <button type="button" onClick={onDismiss} className={BTN_GHOST}>
                  关闭
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * A code block with a copy button in its corner, as in Claude.app. The button sits outside the
 * scrolling `<pre>`, so it stays put when a long line is scrolled sideways.
 */
const CodeBlock: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({ children, ...props }) => {
  const preRef = useRef<HTMLPreElement | null>(null)
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])

  const copy = async (): Promise<void> => {
    const pre = preRef.current
    const code = (pre?.querySelector('code') || pre)?.textContent || ''
    // The block's text ends with the newline before its closing fence
    if (!(await copyText(code.replace(/\n$/, '')))) return
    setCopied(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 1500)
  }

  const label = copied ? '已复制' : '复制代码'
  return (
    <div className="group/code relative">
      <pre ref={preRef} {...props}>
        {children}
      </pre>
      <button
        type="button"
        onClick={() => void copy()}
        title={label}
        aria-label={label}
        className={`absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md border border-claude-border bg-claude-surface/95 text-claude-muted shadow-sm transition hover:text-claude-text focus-visible:opacity-100 group-hover/code:opacity-100 ${
          copied ? 'opacity-100' : 'opacity-0'
        }`}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  )
}

// Links open in the system browser (the main process also blocks in-app navigation).
const markdownComponents: Components = {
  a: ({ node: _node, ...props }) => (
    <a {...props} target="_blank" rel="noreferrer noopener" />
  ),
  pre: ({ node: _node, children, ...props }) => <CodeBlock {...props}>{children}</CodeBlock>
}

export const MarkdownBlock = memo(function MarkdownBlock({ text, className }: {
  text: string
  className?: string
}) {
  return (
    <div className={`claude-prose text-claude-text ${className || ''}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
