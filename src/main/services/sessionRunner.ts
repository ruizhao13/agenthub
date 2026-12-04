import { randomUUID } from 'crypto'
import { existsSync } from 'fs'
import { homedir } from 'os'
import type {
  CanUseTool,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'

// Native ESM dynamic loader so Electron's CJS main bundle loads `sdk.mjs` without ERR_REQUIRE_ESM
const dynamicImportEsm = new Function(
  'specifier',
  'return import(specifier)'
) as (
  specifier: string
) => Promise<typeof import('@anthropic-ai/claude-agent-sdk')>
import type {
  AskQuestionAnswerInput,
  AskQuestionItem,
  ChatContentBlock,
  ChatTurnMessage,
  FileAttachment,
  ImageAttachment,
  PendingAskQuestionRequest,
  PendingPermissionRequest,
  PermissionDecisionInput,
  PushPromptPayload,
  QuoteItem,
  RateLimitAlert,
  SendPromptPayload,
  SendPromptResult,
  SetPermissionModeInput,
  SetPermissionModeResult,
  StreamEventEnvelope,
  UiPermissionMode
} from '@shared/types'
import {
  FALLBACK_PERMISSION_MODE,
  isUiPermissionMode,
  PERMISSION_MODE_LABELS
} from '@shared/permissionMode'
import {
  continuationPrompt,
  isAgentHubNote,
  normalizePromptText
} from '@shared/relay'
import { DEFAULT_EFFORT, isEffortLevel } from '@shared/effort'
import { buildQuotedPrompt } from '@shared/quotes'
import { withFileMentions } from '@shared/attachments'
import type { BranchingPromptPayload } from '@shared/branching'
import type { AccountPoolManager } from './accountPool'
import {
  CHAT_TOOLS_PROMPT,
  CHAT_TOOLS_SERVER,
  READ_ONLY_CHAT_TOOLS,
  SEND_MESSAGE_REDIRECT,
  type ChatTools,
  type TurnEnd
} from './chatTools'
import { claudeAppStartedAt } from './claudeAppRecords'
import { resolveClaudeBinary } from './claudeBinary'
import { PromptInput } from './claudePromptInput'
import type { GitService } from './gitService'
import { detectRateLimitText, parseResetTime } from './rateLimit'
import type { SessionIndexService } from './sessionIndex'

interface ActiveRunHandle {
  /** Identifies this turn; events carry it so the UI can drop late events from older turns. */
  runId: string
  tabId: string
  sessionId: string
  accountId: string
  abortController: AbortController
  sdkQuery?: Query
  /** The mode the user chose for this turn; switching mid-turn updates it. */
  uiMode: UiPermissionMode
  /** Started with `--allow-dangerously-skip-permissions`, so Claude Code itself can bypass. */
  launchedWithBypass: boolean
  /** The SDK mode AgentHub last asked for, to tell its own switches from Claude Code's. */
  expectedSdkMode: string
  /** The SDK mode Claude Code last reported (init / status). */
  actualSdkMode?: string
  /** The turn's input: still open while it runs, so a message sent meanwhile reaches Claude. */
  input?: PromptInput
  /** The turn ended with an error (not a quota one). */
  failed?: boolean
  /** Stopped by the user, or replaced by a newer turn of the same tab. */
  interrupted?: boolean
  /** Deliver accumulated text before an approval, status change or interruption. */
  flushPendingText?: () => void
}

/**
 * A prompt as Claude Code takes it: plain text, or images followed by the text. Attached files
 * lead the text as `@"path"` mentions, which Claude Code reads itself, as with Claude.app.
 */
function userMessageContent(
  text: string,
  quotes: QuoteItem[],
  images: ImageAttachment[],
  files: FileAttachment[]
): SDKUserMessage['message']['content'] | null {
  const structuredText = withFileMentions(buildStructuredPromptText(text, quotes), files)
  if (images.length === 0) return structuredText || null
  return [
    ...images.map((img) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: img.mediaType, data: img.dataBase64 }
    })),
    ...(structuredText ? [{ type: 'text' as const, text: structuredText }] : [])
  ]
}

/** A permission rule as Claude Code's SDK passes it (`Bash` + `npm test *`). */
interface RuleValue {
  toolName: string
  ruleContent?: string
}

/** Which session Claude Code picks up for a turn, and from where (SDK `query` options). */
interface ResumeTarget {
  resume?: string
  /** Keep the conversation only up to and including this row (edit, rewind, fork). */
  resumeSessionAt?: string
  /** Continue in a new session; the resumed one stays untouched. */
  forkSession?: boolean
}

interface PendingPermissionResolver {
  runId: string
  req: PendingPermissionRequest
  /** What "allow for this session" adds (the same rules as `req.sessionAllowRules`). */
  sessionRules: RuleValue[]
  toolUseID: string
  resolve: (res: PermissionResult) => void
}

interface PendingQuestionResolver {
  runId: string
  req: PendingAskQuestionRequest
  originalInput: Record<string, unknown>
  toolUseID: string
  resolve: (res: PermissionResult) => void
}

/** What a tab's latest turn actually sent, used to decide how to retry it. */
interface LastPromptRecord {
  runId: string
  sessionId: string
  text: string
  imageCount: number
  fileCount: number
  isContinuation: boolean
}

const INTERRUPT_GRACE_MS = 3000
const STREAM_UPDATE_INTERVAL_MS = 80

function buildStructuredPromptText(text: string, quotes: QuoteItem[]): string {
  return buildQuotedPrompt(text, quotes)
}

function mapUiModeToSdkMode(mode: UiPermissionMode): PermissionMode {
  switch (mode) {
    case 'plan':
      return 'plan'
    case 'auto':
      // Claude Code's own auto mode, as in Claude.app: its safety check approves routine
      // actions and stops risky ones. The SDK's type predates it; the CLI accepts it.
      return 'auto' as PermissionMode
    case 'bypass':
      return 'bypassPermissions'
    case 'ask':
    default:
      return 'default'
  }
}

function mapSdkModeToUiMode(mode: string | undefined): UiPermissionMode | null {
  switch (mode) {
    case 'plan':
      return 'plan'
    case 'auto':
      return 'auto'
    case 'bypassPermissions':
      return 'bypass'
    case 'default':
      return 'ask'
    default:
      return null
  }
}

function sdkModeLabel(mode: string | undefined): string {
  const ui = mapSdkModeToUiMode(mode)
  return ui ? PERMISSION_MODE_LABELS[ui] : mode || '未知模式'
}

/**
 * Auto mode's safety check is Anthropic's service; a third-party endpoint (DeepSeek, GLM...)
 * cannot run it, and Claude Code would then refuse most actions.
 */
function isThirdPartyEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).hostname
    return host !== 'anthropic.com' && !host.endsWith('.anthropic.com')
  } catch {
    return true
  }
}

