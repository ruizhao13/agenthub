import { execFileSync, spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import type {
  ChatTurnMessage,
  EffortLevel,
  QuoteItem,
  RateLimitAlert,
  SendPromptPayload,
  SendPromptResult,
  StreamEventEnvelope,
  VendorModelOption
} from '@shared/types'
import { continuationPrompt, isAgentHubNote, normalizePromptText } from '@shared/relay'
import { buildQuotedPrompt } from '@shared/quotes'
import { filePathsNote } from '@shared/attachments'
import {
  ALL_EFFORTS,
  clampEffort,
  closestModel,
  defaultVendorModel,
  GEMINI_DEFAULT_MODEL,
  geminiModelId,
  modelBase,
  modelFamily,
  splitGeminiModelId,
  VENDOR_LABEL,
  vendorModelLabel
} from '@shared/vendors'
import type { CodexQuotaService } from './codexQuota'
import type { GitService } from './gitService'
import type { SessionIndexService } from './sessionIndex'
import type { VendorAccountsManager } from './vendorAccounts'
import type { VendorSessionRecord, VendorSessionStore } from './vendorSessions'
import {
  agyErrorFromStderr,
  CodexStreamParser,
  codexQuotaInfo,
  GeminiStreamParser,
  geminiQuotaInfo,
  type StreamParser
} from './vendorStreams'

interface ActiveRun {
  runId: string
  tabId: string
  sessionId: string
  accountId: string
  accountLabel: string
  child: ChildProcess | null
  aborted: boolean
}

/** Time a stopped turn gets to exit by itself before it is killed. */
const INTERRUPT_GRACE_MS = 3000
/** Streamed text is redrawn at most this often. */
const UPSERT_INTERVAL_MS = 80

function buildPromptText(text: string, quotes: QuoteItem[]): string {
  return buildQuotedPrompt(text, quotes)
}

function titleFrom(text: string): string {
  const firstLine = text.replace(/\s+/g, ' ').trim().slice(0, 64)
  return firstLine || '新对话'
}

/** Every process started under `rootPid`, found through parent ids (deepest last). */
function descendantPids(rootPid: number): number[] {
  let table = ''
  try {
    table = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 3000 })
  } catch {
    return []
  }
  const children = new Map<number, number[]>()
  for (const line of table.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!pid || !Number.isFinite(ppid)) continue
    const list = children.get(ppid) || []
    list.push(pid)
    children.set(ppid, list)
  }
  const out: number[] = []
  const queue = [rootPid]
  while (queue.length > 0) {
    for (const pid of children.get(queue.shift()!) || []) {
      out.push(pid)
      queue.push(pid)
    }
  }
  return out
}

/**
 * Ends a CLI and everything it started. agy runs each command in a process group of its
 * own (still its child), so killing agy's group alone would leave e.g. a dev server running.
 */
function stopProcessGroup(child: ChildProcess | null, immediately = false): void {
  const running = (): boolean => child?.exitCode === null && child?.signalCode === null
  if (!child?.pid || !running()) return
  // Collected before anything dies: orphans lose their link to the CLI
  const helpers = descendantPids(child.pid)
  const signal = (sig: NodeJS.Signals): void => {
    for (const pid of helpers) {
      try {
        process.kill(pid, sig)
      } catch {
        // Already gone
      }
    }
    try {
      process.kill(-child.pid!, sig)
    } catch {
      try {
        child.kill(sig)
      } catch {
        // Already gone
      }
    }
  }
  if (immediately) {
    signal('SIGKILL')
    return
  }
  signal('SIGINT')
  setTimeout(() => signal('SIGKILL'), INTERRUPT_GRACE_MS).unref()
}

/**
 * Runs Gemini (Antigravity CLI `agy`) and Codex (`codex exec`) turns for AgentHub's tabs,
 * reporting through the same events the Claude runner uses, so the chat, the account relay
 * card and the sidebar work unchanged. Each turn is one CLI run that continues the chat's
 * agy conversation or Codex thread.
 */
export class VendorSessionRunner {
  private active = new Map<string, ActiveRun>()
  /** Background quota checks: a Codex turn waits for its account's, and asks for one after. */
  private codexQuota: CodexQuotaService | null = null