/** Why the turn is not running in the mode the user chose, when Claude Code fell back by itself. */
function fallbackNotice(chosen: UiPermissionMode, reported: string): string {
  const actual = sdkModeLabel(reported)
  if (chosen === 'auto') {
    return `这一轮用不了 Auto，Claude Code 改成了 ${actual}，所以会弹确认。常见原因：当前模型不支持 auto 模式（比如 Haiku）、账号套餐不支持，或者设置里关掉了。`
  }
  if (chosen === 'bypass') {
    return `这一轮用不了 Bypass（可能被设置禁止了），Claude Code 改成了 ${actual}。`
  }
  return `这一轮 Claude Code 没有按 ${PERMISSION_MODE_LABELS[chosen]} 运行，用的是 ${actual}。`
}

function ruleToString(rule: RuleValue): string {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName
}

/**
 * What "allow for this session" should add for this call: the rules Claude Code suggests
 * (`Bash(npm test *)`), else this exact command for Bash, else the tool itself (Write, an MCP
 * tool...). Never everything a tool can do when a narrower rule exists.
 */
function sessionRulesFor(
  toolName: string,
  input: Record<string, unknown>,
  suggestions: PermissionUpdate[] | undefined
): RuleValue[] {
  // Approving a plan or answering a question is never "for the whole session"
  if (toolName === 'ExitPlanMode' || toolName === 'AskUserQuestion') return []
  const suggested = (suggestions || []).flatMap((s) =>
    s.type === 'addRules' && s.behavior === 'allow' ? s.rules : []
  )
  if (suggested.length > 0) return suggested
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command.trim() : ''
    const usable = command && command.length <= 200 && !/[\n()]/.test(command)
    return usable ? [{ toolName, ruleContent: command }] : []
  }
  return [{ toolName }]
}

export class ClaudeSessionRunner {
  private activeRuns = new Map<string, ActiveRunHandle>()
  private pendingPermissions = new Map<string, PendingPermissionResolver>()
  private pendingQuestions = new Map<string, PendingQuestionResolver>()
  private lastPromptByTab = new Map<string, LastPromptRecord>()
  /** Chats already told they are open in Claude.app, with that Claude.app run's start time. */
  private remindedInClaudeApp = new Map<string, number>()
  /** The tools that let a chat work with other chats (see chatTools.ts). */
  private chatTools: ChatTools | null = null
  /** The chat each tab's last turn ran, kept after the turn ends. */
  private lastSessionByTab = new Map<string, string>()

  constructor(
    private readonly accountPool: AccountPoolManager,
    private readonly sessionIndex: SessionIndexService,
    private readonly gitService: GitService,
    private readonly emitEvent: (evt: StreamEventEnvelope) => void,
    private readonly onAccountsChanged: () => void,
    private readonly onSessionsChanged: () => void
  ) {}

  public isTabRunning(tabId: string): boolean {
    return this.activeRuns.has(tabId)
  }

  /** Every Claude turn from now on gets these tools. */
  public setChatTools(tools: ChatTools): void {
    this.chatTools = tools
  }

  /** The tab whose turn runs this chat now, or null. */
  public runningTabOf(sessionId: string): string | null {
    if (!sessionId) return null
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) return run.tabId
    }
    return null
  }

  /** The chat a tab's current or last turn ran; '' until Claude Code has started it. */
  public sessionOfTab(tabId: string): string {
    return this.activeRuns.get(tabId)?.sessionId || this.lastSessionByTab.get(tabId) || ''
  }

  /**
   * A message from another chat for this chat's running turn: Claude gets it with the next tool
   * result, or as the next turn right after this one. False when no turn of it runs here, or the
   * one that does is already finishing.
   */
  public pushToSession(sessionId: string, text: string): boolean {
    if (!sessionId) return false
    for (const run of this.activeRuns.values()) {
      if (run.sessionId !== sessionId || !run.input?.isOpen) continue
      return run.input.push({
        type: 'user',
        session_id: run.sessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content: text }
      })
    }
    return false
  }

  /** Sends an event tagged with the turn that produced it. */
  private emitFor(
    run: ActiveRunHandle,
    evt: Omit<StreamEventEnvelope, 'runId'>
  ): void {
    if (evt.kind !== 'message_upsert') run.flushPendingText?.()
    const tagged: StreamEventEnvelope = { ...evt, runId: run.runId }
    this.emitEvent(tagged)
  }

  /** True when a turn other than `except` is currently running in this session. */
  private isSessionBusyElsewhere(
    sessionId: string,
    except: ActiveRunHandle
  ): boolean {
    for (const handle of this.activeRuns.values()) {
      if (handle !== except && handle.sessionId === sessionId) return true
    }
    return false
  }

  public async interruptTab(tabId: string): Promise<boolean> {
    const handle = this.activeRuns.get(tabId)
    if (!handle) return false
    handle.flushPendingText?.()
    handle.interrupted = true
    // Detach first: whatever this turn does while shutting down must not touch a newer turn.
    this.activeRuns.delete(tabId)
    handle.input?.close()

    // Unblock this turn's pending approvals (a newer turn of the same tab keeps its own)
    for (const [id, p] of this.pendingPermissions.entries()) {
      if (p.runId === handle.runId) {
        p.resolve({
          behavior: 'deny',
          message: '用户手动中止了当前轮次',
          interrupt: true,
          toolUseID: p.toolUseID
        })
        this.pendingPermissions.delete(id)
      }
    }
    for (const [id, q] of this.pendingQuestions.entries()) {
      if (q.runId === handle.runId) {
        q.resolve({
          behavior: 'deny',
          message: '用户取消了问题回答',
          interrupt: true,
          toolUseID: q.toolUseID
        })
        this.pendingQuestions.delete(id)
      }
    }

    try {
      if (handle.sdkQuery) {
        // A stuck CLI must not block the next turn; abort below is the fallback
        await Promise.race([
          handle.sdkQuery.interrupt(),
          new Promise((r) => setTimeout(r, INTERRUPT_GRACE_MS))
        ])
      }
    } catch {
      // Fallback to abortController
    }
    handle.abortController.abort()
    if (handle.sessionId && !this.isSessionBusyElsewhere(handle.sessionId, handle)) {
      this.sessionIndex.setLiveSessionStatus(handle.sessionId, 'idle')
    }
    return true
  }

  /**
   * A message sent while the tab's turn is still running, handed to that turn's Claude Code: it
   * gives it to Claude with the next tool result, or runs it as the next turn right after, as in
   * Claude Code itself. False when that turn is already finishing (or another one runs now): the
   * caller then sends it as a new turn once this one is done.
   */
  public pushPrompt(payload: PushPromptPayload): boolean {
    const run = this.activeRuns.get(payload.tabId)
    if (!run?.input?.isOpen || run.runId !== payload.runId) return false
    const content = userMessageContent(
      payload.text,
      payload.quotes,
      payload.images,
      payload.files || []
    )
    if (!content) return false
    return run.input.push({
      type: 'user',
      session_id: run.sessionId,
      parent_tool_use_id: null,
      message: { role: 'user', content }
    })
  }

  /**
   * Re-running a failed turn: if its prompt already reached the transcript, sending it again
   * would make Claude see the same request twice and possibly redo finished work. In that
   * case send a short "continue" note instead.
   */
  private shouldContinueInsteadOfResend(payload: SendPromptPayload): boolean {
    const sessionId = payload.sessionId
    if (!payload.retry || !sessionId) return false

    const recorded = this.sessionIndex.findLastUserPrompt(sessionId)
    if (!recorded) return false
    const isRecorded = (text: string, imageCount: number, fileCount: number): boolean =>
      normalizePromptText(recorded.text) === normalizePromptText(text) &&
      recorded.imageCount === imageCount &&
      recorded.fileCount === fileCount

    // Every attempt is remembered, even one that never started, so this is the failed one
    const previous = this.lastPromptByTab.get(payload.tabId)
    const failed = previous && previous.sessionId === sessionId ? previous : null
    if (!failed) {
      // Retrying from history after a restart: judge by the transcript alone
      return (
        isAgentHubNote(recorded.text) ||
        isRecorded(payload.text, payload.images.length, payload.files.length)
      )
    }
    // A failed "continue" note only follows a prompt that was already recorded
    if (failed.isContinuation) return true
    return isRecorded(failed.text, failed.imageCount, failed.fileCount)
  }

  /**
   * Where Claude Code picks the session up for this turn: from its end, or, for an edit,
   * rewind or fork (`branchFrom`), from just before an earlier user message.
   */
  private async resumeTargetFor(
    payload: BranchingPromptPayload,
    sentAsContinuation: boolean
  ): Promise<ResumeTarget | { error: string }> {
    const plain: ResumeTarget = { resume: payload.sessionId || undefined }
    const branch = payload.branchFrom
    // A retry whose branched prompt is already recorded, or a fork that already has its own
    // session, simply continues: branching again would cut that turn off
    if (!branch || sentAsContinuation || (branch.fork && payload.sessionId)) return plain
    // Continue right after one message: the end of a branch the chat left, or a reply forked
    // into a new session (`fork`)
    if (branch.resumeAtUuid) {
      return {
        resume: branch.fromSessionId,
        resumeSessionAt: branch.resumeAtUuid,
        forkSession: branch.fork || undefined
      }
    }
    const point = await this.sessionIndex.findResumePointBefore(
      branch.fromSessionId,
      branch.beforeUserUuid
    )
    if (!point) {
      return {
        error:
          '在会话记录里找不到要回到的那条消息，可能记录已经变了。重新打开这个会话后再试。'
      }
    }
    // Nothing comes before it (the first message): this becomes a new session
    if (!point.resumeAt) return {}
    return {
      resume: branch.fromSessionId,
      resumeSessionAt: point.resumeAt,
      forkSession: branch.fork || undefined
    }
  }

  public resolvePermission(decision: PermissionDecisionInput): boolean {
    const pending = this.pendingPermissions.get(decision.requestId)
    if (!pending) return false
    this.pendingPermissions.delete(decision.requestId)

    if (decision.behavior === 'deny') {
      pending.resolve({
        behavior: 'deny',
        message: decision.message?.trim() || '用户拒绝了该工具操作，请调整方案。',
        interrupt: false,
        toolUseID: pending.toolUseID
      })
    } else {
      const updates: PermissionUpdate[] = []
      const sessionId = pending.req.sessionId
      if (decision.behavior === 'allow_session' && pending.sessionRules.length > 0) {
        // For this session only: the rest of this turn gets them now, later turns get them as
        // `allowedTools`. Nothing is written into the project's settings files.
        updates.push({
          type: 'addRules',
          rules: pending.sessionRules,
          behavior: 'allow',
          destination: 'session'
        })
        this.sessionIndex.addSessionAllowRules(sessionId, pending.sessionRules.map(ruleToString))
      }
      const run = this.findRun(pending.runId)
      if (decision.nextMode) {
        // Part of the approval, so approving a plan cannot race Claude Code leaving plan mode
        if (run) {
          const sdkMode = this.sdkModeForSwitch(run, decision.nextMode)
          updates.push({ type: 'setMode', mode: sdkMode, destination: 'session' })
          run.uiMode = decision.nextMode
          run.expectedSdkMode = sdkMode
        }
        if (sessionId) this.sessionIndex.setSessionPermissionMode(sessionId, decision.nextMode)
      }
      pending.resolve({
        behavior: 'allow',
        updatedInput: decision.updatedInput || pending.req.input,
        ...(updates.length > 0 ? { updatedPermissions: updates } : {}),
        toolUseID: pending.toolUseID
      })
    }

    if (pending.req.sessionId) {
      this.sessionIndex.setLiveSessionStatus(pending.req.sessionId, 'running')
    }
    return true
  }

  /**
   * The user switched a tab's mode: remember it for the session, and switch the tab's running
   * turn right away so the rest of it already follows the new mode.
   */
  public async setPermissionMode(
    input: SetPermissionModeInput
  ): Promise<SetPermissionModeResult> {
    const run = this.activeRuns.get(input.tabId)
    const sessionId = input.sessionId || run?.sessionId || ''
    if (sessionId) this.sessionIndex.setSessionPermissionMode(sessionId, input.mode)
    if (!run) return { appliedNow: false }
    if (run.uiMode === input.mode) return { appliedNow: true }
    const sdkMode = this.sdkModeForSwitch(run, input.mode)
    run.uiMode = input.mode
    run.expectedSdkMode = sdkMode
    try {
      await run.sdkQuery?.setPermissionMode(sdkMode)
      return { appliedNow: true }
    } catch {
      // The next turn starts in the new mode anyway
      return { appliedNow: false }
    }
  }

  private emitNotice(
    run: ActiveRunHandle,
    accountId: string,
    accountLabel: string,
    text: string
  ): void {
    this.emitFor(run, {
      tabId: run.tabId,
      sessionId: run.sessionId,
      accountId,
      accountLabel,
      kind: 'notice',
      noticeText: text
    })
  }

  /**
   * Claude.app keeps a chat it has open in memory and won't see turns written here until it
   * restarts; continuing there first would fork the chat. Says so once per chat and Claude.app run.
   */
  private remindIfOpenInClaudeApp(
    run: ActiveRunHandle,
    sessionId: string,
    accountId: string,
    accountLabel: string
  ): void {
    const startedAt = claudeAppStartedAt()
    if (!startedAt) return
    const reminded = this.remindedInClaudeApp.get(sessionId)
    // Start times read a few seconds apart differ slightly; a real restart is far apart
    if (reminded !== undefined && Math.abs(reminded - startedAt) < 60_000) return
    if (!this.sessionIndex.claudeAppOpenedSince(sessionId, startedAt)) return
    this.remindedInClaudeApp.set(sessionId, startedAt)
    this.emitNotice(
      run,
      accountId,
      accountLabel,
      '这个对话在 Claude.app 里也开着，那边看不到这里接下来的内容。回 Claude.app 继续之前，先把它完全退出再打开，不然对话会分叉。'
    )
  }

  /**
   * Claude Code reported the mode it runs in. Tells the user when that is not the mode they
   * chose (auto mode unavailable for this model, say), and follows Claude Code when it changed
   * the mode by itself (leaving plan mode).
   */
  private noteReportedMode(
    run: ActiveRunHandle,
    reported: string | undefined,
    accountId: string,
    accountLabel: string,
    atStart: boolean
  ): void {
    if (!reported) return
    const previous = run.actualSdkMode
    run.actualSdkMode = reported
    // AgentHub's own switches, or nothing changed
    if (reported === run.expectedSdkMode || reported === previous) return

    if (atStart) {
      run.expectedSdkMode = reported
      this.emitNotice(run, accountId, accountLabel, fallbackNotice(run.uiMode, reported))
      return
    }
    const ui = mapSdkModeToUiMode(reported)
    if (previous === 'plan' && ui) {
      run.uiMode = ui
      run.expectedSdkMode = reported
      if (run.sessionId) this.sessionIndex.setSessionPermissionMode(run.sessionId, ui)
      this.emitFor(run, {
        tabId: run.tabId,
        sessionId: run.sessionId,
        accountId,
        accountLabel,
        kind: 'permission_mode',
        permissionMode: ui
      })
      return
    }
    // Dropped out of auto after starting in it (it may check the model only after init)
    if (run.uiMode === 'auto' && reported !== 'auto') {
      run.expectedSdkMode = reported
      this.emitNotice(run, accountId, accountLabel, fallbackNotice('auto', reported))
    }
  }

  private findRun(runId: string): ActiveRunHandle | undefined {
    for (const run of this.activeRuns.values()) {
      if (run.runId === runId) return run
    }
    return undefined
  }

  /**
   * The Claude Code mode to switch a running turn to. Bypass needs a turn started with
   * `--allow-dangerously-skip-permissions`; otherwise the turn goes to default mode, where every
   * check reaches canUseTool, and that allows everything while the tab is in bypass.
   */
  private sdkModeForSwitch(run: ActiveRunHandle, mode: UiPermissionMode): PermissionMode {
    if (mode === 'bypass' && !run.launchedWithBypass) return 'default'
    return mapUiModeToSdkMode(mode)
  }

  public resolveAskQuestion(answerInput: AskQuestionAnswerInput): boolean {
    const pending = this.pendingQuestions.get(answerInput.requestId)
    if (!pending) return false
    this.pendingQuestions.delete(answerInput.requestId)

    if (answerInput.cancelled) {
      pending.resolve({
        behavior: 'deny',
        message: '用户跳过了此提问，请直接根据上下文自行判断或继续沟通。',
        interrupt: false,
        toolUseID: pending.toolUseID
      })
    } else {
      pending.resolve({
        behavior: 'allow',
        updatedInput: {
          ...pending.originalInput,
          answers: answerInput.answers
        },
        toolUseID: pending.toolUseID
      })
    }

    if (pending.req.sessionId) {
      this.sessionIndex.setLiveSessionStatus(pending.req.sessionId, 'running')
    }
    return true
  }

  /**
   * Executes or `--resume`s a Claude Code turn in the target session using the chosen Account Slot.
   * Supports seamless cross-account handoff on the exact same `sessionId`.
   */
  public async sendPrompt(
    received: SendPromptPayload
  ): Promise<SendPromptResult> {
    const requested: SendPromptPayload = { ...received, files: received.files || [] }
    // Interrupt previous run on same tab if still active
    if (this.activeRuns.has(requested.tabId)) {
      await this.interruptTab(requested.tabId)
    }
    const runId = requested.runId || randomUUID()

    // Retrying a failed turn whose prompt was already recorded: ask Claude to continue instead
    const sentAsContinuation = this.shouldContinueInsteadOfResend(requested)
    const payload: SendPromptPayload = sentAsContinuation
      ? {
          ...requested,
          text: continuationPrompt(requested.retry!.reason),
          quotes: [],
          images: [],
          files: []
        }
      : requested
    // Remember the attempt before anything can fail, so a retry knows what it is retrying
    this.lastPromptByTab.set(payload.tabId, {
      runId,
      sessionId: payload.sessionId || '',
      text: payload.text,
      imageCount: payload.images.length,
      fileCount: payload.files.length,
      isContinuation: sentAsContinuation
    })

    const binStatus = resolveClaudeBinary(this.accountPool.getCustomBinaryPath())
    if (!binStatus.found || !binStatus.binaryPath) {
      return {
        started: false,
        error:
          '未检测到本机 Claude Code 二进制可执行文件，请在账号设置中检查路径。'
      }
    }

    const account = this.accountPool.getAccountById(payload.accountId)
    if (!account) {
      return { started: false, error: '未找到所选账号槽位' }
    }

    // Never fall back to another folder: Claude would read and edit files in the wrong place
    if (payload.cwd && !existsSync(payload.cwd)) {
      return {
        started: false,
        error: `找不到这个会话的项目目录：${payload.cwd}。它可能被移动或删除了（比如 worktree 已经清理掉）。为了不在别的目录里改文件，这一轮没有开始。`
      }
    }

    const target = await this.resumeTargetFor(payload, sentAsContinuation)
    if ('error' in target) return { started: false, error: target.error }

    const extraEnv: Record<string, string> = {}
    const effectiveLabel = account.label

    // Optional Git Worktree creation when starting a brand-new isolated session
    let effectiveCwd = payload.cwd || homedir()
    if (!payload.sessionId && payload.useWorktree && payload.worktreeName) {
      const wt = await this.gitService.createWorktree({
        repoCwd: effectiveCwd,
        branchName: payload.worktreeName
      })
      if (!wt.ok || !wt.worktreePath) {
        return {
          started: false,
          error: `创建 Git Worktree 失败: ${wt.error || '未知错误'}`
        }
      }
      effectiveCwd = wt.worktreePath
    }

    this.accountPool.markAccountUsed(account.id)
    // A fork or a branch from the first message runs as a new session; its id comes from the CLI
    const currentSessionId = target.forkSession ? '' : target.resume || ''

    // An unknown mode (e.g. from an older window) runs as Ask rather than failing
    const uiMode: UiPermissionMode = isUiPermissionMode(payload.permissionMode)
      ? payload.permissionMode
      : FALLBACK_PERMISSION_MODE
    // Auto mode's safety check cannot run on a third-party endpoint: such a turn starts in Ask
    const autoBlockedByEndpoint =
      uiMode === 'auto' &&
      account.kind === 'api_endpoint' &&
      isThirdPartyEndpoint(account.baseUrl)

    if (currentSessionId) {
      this.sessionIndex.bindSessionToAccount(currentSessionId, account.id)
      this.sessionIndex.setSessionPermissionMode(currentSessionId, uiMode)
      this.sessionIndex.setLiveSessionStatus(currentSessionId, 'running')
    }

    const abortController = new AbortController()
    const runHandle: ActiveRunHandle = {
      runId,
      tabId: payload.tabId,
      sessionId: currentSessionId,
      accountId: account.id,
      abortController,
      uiMode,
      launchedWithBypass: uiMode === 'bypass',
      expectedSdkMode: autoBlockedByEndpoint ? 'default' : mapUiModeToSdkMode(uiMode)
    }
    this.activeRuns.set(payload.tabId, runHandle)
    this.chatTools?.noteTurnStarted(currentSessionId, payload.origin)

    // Launch async stream processing without blocking IPC caller
    this.executeSdkTurn(
      payload,
      effectiveCwd,
      binStatus.binaryPath,
      account.id,
      effectiveLabel,
      runHandle,
      extraEnv,
      target
    ).catch((err) => {
      this.emitFor(runHandle, {
        tabId: payload.tabId,
        sessionId: runHandle.sessionId,
        accountId: account.id,
        accountLabel: account.label,
        kind: 'error',
        status: 'error',
        errorText: err?.message || String(err)
      })
    })

    return { started: true, cwd: effectiveCwd, runId, sentAsContinuation }
  }

  private async executeSdkTurn(
    payload: SendPromptPayload,
    cwd: string,
    binaryPath: string,
    accountId: string,
    accountLabel: string,
    runHandle: ActiveRunHandle,
    extraEnv: Record<string, string> = {},
    target: ResumeTarget = { resume: payload.sessionId || undefined }
  ): Promise<void> {
    const env = {
      ...this.accountPool.buildAccountRuntimeEnv(accountId),
      ...extraEnv
    }
    const effort = isEffortLevel(payload.effort) ? payload.effort : DEFAULT_EFFORT
    // An inherited CLAUDE_CODE_EFFORT_LEVEL would silently override `--effort`
    delete env.CLAUDE_CODE_EFFORT_LEVEL
    env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1'
    const sdkPermMode = runHandle.expectedSdkMode as PermissionMode
    // Rules the user allowed for the whole session; a fork starts with its source's
    const sessionAllowRules = this.sessionIndex.getSessionAllowRules(target.resume || '')
    // The input stays open while the turn runs (canUseTool and hooks need a streamed input too),
    // so a message the user sends meanwhile reaches Claude: see pushPrompt
    const input = new PromptInput({
      type: 'user',
      session_id: payload.sessionId || '',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content:
          userMessageContent(payload.text, payload.quotes, payload.images, payload.files) ?? ''
      }
    })
    runHandle.input = input

    const canUseTool: CanUseTool = async (toolName, input, opts) => {
      const activeSid = runHandle.sessionId || payload.sessionId || ''

      // 1. Always intercept AskUserQuestion and render visual single/multi-select card!
      if (toolName === 'AskUserQuestion') {
        const rawQuestions = Array.isArray((input as any)?.questions)
          ? ((input as any).questions as AskQuestionItem[])
          : []
        const requestId = `ask_${randomUUID()}`
        const req: PendingAskQuestionRequest = {
          requestId,
          tabId: payload.tabId,
          sessionId: activeSid,
          questions: rawQuestions,
          createdAt: Date.now()
        }
        if (activeSid) {
          this.sessionIndex.setLiveSessionStatus(activeSid, 'waiting_question')
        }
        this.emitFor(runHandle, {
          tabId: payload.tabId,
          sessionId: activeSid,
          accountId,
          accountLabel,
          kind: 'ask_question',
          status: 'waiting_question',
          question: req
        })
        return new Promise<PermissionResult>((resolve) => {
          this.pendingQuestions.set(requestId, {
            runId: runHandle.runId,
            req,
            originalInput: input,
            toolUseID: opts.toolUseID,
            resolve
          })
          opts.signal.addEventListener(
            'abort',
            () => {
              if (this.pendingQuestions.has(requestId)) {
                this.pendingQuestions.delete(requestId)
                resolve({
                  behavior: 'deny',
                  message: '已取消',
                  interrupt: true,
                  toolUseID: opts.toolUseID
                })
              }
            },
            { once: true }
          )
        })
      }

      // 2. Bypass allows everything (rules the user allowed for the session never reach here:
      //    Claude Code applies them itself)
      if (runHandle.uiMode === 'bypass') {
        return {
          behavior: 'allow',
          updatedInput: input,
          toolUseID: opts.toolUseID
        }
      }

      // 3. Ask / Plan / Auto: Claude Code asks only when a person should decide (in Auto rarely,
      //    its safety check settles the rest), so show the Allow / Deny card
      const requestId = `perm_${randomUUID()}`
      const sessionRules = sessionRulesFor(toolName, input, opts.suggestions)
      const req: PendingPermissionRequest = {
        requestId,
        tabId: payload.tabId,
        sessionId: activeSid,
        toolName,
        input,
        decisionReason: opts.decisionReason,
        blockedPath: opts.blockedPath,
        sessionAllowRules:
          activeSid && sessionRules.length > 0 ? sessionRules.map(ruleToString) : undefined,
        createdAt: Date.now()
      }

      if (activeSid) {
        this.sessionIndex.setLiveSessionStatus(activeSid, 'waiting_permission')
      }
      this.emitFor(runHandle, {
        tabId: payload.tabId,
        sessionId: activeSid,
        accountId,
        accountLabel,
        kind: 'permission_request',
        status: 'waiting_permission',
        permission: req
      })

      return new Promise<PermissionResult>((resolve) => {
        this.pendingPermissions.set(requestId, {
          runId: runHandle.runId,
          req,
          sessionRules: req.sessionAllowRules ? sessionRules : [],
          toolUseID: opts.toolUseID,
          resolve
        })
        opts.signal.addEventListener(
          'abort',
          () => {
            if (this.pendingPermissions.has(requestId)) {
              this.pendingPermissions.delete(requestId)
              resolve({
                behavior: 'deny',
                message: '操作已中止',
                interrupt: true,
                toolUseID: opts.toolUseID
              })
            }
          },
          { once: true }
        )
      })
    }

    let stderrBuffer = ''
    const effectiveModel = payload.model?.trim() || undefined
    const sdk = await dynamicImportEsm('@anthropic-ai/claude-agent-sdk')
    const { query } = sdk
    // Tools to open, message and read other chats, and to hear back when they finish
    const chatServer = this.chatTools?.serverFor(sdk, {
      tabId: payload.tabId,
      sessionId: () => runHandle.sessionId || payload.sessionId || '',
      cwd,
      accountId,
      model: effectiveModel,
      effort,
      permissionMode: () => runHandle.uiMode
    })
    // Reading other chats needs no card, in any mode
    const allowRules = [...sessionAllowRules, ...(chatServer ? READ_ONLY_CHAT_TOOLS : [])]

    const sdkQuery = query({
      prompt: input.stream(),
      options: {
        abortController: runHandle.abortController,
        cwd,
        env,
        pathToClaudeCodeExecutable: binaryPath,
        resume: target.resume,
        ...(target.resumeSessionAt ? { resumeSessionAt: target.resumeSessionAt } : {}),
        ...(target.forkSession ? { forkSession: true } : {}),
        model: effectiveModel,
        extraArgs: { effort },
        permissionMode: sdkPermMode,
        // Only a turn started in bypass may skip checks inside Claude Code itself
        allowDangerouslySkipPermissions: runHandle.launchedWithBypass,
        ...(allowRules.length > 0 ? { allowedTools: allowRules } : {}),
        ...(chatServer ? { mcpServers: { [CHAT_TOOLS_SERVER]: chatServer } } : {}),
        canUseTool,
        enableFileCheckpointing: true,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          ...(chatServer ? { append: CHAT_TOOLS_PROMPT } : {})
        },
        tools: {
          type: 'preset',
          preset: 'claude_code'
        },
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (hookInput) => {
                  // Claude Code's SendMessage reaches only its own running peers: a message for
                  // another chat goes through AgentHub's send_message instead
                  if (
                    chatServer &&
                    hookInput.hook_event_name === 'PreToolUse' &&
                    hookInput.tool_name === 'SendMessage' &&
                    this.chatTools?.isChatRef((hookInput.tool_input as { to?: unknown } | undefined)?.to)
                  ) {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: SEND_MESSAGE_REDIRECT
                      }
                    }
                  }
                  // In Auto and Bypass, questions are answered here so AgentHub's card always
                  // shows (Claude Code may not ask canUseTool about them in these modes)
                  if (
                    (runHandle.uiMode === 'auto' || runHandle.uiMode === 'bypass') &&
                    hookInput.hook_event_name === 'PreToolUse' &&
                    hookInput.tool_name === 'AskUserQuestion'
                  ) {
                    const toolInput =
                      (hookInput.tool_input as Record<string, unknown>) || {}
                    const res = await canUseTool('AskUserQuestion', toolInput, {
                      signal: runHandle.abortController.signal,
                      toolUseID: hookInput.tool_use_id
                    })
                    return {
                      continue: true,
                      hookSpecificOutput:
                        res.behavior === 'allow'
                          ? {
                              hookEventName: 'PreToolUse' as const,
                              permissionDecision: 'allow' as const,
                              updatedInput: res.updatedInput
                            }
                          : {
                              // Skipped: settle it here, or Claude Code would ask a second time
                              hookEventName: 'PreToolUse' as const,
                              permissionDecision: 'deny' as const,
                              permissionDecisionReason: res.message
                            }
                    }
                  }
                  return { continue: true }
                }
              ]
            }
          ]
        },
        stderr: (chunk: string) => {
          stderrBuffer = (stderrBuffer + chunk).slice(-8000)
        }
      }
    })

    runHandle.sdkQuery = sdkQuery

    if (runHandle.uiMode === 'auto' && runHandle.expectedSdkMode !== 'auto') {
      this.emitNotice(
        runHandle,
        accountId,
        accountLabel,
        `「${accountLabel}」是第三方 API，用不了 Auto 的安全检查（这项检查由 Anthropic 提供），这一轮按 Ask 运行，所以会弹确认。`
      )
    }
    if (target.resume) this.remindIfOpenInClaudeApp(runHandle, target.resume, accountId, accountLabel)

    // Streaming assistant turn state accumulator
    let streamingTurnId = `stream_${randomUUID()}`
    let streamingBlocks: ChatContentBlock[] = []
    let streamingModel: string | undefined = effectiveModel
    // True when the SDK flagged the current assistant message as an error (auth, billing, rate limit...)
    let streamingIsError = false
    const blockByIndex = new Map<number, ChatContentBlock>()
    const jsonInputBufByIndex = new Map<number, string>()
    const toolBlocksById = new Map<
      string,
      Extract<ChatContentBlock, { type: 'tool_use' }>
    >()
    const thinkingStartedAt = new Map<number, number>()
    let rateLimitEmitted = false

    const emitRateLimitRelay = (reasonText: string, fullText = reasonText): void => {
      if (rateLimitEmitted) return
      rateLimitEmitted = true
      const resetAt = parseResetTime(fullText)
      this.accountPool.markAccountRateLimited(accountId, reasonText, resetAt)
      this.onAccountsChanged()

      const nextAccount = this.accountPool.pickNextRelayAccount(accountId)
      const alert: RateLimitAlert = {
        tabId: payload.tabId,
        sessionId: runHandle.sessionId,
        failedAccountId: accountId,
        failedAccountLabel: accountLabel,
        suggestedAccountId: nextAccount?.id || null,
        suggestedAccountLabel: nextAccount?.label || null,
        message: reasonText,
        resetAt,
        retryPayload: {
          ...payload,
          runId: undefined,
          retry: undefined,
          sessionId: runHandle.sessionId || payload.sessionId
        }
      }

      if (runHandle.sessionId) {
        this.sessionIndex.setLiveSessionStatus(
          runHandle.sessionId,
          'rate_limited'
        )
      }

      this.emitFor(runHandle, {
        tabId: payload.tabId,
        sessionId: runHandle.sessionId,
        accountId,
        accountLabel,
        kind: 'rate_limit',
        status: 'rate_limited',
        rateLimit: alert
      })
    }

    const bindDiscoveredSession = (sid: string): void => {
      if (!sid) return
      if (runHandle.sessionId !== sid) {
        runHandle.flushPendingText?.()
        runHandle.sessionId = sid
        this.lastSessionByTab.set(payload.tabId, sid)
        const attempt = this.lastPromptByTab.get(payload.tabId)
        if (attempt?.runId === runHandle.runId) attempt.sessionId = sid
        this.sessionIndex.bindSessionToAccount(sid, accountId)
        this.sessionIndex.setSessionPermissionMode(sid, runHandle.uiMode)
        // A fork keeps what the user allowed in the session it came from
        this.sessionIndex.addSessionAllowRules(sid, sessionAllowRules)
        this.sessionIndex.setLiveSessionStatus(sid, 'running')
        this.emitFor(runHandle, {
          tabId: payload.tabId,
          sessionId: sid,
          accountId,
          accountLabel,
          kind: 'session_init',
          status: 'running'
        })
      }
    }

    let partialTimer: NodeJS.Timeout | null = null
    let nextPartialAt = 0
    // message_stop, the next message_start and iterator cleanup can all finalize one message.
    let finalAlreadySent = false
    const pushStreamingUpsert = (isFinal = false): void => {
      if (partialTimer) {
        clearTimeout(partialTimer)
        partialTimer = null
      }
      if (streamingBlocks.length === 0 || (isFinal && finalAlreadySent)) return
      finalAlreadySent = isFinal
      nextPartialAt = performance.now() + STREAM_UPDATE_INTERVAL_MS
      const turn: ChatTurnMessage = {
        id: streamingTurnId,
        role: 'assistant',
        timestamp: Date.now(),
        model: streamingModel,
        accountId,
        accountLabel,
        blocks: streamingBlocks.map((b) => ({ ...b })),
        isStreaming: !isFinal,
        isError: streamingIsError || undefined
      }
      this.emitFor(runHandle, {
        tabId: payload.tabId,
        sessionId: runHandle.sessionId,
        accountId,
        accountLabel,
        kind: 'message_upsert',
        message: turn
      })
    }

    // Text and thinking arrive a few characters at a time. Copy the accumulated blocks only
    // when sending them. A block boundary or final message sends the latest content immediately.
    const schedulePartial = (): void => {
      finalAlreadySent = false
      if (runHandle.interrupted) return
      const remaining = nextPartialAt - performance.now()
      if (remaining <= 0) pushStreamingUpsert()
      else if (!partialTimer) partialTimer = setTimeout(pushStreamingUpsert, remaining)
    }
    runHandle.flushPendingText = () => {
      if (partialTimer) pushStreamingUpsert()
    }

    try {
      for await (const msg of sdkQuery) {
        input.observe(msg)
        this.handleSdkMessage(
          msg,
          payload,
          accountId,
          accountLabel,
          runHandle,
          bindDiscoveredSession,
          emitRateLimitRelay,
          {
            getTurnId: () => streamingTurnId,
            resetTurn: (newId: string, model?: string) => {
              finalAlreadySent = false
              streamingTurnId = newId
              streamingBlocks = []
              blockByIndex.clear()
              jsonInputBufByIndex.clear()
              thinkingStartedAt.clear()
              streamingIsError = false
              if (model) streamingModel = model
            },
            markTurnError: () => {
              streamingIsError = true
            },
            getBlocks: () => streamingBlocks,
            blockByIndex,
            jsonInputBufByIndex,
            toolBlocksById,
            thinkingStartedAt,
            setModel: (m: string) => {
              if (streamingModel !== m) finalAlreadySent = false
              streamingModel = m
            },
            pushStreamingUpsert,
            schedulePartial
          }
        )
      }
    } catch (err: any) {
      if (!runHandle.abortController.signal.aborted) {
        const combinedErr = `${err?.message || String(err)}\n${stderrBuffer}`.trim()
        // Only the end of stderr: earlier output is unrelated to why the turn stopped
        const rl = detectRateLimitText(
          `${err?.message || String(err)}\n${stderrBuffer.slice(-2000)}`
        )
        if (rl.isRateLimit) {
          emitRateLimitRelay(
            combinedErr.split('\n')[0] || '当前账号触发额度上限',
            combinedErr
          )
        } else {
          runHandle.failed = true
          this.emitFor(runHandle, {
            tabId: payload.tabId,
            sessionId: runHandle.sessionId,
            accountId,
            accountLabel,
            kind: 'error',
            status: 'error',
            errorText: combinedErr.slice(0, 1000)
          })
        }
      }
    } finally {
      input.close()
      pushStreamingUpsert(true)
      runHandle.flushPendingText = undefined
      // A newer turn may already own this tab (retry / relay / interrupt + resend); leave it alone
      if (this.activeRuns.get(payload.tabId) === runHandle) {
        this.activeRuns.delete(payload.tabId)
      }
      if (
        runHandle.sessionId &&
        !rateLimitEmitted &&
        !this.isSessionBusyElsewhere(runHandle.sessionId, runHandle)
      ) {
        this.sessionIndex.setLiveSessionStatus(runHandle.sessionId, 'idle')
      }
      this.sessionIndex.rebuildIndex()
      this.onSessionsChanged()

      this.emitFor(runHandle, {
        tabId: payload.tabId,
        sessionId: runHandle.sessionId,
        accountId,
        accountLabel,
        kind: 'turn_complete',
        status: rateLimitEmitted ? 'rate_limited' : 'idle'
      })

      // Tell the chats that started this one or messaged it (out of quota, the relay goes on)
      const ended: TurnEnd = rateLimitEmitted
        ? 'rate_limited'
        : runHandle.interrupted || runHandle.abortController.signal.aborted
          ? 'stopped'
          : runHandle.failed
            ? 'error'
            : 'idle'
      this.chatTools?.onTurnEnded({
        sessionId: runHandle.sessionId,
        tabId: payload.tabId,
        accountId,
        status: ended
      })

      // List the chat in Claude.app too (it shows after Claude.app's next start)
      const finishedSessionId = runHandle.sessionId
      if (finishedSessionId) {
        setImmediate(() =>
          this.sessionIndex.syncChatToClaudeApp(finishedSessionId, {
            model: streamingModel,
            effort,
            permissionMode: runHandle.uiMode
          })
        )
      }
    }
  }

  private handleSdkMessage(
    msg: SDKMessage,
    payload: SendPromptPayload,
    accountId: string,
    accountLabel: string,
    runHandle: ActiveRunHandle,
    bindDiscoveredSession: (sid: string) => void,
    emitRateLimitRelay: (reason: string) => void,
    ctx: {
      getTurnId: () => string
      resetTurn: (newId: string, model?: string) => void
      markTurnError: () => void
      getBlocks: () => ChatContentBlock[]
      blockByIndex: Map<number, ChatContentBlock>
      jsonInputBufByIndex: Map<number, string>
      toolBlocksById: Map<string, Extract<ChatContentBlock, { type: 'tool_use' }>>
      thinkingStartedAt: Map<number, number>
      setModel: (m: string) => void
      pushStreamingUpsert: (isFinal?: boolean) => void
      schedulePartial: () => void
    }
  ): void {
    if ('session_id' in msg && typeof msg.session_id === 'string') {
      bindDiscoveredSession(msg.session_id)
    }

    // Claude Code reports the account's quota windows whenever they change (the SDK's types
    // predate this message): keep them for the account cards and the account menu
    if ((msg as { type: string }).type === 'rate_limit_event') {
      const info = (msg as { rate_limit_info?: unknown }).rate_limit_info
      if (this.accountPool.noteClaudeQuota(accountId, info)) this.onAccountsChanged()
      return
    }

    if (msg.type === 'system' && msg.subtype === 'init') {
      if (msg.model) ctx.setModel(msg.model)
      this.noteReportedMode(runHandle, msg.permissionMode, accountId, accountLabel, true)
      return
    }

    if (msg.type === 'system' && msg.subtype === 'status') {
      // Claude Code reports mode changes here too (the SDK's type predates the field)
      const reported = (msg as { permissionMode?: unknown }).permissionMode
      if (typeof reported === 'string') {
        this.noteReportedMode(runHandle, reported, accountId, accountLabel, false)
      }
    }

    if (msg.type === 'stream_event') {
      const ev: any = msg.event
      if (!ev || typeof ev !== 'object') return

      if (ev.type === 'message_start') {
        const apiId = ev.message?.id || `stream_${randomUUID()}`
        const m = ev.message?.model
        if (ctx.getBlocks().length > 0 && ctx.getTurnId() !== apiId) {
          ctx.pushStreamingUpsert(true)
        }
        if (ctx.getTurnId() !== apiId) {
          ctx.resetTurn(apiId, m)
        }
        return
      }

      if (ev.type === 'content_block_start' && typeof ev.index === 'number') {
        const cb = ev.content_block
        if (cb?.type === 'thinking') {
          const blk: ChatContentBlock = {
            type: 'thinking',
            thinking: cb.thinking || ''
          }
          ctx.thinkingStartedAt.set(ev.index, Date.now())
          ctx.blockByIndex.set(ev.index, blk)
          ctx.getBlocks().push(blk)
          ctx.pushStreamingUpsert(false)
        } else if (cb?.type === 'text') {
          const blk: ChatContentBlock = {
            type: 'text',
            text: cb.text || ''
          }
          ctx.blockByIndex.set(ev.index, blk)
          ctx.getBlocks().push(blk)
          ctx.pushStreamingUpsert(false)
        } else if (cb?.type === 'tool_use') {
          const blk: Extract<ChatContentBlock, { type: 'tool_use' }> = {
            type: 'tool_use',
            id: String(cb.id || `tool_${ev.index}`),
            name: String(cb.name || 'Tool'),
            input: cb.input && typeof cb.input === 'object' ? cb.input : {},
            status: 'running',
            parentToolUseId: msg.parent_tool_use_id
          }
          ctx.blockByIndex.set(ev.index, blk)
          ctx.toolBlocksById.set(blk.id, blk)
          ctx.jsonInputBufByIndex.set(ev.index, '')
          ctx.getBlocks().push(blk)
          ctx.pushStreamingUpsert(false)
        }
        return
      }

      if (ev.type === 'content_block_delta' && typeof ev.index === 'number') {
        const blk = ctx.blockByIndex.get(ev.index)
        const delta = ev.delta
        if (!blk || !delta) return

        if (delta.type === 'thinking_delta' && blk.type === 'thinking') {
          blk.thinking += delta.thinking || ''
          const started = ctx.thinkingStartedAt.get(ev.index)
          if (started) blk.durationMs = Date.now() - started
          ctx.schedulePartial()
        } else if (delta.type === 'text_delta' && blk.type === 'text') {
          blk.text += delta.text || ''
          ctx.schedulePartial()
        } else if (
          delta.type === 'input_json_delta' &&
          blk.type === 'tool_use'
        ) {
          const nextBuf =
            (ctx.jsonInputBufByIndex.get(ev.index) || '') +
            (delta.partial_json || '')
          ctx.jsonInputBufByIndex.set(ev.index, nextBuf)
          try {
            blk.input = JSON.parse(nextBuf)
            ctx.pushStreamingUpsert(false)
          } catch {
            // Wait for complete JSON
          }
        }
        return
      }

      if (ev.type === 'message_stop') {
        ctx.pushStreamingUpsert(true)
      }
      return
    }

    if (msg.type === 'assistant') {
      // Check explicit SDK rate_limit error flag
      if (msg.error === 'rate_limit') {
        const errText =
          (Array.isArray(msg.message?.content)
            ? msg.message.content
                .map((c: any) => (c?.type === 'text' ? c.text : ''))
                .join(' ')
            : '') || '当前订阅账号额度已耗尽 (Rate Limit)'
        emitRateLimitRelay(errText)
      }

      const contentArr = msg.message?.content
      if (Array.isArray(contentArr)) {
        // Hydrate full assistant message if stream_event didn't already populate blocks
        const apiId = msg.message?.id || msg.uuid
        if (ctx.getTurnId() !== apiId && ctx.getBlocks().length > 0) {
          ctx.pushStreamingUpsert(true)
          ctx.resetTurn(apiId, msg.message?.model)
        } else if (ctx.getBlocks().length === 0) {
          ctx.resetTurn(apiId, msg.message?.model)
        }

        if (ctx.getBlocks().length === 0) {
          for (const c of contentArr as any[]) {
            if (c?.type === 'thinking' && c.thinking) {
              ctx.getBlocks().push({ type: 'thinking', thinking: c.thinking })
            } else if (c?.type === 'text' && c.text) {
              const rl = detectRateLimitText(c.text)
              if (rl.isRateLimit && msg.error) {
                emitRateLimitRelay(c.text)
              }
              ctx.getBlocks().push({ type: 'text', text: c.text })
            } else if (c?.type === 'tool_use') {
              const tb: Extract<ChatContentBlock, { type: 'tool_use' }> = {
                type: 'tool_use',
                id: String(c.id),
                name: String(c.name),
                input: c.input || {},
                status: 'running',
                parentToolUseId: msg.parent_tool_use_id
              }
              ctx.toolBlocksById.set(tb.id, tb)
              ctx.getBlocks().push(tb)
            }
          }
        } else {
          // Ensure tool_use final parsed inputs are synced
          for (const c of contentArr as any[]) {
            if (c?.type === 'tool_use' && c.id) {
              const existing = ctx.toolBlocksById.get(String(c.id))
              if (existing && c.input) {
                existing.input = c.input
              }
            }
          }
        }
        // Errors like "Not logged in · Please run /login" arrive as assistant text; flag them so the UI shows an error, not a reply.
        if (msg.error) ctx.markTurnError()
        ctx.pushStreamingUpsert(false)
      }
      return
    }

    if (msg.type === 'user') {
      // Tool execution results returning from Claude Code
      const content = msg.message?.content
      if (Array.isArray(content)) {
        let updatedAny = false
        for (const part of content as any[]) {
          if (part?.type === 'tool_result' && part.tool_use_id) {
            const tb = ctx.toolBlocksById.get(String(part.tool_use_id))
            if (tb) {
              const txt =
                typeof part.content === 'string'
                  ? part.content
                  : Array.isArray(part.content)
                    ? part.content
                        .map((x: any) => (typeof x?.text === 'string' ? x.text : ''))
                        .filter(Boolean)
                        .join('\n')
                    : JSON.stringify(part.content ?? '')
              tb.resultText = txt.slice(0, 16000)
              tb.isError = Boolean(part.is_error)
              tb.status = part.is_error ? 'error' : 'done'
              updatedAny = true
            }
          }
        }
        if (updatedAny) {
          ctx.pushStreamingUpsert(false)
        }
      }
      return
    }

    if (msg.type === 'result') {
      if (msg.is_error) {
        const errCombined =
          'errors' in msg && Array.isArray(msg.errors)
            ? msg.errors.join('; ')
            : 'result' in msg
              ? msg.result
              : '执行过程中发生错误'
        const rl = detectRateLimitText(errCombined)
        if (rl.isRateLimit) {
          emitRateLimitRelay(errCombined)
        } else if (errCombined) {
          runHandle.failed = true
          this.emitFor(runHandle, {
            tabId: payload.tabId,
            sessionId: runHandle.sessionId,
            accountId,
            accountLabel,
            kind: 'error',
            status: 'error',
            errorText: errCombined,
            costUsd: msg.total_cost_usd,
            durationMs: msg.duration_ms
          })
        }
      }
    }
  }
}