  constructor(
    private readonly accounts: VendorAccountsManager,
    private readonly store: VendorSessionStore,
    private readonly sessionIndex: SessionIndexService,
    private readonly git: GitService,
    private readonly emitEvent: (evt: StreamEventEnvelope) => void,
    private readonly onAccountsChanged: () => void,
    private readonly onSessionsChanged: () => void
  ) {}

  isTabRunning(tabId: string): boolean {
    return this.active.has(tabId)
  }

  isAccountBusy(accountId: string): boolean {
    for (const run of this.active.values()) if (run.accountId === accountId) return true
    return false
  }

  setCodexQuota(service: CodexQuotaService): void {
    this.codexQuota = service
  }

  /** On quit: the CLIs run in their own process groups, so they would outlive the app. */
  killAll(): void {
    for (const run of this.active.values()) {
      run.aborted = true
      stopProcessGroup(run.child, true)
    }
    this.active.clear()
  }

  private emit(
    run: ActiveRun,
    evt: Omit<StreamEventEnvelope, 'tabId' | 'runId' | 'sessionId' | 'accountId' | 'accountLabel'>
  ): void {
    this.emitEvent({
      tabId: run.tabId,
      runId: run.runId,
      sessionId: run.sessionId,
      accountId: run.accountId,
      accountLabel: run.accountLabel,
      ...evt
    })
  }

  private isSessionBusyElsewhere(sessionId: string, except: ActiveRun): boolean {
    for (const run of this.active.values()) {
      if (run !== except && run.sessionId === sessionId) return true
    }
    return false
  }

  async interruptTab(tabId: string): Promise<boolean> {
    const run = this.active.get(tabId)
    if (!run) return false
    this.active.delete(tabId)
    run.aborted = true
    stopProcessGroup(run.child)
    if (!this.isSessionBusyElsewhere(run.sessionId, run)) {
      this.sessionIndex.setLiveSessionStatus(run.sessionId, 'idle')
    }
    return true
  }

  /**
   * Retrying a failed turn whose prompt the chat already holds would show the agent the
   * same request twice; ask it to continue instead (as the Claude runner does).
   */
  private shouldContinueInsteadOfResend(
    payload: SendPromptPayload,
    record: VendorSessionRecord | null
  ): boolean {
    if (!payload.retry || !record) return false
    const lastUser = [...record.messages]
      .reverse()
      .find((m) => m.role === 'user' || (m.role === 'system' && m.id.endsWith('_continue')))
    if (!lastUser) return false
    // The agent never saw it (e.g. the CLI refused the model): send it again as it was
    if (lastUser.id === record.undeliveredUserId) return false
    if (lastUser.role === 'system') return true
    const text = lastUser.blocks
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
    const images = lastUser.blocks.filter((b) => b.type === 'image').length
    return (
      isAgentHubNote(text) ||
      (normalizePromptText(text) === normalizePromptText(payload.text) &&
        images === payload.images.length &&
        (lastUser.files?.length ?? 0) === payload.files.length)
    )
  }

  async sendPrompt(received: SendPromptPayload): Promise<SendPromptResult> {
    const requested: SendPromptPayload = { ...received, files: received.files || [] }
    if (this.active.has(requested.tabId)) await this.interruptTab(requested.tabId)
    const runId = requested.runId || randomUUID()

    const rt = this.accounts.runtime(requested.accountId)
    if (!rt.ok) return { started: false, error: rt.error }
    const account = this.accounts.get(requested.accountId)!
    const vendor = rt.vendor

    let record = requested.sessionId ? this.store.get(requested.sessionId) : null
    if (requested.sessionId && !record) {
      return {
        started: false,
        error: `这个会话不是 ${VENDOR_LABEL[vendor]} 会话，不能用「${account.label}」接着跑。请换回原来那家的账号，或新建一个 ${VENDOR_LABEL[vendor]} 对话。`
      }
    }
    if (record && record.vendor !== vendor) {
      return {
        started: false,
        error: `这个会话是 ${VENDOR_LABEL[record.vendor]} 的，不能直接换成 ${VENDOR_LABEL[vendor]} 账号接着跑。`
      }
    }

    const requestedCwd = record?.cwd || requested.cwd
    // Never fall back to another folder: the agent would read and edit files in the wrong place
    if (requestedCwd && !existsSync(requestedCwd)) {
      return {
        started: false,
        error: `找不到这个会话的项目目录：${requestedCwd}。它可能被移动或删除了（比如 worktree 已经清理掉）。为了不在别的目录里改文件，这一轮没有开始。`
      }
    }
    let cwd = requestedCwd || homedir()
    if (!record && requested.useWorktree && requested.worktreeName) {
      const wt = await this.git.createWorktree({ repoCwd: cwd, branchName: requested.worktreeName })
      if (!wt.ok || !wt.worktreePath) {
        return { started: false, error: `创建 Git Worktree 失败: ${wt.error || '未知错误'}` }
      }
      cwd = wt.worktreePath
    }

    const sentAsContinuation = this.shouldContinueInsteadOfResend(requested, record)
    const payload: SendPromptPayload = sentAsContinuation
      ? {
          ...requested,
          text: continuationPrompt(requested.retry!.reason),
          quotes: [],
          images: [],
          files: []
        }
      : requested

    const now = Date.now()
    if (record && requested.retry && !sentAsContinuation && record.undeliveredUserId) {
      // Sending again a message the agent never saw: replace that attempt and its error
      const idx = record.messages.findIndex((m) => m.id === record!.undeliveredUserId)
      if (idx >= 0) record.messages.splice(idx)
    }
    if (!record) {
      record = {
        sessionId: `${vendor}-${randomUUID()}`,
        vendor,
        nativeId: null,
        cwd,
        title:
          titleFrom(payload.text) !== '新对话'
            ? titleFrom(payload.text)
            : payload.images.length
              ? '图片'
              : payload.files[0]?.name || '新对话',
        model: payload.model,
        accountId: account.id,
        createdAt: now,
        updatedAt: now,
        messages: []
      }
    }
    record.messages.push(
      sentAsContinuation
        ? {
            id: `${runId}_continue`,
            role: 'system',
            timestamp: now,
            blocks: [
              {
                type: 'text',
                text:
                  requested.retry?.reason === 'rate_limit'
                    ? `额度用完，已让 ${VENDOR_LABEL[vendor]} 从中断的地方继续`
                    : `出错后重试，已让 ${VENDOR_LABEL[vendor]} 从中断的地方继续`
              }
            ]
          }
        : {
            id: `${runId}_user`,
            role: 'user',
            timestamp: now,
            accountId: account.id,
            accountLabel: account.label,
            quotes: payload.quotes.length > 0 ? payload.quotes : undefined,
            files: payload.files.length > 0 ? payload.files : undefined,
            blocks: [
              ...payload.images.map((img) => ({
                type: 'image' as const,
                mediaType: img.mediaType,
                data: img.dataBase64
              })),
              ...(payload.text.trim() ? [{ type: 'text' as const, text: payload.text.trim() }] : [])
            ]
          }
    )
    const userMessageId = sentAsContinuation ? `${runId}_continue` : `${runId}_user`
    record.undeliveredUserId = null
    record.updatedAt = now
    record.accountId = account.id
    record.model = payload.model || record.model
    this.store.save(record)

    this.accounts.markUsed(account.id)
    this.sessionIndex.bindSessionToAccount(record.sessionId, account.id)
    this.sessionIndex.setLiveSessionStatus(record.sessionId, 'running')

    const run: ActiveRun = {
      runId,
      tabId: payload.tabId,
      sessionId: record.sessionId,
      accountId: account.id,
      accountLabel: account.label,
      child: null,
      aborted: false
    }
    this.active.set(payload.tabId, run)
    this.emit(run, { kind: 'session_init', status: 'running' })
    this.sessionIndex.rebuildIndex()
    this.onSessionsChanged()

    this.execute(run, record, payload, rt.binary, rt.env, rt.extraArgs, vendor, cwd, userMessageId).catch((err) => {
      this.emit(run, { kind: 'error', status: 'error', errorText: err?.message || String(err) })
      this.finishRun(run, false)
    })

    return { started: true, cwd, runId, sentAsContinuation }
  }

  /**
   * `modelValue` is a model the account has (or, when its list is unknown, what was asked
   * for); `option` carries its effort levels when known.
   */
  private buildArgs(
    vendor: 'gemini' | 'codex',
    payload: SendPromptPayload,
    extraArgs: string[],
    resumeId: string | null,
    imagePaths: string[],
    modelValue: string,
    option: VendorModelOption | null
  ): { args: string[]; model: string } {
    const effort: EffortLevel =
      payload.effort && ALL_EFFORTS.includes(payload.effort) ? payload.effort : 'high'

    if (vendor === 'gemini') {
      const requested = modelValue || GEMINI_DEFAULT_MODEL
      const { base, effort: inName } = splitGeminiModelId(requested)
      const model = option
        ? geminiModelId(option.value, effort, option.efforts)
        : inName
          ? requested
          : base
      const args = [
        '--output-format',
        'stream-json',
        '--input-format',
        'text',
        '--model',
        model,
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
        ...extraArgs
      ]
      if (resumeId) args.push('--conversation', resumeId)
      return { args, model }
    }

    const model = modelValue
    const level = option && option.efforts.length > 0 ? clampEffort(effort, option.efforts) : effort
    const sandbox =
      payload.permissionMode === 'plan'
        ? ['--sandbox', 'read-only']
        : ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true']
    const args = ['exec', '--json', '--skip-git-repo-check', ...sandbox, ...extraArgs]
    if (model) args.push('--model', model)
    if (level) args.push('-c', `model_reasoning_effort="${level}"`)
    if (resumeId) args.push('resume', resumeId)
    for (const p of imagePaths) args.push('--image', p)
    args.push('--', '-')
    return { args, model }
  }

  private async execute(
    run: ActiveRun,
    record: VendorSessionRecord,
    payload: SendPromptPayload,
    binary: string,
    env: Record<string, string>,
    extraArgs: string[],
    vendor: 'gemini' | 'codex',
    cwd: string,
    userMessageId: string
  ): Promise<void> {
    const label = VENDOR_LABEL[vendor]
    const startedAt = Date.now()
    const resumeId = record.nativeId

    // Accounts differ in what they can use; never hand the CLI a model this account lacks
    const options = await this.accounts.ensureModels(run.accountId)
    if (run.aborted) {
      record.undeliveredUserId = userMessageId
      this.store.save(record)
      this.finishRun(run, false)
      return
    }
    // A Codex account's first start indexes the shared history; that happens in a background
    // check that is never stopped half-way, not in this turn, which the user may stop
    if (vendor === 'codex' && this.codexQuota) {
      await this.codexQuota.prepareForTurn(run.accountId, (note) =>
        this.emit(run, { kind: 'notice', noticeText: note })
      )
      if (run.aborted) {
        record.undeliveredUserId = userMessageId
        this.store.save(record)
        this.finishRun(run, false)
        return
      }
    }
    const catalog = this.accounts.getModelCatalog()
    const fallbackDefault = defaultVendorModel(vendor, catalog, run.accountId)
    const wanted = modelBase(vendor, payload.model?.trim() || '') || fallbackDefault
    let option: VendorModelOption | null = options?.find((m) => m.value === wanted) || null
    let modelFallback: { from: string; to: string } | undefined
    if (!option && options && options.length > 0) {
      option = closestModel(vendor, wanted, options, fallbackDefault)
      if (option) {
        modelFallback = { from: payload.model || wanted, to: option.value }
        const note: ChatTurnMessage = {
          id: `${run.runId}_model`,
          role: 'system',
          timestamp: Date.now(),
          blocks: [
            {
              type: 'text',
              text: `「${run.accountLabel}」没有 ${vendorModelLabel(vendor, wanted, catalog)}，这一轮改用 ${option.label}`
            }
          ]
        }
        record.messages.push(note)
        this.store.save(record)
        this.emit(run, { kind: 'message_upsert', message: note })
      }
    }
    const modelValue = option?.value || wanted
    const family = modelFamily(vendor, modelValue)

    let tempDir: string | null = null
    const imagePaths: string[] = []
    if (payload.images.length > 0) {
      tempDir = mkdtempSync(join(tmpdir(), 'agenthub-img-'))
      payload.images.forEach((img, i) => {
        const ext = img.mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
        const p = join(tempDir!, `image-${i + 1}.${ext}`)
        writeFileSync(p, Buffer.from(img.dataBase64, 'base64'))
        imagePaths.push(p)
      })
    }

    let prompt = buildPromptText(payload.text, payload.quotes)
    if (vendor === 'gemini' && imagePaths.length > 0) {
      // agy has no image option in print mode: point it at the files instead
      prompt += `\n\n（附带了 ${imagePaths.length} 张图片，请打开查看：\n${imagePaths.join('\n')}）`
    }
    // Neither CLI takes other files: the agent opens them by path with its own tools
    if (payload.files.length > 0) prompt += `\n\n${filePathsNote(payload.files)}`

    const { args, model } = this.buildArgs(
      vendor,
      payload,
      extraArgs,
      resumeId,
      imagePaths,
      modelValue,
      option
    )
    const parser: StreamParser =
      vendor === 'gemini' ? new GeminiStreamParser(`${run.runId}_tool`) : new CodexStreamParser()
    const assistantId = `${run.runId}_assistant`

    const assistantMessage = (final: boolean): ChatTurnMessage => ({
      id: assistantId,
      role: 'assistant',
      timestamp: startedAt,
      model: parser.model || model,
      accountId: run.accountId,
      accountLabel: run.accountLabel,
      blocks: parser.blocks.map((b) => ({ ...b })),
      isStreaming: !final
    })

    let lastUpsertAt = 0
    let upsertTimer: NodeJS.Timeout | null = null
    const pushUpsert = (): void => {
      lastUpsertAt = Date.now()
      if (parser.blocks.length > 0) {
        this.emit(run, { kind: 'message_upsert', message: assistantMessage(false) })
      }
    }
    const scheduleUpsert = (): void => {
      if (Date.now() - lastUpsertAt >= UPSERT_INTERVAL_MS) pushUpsert()
      else if (!upsertTimer) {
        upsertTimer = setTimeout(() => {
          upsertTimer = null
          pushUpsert()
        }, UPSERT_INTERVAL_MS)
      }
    }

    let savedNativeId = record.nativeId
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true
    })
    run.child = child
    child.stdin?.on('error', () => {})
    child.stdin?.end(prompt)

    let stdoutRest = ''
    let stderr = ''
    child.stdout?.on('data', (buf: Buffer) => {
      const text = stdoutRest + buf.toString('utf8')
      const lines = text.split('\n')
      stdoutRest = lines.pop() || ''
      let changed = false
      for (const line of lines) changed = parser.feed(line) || changed
      // Remember the conversation as soon as it is known, so an interrupted turn can resume
      if (parser.nativeId && parser.nativeId !== savedNativeId) {
        savedNativeId = parser.nativeId
        record.nativeId = parser.nativeId
        this.store.save(record)
      }
      if (changed) scheduleUpsert()
    })
    child.stderr?.on('data', (buf: Buffer) => {
      stderr = (stderr + buf.toString('utf8')).slice(-12000)
    })

    const exit = await new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
      child.on('error', (err) => resolve({ code: null, spawnError: err.message }))
      child.on('close', (code) => resolve({ code }))
    })
    if (upsertTimer) clearTimeout(upsertTimer)
    if (stdoutRest) parser.feed(stdoutRest)
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })

    const aborted = run.aborted
    const agyError = vendor === 'gemini' ? agyErrorFromStderr(stderr) : null
    let errorText = parser.error
    if (!errorText && !aborted && (exit.spawnError || exit.code !== 0)) {
      const tail = stderr.trim().split('\n').slice(-6).join('\n')
      errorText = exit.spawnError || agyError || tail || `${label} 异常退出（退出码 ${exit.code ?? '无'}）`
    }
    const quotaSource = [parser.error, agyError, stderr.slice(-3000)].filter(Boolean).join('\n')
    const modelRefused = Boolean(errorText) && !aborted && isModelUnavailableText(errorText || '')
    const quota =
      errorText && !aborted && !modelRefused
        ? vendor === 'gemini'
          ? geminiQuotaInfo(quotaSource)
          : codexQuotaInfo(quotaSource)
        : { isLimit: false, resetAt: null }
    if (modelRefused) {
      // Say plainly what to do; the window offers this account's models to pick from
      errorText = `「${run.accountLabel}」用不了 ${vendorModelLabel(vendor, model, catalog)}，请换一个模型再发。\n${errorText}`
      // Its list was wrong or out of date: ask again
      if (vendor === 'gemini') void this.accounts.fetchGeminiModels(run.accountId)
    }
    // No conversation was started, so the agent never saw the message: a retry sends it again
    record.undeliveredUserId = (errorText || aborted) && !parser.nativeId ? userMessageId : null

    // agy only warns when it cannot find the conversation, then starts a new one
    const geminiLost = vendor === 'gemini' && Boolean(resumeId) && Boolean(parser.nativeId) && parser.nativeId !== resumeId
    const codexLost =
      vendor === 'codex' &&
      Boolean(resumeId) &&
      Boolean(errorText) &&
      /no (?:saved )?(?:session|thread|rollout)|not found|找不到/i.test(errorText || '')
    if (parser.nativeId) record.nativeId = parser.nativeId
    if (codexLost) record.nativeId = null

    if (geminiLost || codexLost) {
      record.messages.push({
        id: `${run.runId}_lost`,
        role: 'system',
        timestamp: Date.now(),
        blocks: [
          {
            type: 'text',
            text: geminiLost
              ? `${label} 在本机找不到原来的对话了，这一轮是在新对话里跑的，之前的内容没有带过去。`
              : `${label} 找不到原来的对话了，下一条消息会开一个新对话（之前的内容不会带过去）。`
          }
        ]
      })
    }

    if (aborted) {
      for (const b of parser.blocks) {
        if (b.type === 'tool_use' && b.status === 'running') {
          b.status = 'denied'
          b.resultText = b.resultText || '已中止'
        }
      }
    }

    if (parser.blocks.length > 0) {
      record.messages.push({ ...assistantMessage(true), isStreaming: undefined })
    }
    if (errorText && !aborted) {
      record.messages.push({
        id: `${run.runId}_error`,
        role: 'assistant',
        timestamp: Date.now(),
        model,
        accountId: run.accountId,
        accountLabel: run.accountLabel,
        blocks: [{ type: 'text', text: errorText }],
        isError: true,
        isRateLimit: quota.isLimit || undefined
      })
    }
    record.updatedAt = Date.now()
    this.store.save(record)

    if (parser.blocks.length > 0) {
      this.emit(run, { kind: 'message_upsert', message: assistantMessage(true) })
    }

    if (quota.isLimit) {
      // Only this model family: the account's other models (e.g. Claude in agy) may still run
      this.accounts.markRateLimited(run.accountId, family, errorText || '额度用完', quota.resetAt)
      this.onAccountsChanged()
      const next = this.accounts.pickNextRelayAccount(run.accountId, family)
      const alert: RateLimitAlert = {
        tabId: run.tabId,
        sessionId: run.sessionId,
        failedAccountId: run.accountId,
        failedAccountLabel: run.accountLabel,
        suggestedAccountId: next?.id || null,
        suggestedAccountLabel: next?.label || null,
        message: errorText || `${label} 额度用完`,
        resetAt: quota.resetAt,
        retryPayload: {
          ...payload,
          runId: undefined,
          retry: undefined,
          sessionId: run.sessionId
        }
      }
      this.sessionIndex.setLiveSessionStatus(run.sessionId, 'rate_limited')
      this.emit(run, { kind: 'rate_limit', status: 'rate_limited', rateLimit: alert })
    } else if (errorText && !aborted) {
      this.emit(run, { kind: 'error', status: 'error', errorText: errorText.slice(0, 1000) })
    }

    this.finishRun(run, quota.isLimit, modelFallback)
  }

  private finishRun(
    run: ActiveRun,
    rateLimited: boolean,
    modelFallback?: { from: string; to: string }
  ): void {
    if (this.active.get(run.tabId) === run) this.active.delete(run.tabId)
    // The turn used some quota: read the account's numbers again shortly
    if (this.accounts.vendorOf(run.accountId) === 'codex') this.codexQuota?.afterTurn(run.accountId)
    if (!rateLimited && !this.isSessionBusyElsewhere(run.sessionId, run)) {
      this.sessionIndex.setLiveSessionStatus(run.sessionId, 'idle')
    }
    this.sessionIndex.rebuildIndex()
    this.onSessionsChanged()
    // Also after a stop, so the tab reloads the saved part; a newer turn of the same tab
    // carries another runId and the window ignores this one then
    this.emit(run, {
      kind: 'turn_complete',
      status: rateLimited ? 'rate_limited' : 'idle',
      modelFallback
    })
  }
}

/** The CLI refused the model itself (not a quota or network problem). */
export function isModelUnavailableText(text: string): boolean {
  return /invalid model selection|model \S+ is not recognized|model[^\n]{0,80}(?:not found|does not exist|not supported|unsupported|not available)|do(?:es)? not have access to (?:the )?model/i.test(
    text
  )
}

