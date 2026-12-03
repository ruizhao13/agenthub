export type AccountKind =
  | 'subscription'
  | 'api_endpoint'
  | 'oauth_token'
  /** A Gemini (Antigravity CLI `agy`) login kept in its own folder. */
  | 'gemini_home'
  /** A Codex CLI login kept in its own CODEX_HOME (or the user's own `~/.codex`). */
  | 'codex_home'

/** Which coding agent runs a chat. Accounts and sessions without one are Claude. */
export type AgentVendor = 'claude' | 'gemini' | 'codex'

/**
 * How much Claude may do without asking. `auto` is Claude Code's own auto mode, the same one
 * Claude.app uses (a safety check approves routine actions and stops risky ones); `bypass`
 * skips every check.
 */
export type UiPermissionMode = 'plan' | 'ask' | 'auto' | 'bypass'

/**
 * How hard the model thinks before answering: Claude Code's `--effort` levels, plus Codex's
 * `ultra` (Codex only; Claude Code rejects it, see `isEffortLevel`).
 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

/** One quota window of an account, such as its 5-hour or its weekly allowance. */
export interface QuotaWindow {
  /** Share of this window's allowance already used, 0-100. */
  usedPercent: number
  /** How long the window is, in minutes (300 = 5 hours, 10080 = a week); null if not said. */
  windowMinutes: number | null
  /** When the window starts over (ms since epoch), if known. */
  resetsAt: number | null
}

/** What the last background check said about an account's quota (Codex accounts). */
export interface AccountQuota {
  /** When the numbers below were read (0 if never). */
  checkedAt: number
  /** Only the windows the plan has: ChatGPT Pro, for one, has a weekly window and no 5-hour one. */
  windows: QuotaWindow[]
  /** The plan, as the service names it (`plus`, `pro`, ...). */
  plan?: string | null
  /** The service says the account can't be used right now. */
  limitReached?: boolean
  /** The last check failed: why, and when. The numbers above are from the check before. */
  error?: string | null
  failedAt?: number | null
  /** When a check last saw the login renewed. */
  renewedAt?: number | null
  /** First use in this account's folder: codex is indexing the shared history (about a minute). */
  preparing?: boolean
}

export interface AccountProfile {
  id: string
  label: string
  kind: AccountKind
  /** Codex: the last background quota check, kept across restarts. */
  quota?: AccountQuota | null
  /** Missing means Claude. */
  vendor?: AgentVendor
  /**
   * Gemini/Codex: quota is per model family inside an account (agy counts Gemini and Claude
   * models apart), so limits are kept per family: family -> when it comes back.
   */
  rateLimitedFamilies?: Record<string, number>
  color: string
  configDir: string
  isDefaultHome?: boolean
  // Subscription account metadata (synced from `claude auth status --json`)
  loggedIn: boolean
  email?: string
  subscriptionType?: string
  orgName?: string
  authMethod?: string
  // Lightweight Anthropic-compatible endpoint metadata (DeepSeek, GLM, etc.)
  baseUrl?: string
  hasToken?: boolean
  maskedToken?: string
  defaultModel?: string
  smallFastModel?: string
  // Quota / Rate limit tracking
  rateLimitedUntil?: number | null
  lastRateLimitMessage?: string | null
  lastUsedAt?: number
  symlinksHealthy: boolean
  createdAt: number
  // Imported long-lived token (`claude setup-token` OAuth token or Anthropic API key)
  tokenMode?: 'oauth' | 'api_key'
}

export interface ImportTokenAccountInput {
  label: string
  token: string
}

export interface ImportTokenResult {
  imported: AccountProfile[]
  skipped: Array<{ source: string; reason: string }>
}

export interface CreateSubscriptionAccountInput {
  label: string
  emailHint?: string
  color?: string
}

export interface SaveApiEndpointAccountInput {
  id?: string
  label: string
  baseUrl: string
  apiToken?: string
  defaultModel?: string
  smallFastModel?: string
  color?: string
}

export type SessionRunStatus =
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'waiting_question'
  | 'rate_limited'
  | 'error'

export interface SessionSummary {
  sessionId: string
  /** Missing means a Claude Code session. */
  vendor?: AgentVendor
  desktopLocalId?: string
  parentDesktopLocalId?: string
  isSideSession?: boolean
  originDesktopAccountUuid?: string
  projectSlug: string
  cwd: string
  projectName: string
  title: string
  previousTitles?: string[]
  createdAt: number
  updatedAt: number
  model?: string
  isWorktree?: boolean
  gitBranch?: string
  boundAccountId?: string | null
  boundAccountLabel?: string | null
  boundAccountColor?: string | null
  /** The permission mode this session last ran in, restored when it is opened again. */
  permissionMode?: UiPermissionMode
  status: SessionRunStatus
  snapshotCount: number
  messageCount?: number
  /** Archived in Claude.app; hidden from the sidebar unless the user asks to see archived ones. */
  isArchived?: boolean
}

export interface ProjectGroup {
  cwd: string
  projectName: string
  isGitRepo: boolean
  sessions: SessionSummary[]
  latestUpdatedAt: number
}

export type QuoteSourceType =
  | 'assistant_message'
  | 'user_message'
  | 'teammate_message'
  | 'tool_output'
  | 'git_diff'

export interface QuoteItem {
  id: string
  sourceType: QuoteSourceType
  sourceLabel: string
  filePath?: string
  lineRange?: string
  text: string
  /** What the user says about this passage, sent right after it. */
  comment?: string
}

export interface ImageAttachment {
  id: string
  name: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  dataBase64: string
}

/**
 * A file or folder attached by its path on this Mac, as Claude.app does: Claude gets an
 * `@"path"` mention that Claude Code reads itself before the turn; Gemini and Codex get the
 * path to open. See shared/attachments.ts.
 */
export interface FileAttachment {
  id: string
  name: string
  path: string
  isDirectory?: boolean
}

/** One item from the attach dialog: a picture read for sending inline, or a file by its path. */
export type PickedAttachment =
  | { kind: 'image'; image: ImageAttachment }
  | { kind: 'file'; file: FileAttachment }

export interface SnapshotTrackedFile {
  relPath: string
  absPath: string
  backupFileName: string | null
  version: number
  backupTime?: string
}

export interface FileSnapshotPoint {
  messageId: string
  sessionId: string
  timestamp: number
  files: SnapshotTrackedFile[]
}

export type ChatContentBlock =
  | {
      type: 'text'
      text: string
    }
  | {
      type: 'thinking'
      thinking: string
      durationMs?: number
    }
  | {
      type: 'image'
      mediaType: string
      data: string
    }
  | {
      type: 'tool_use'
      id: string
      name: string
      input: Record<string, unknown>
      status?: 'running' | 'done' | 'error' | 'denied'
      resultText?: string
      isError?: boolean
      parentToolUseId?: string | null
    }

export interface ChatTurnMessage {
  id: string
  uuid?: string
  /** Assistant messages span several transcript rows: the last one, where a fork after it resumes. */
  lastUuid?: string
  role: 'user' | 'assistant' | 'system'
  timestamp: number
  model?: string
  accountId?: string
  accountLabel?: string
  blocks: ChatContentBlock[]
  quotes?: QuoteItem[]
  /** Files and folders attached to a user message (by path). */
  files?: FileAttachment[]
  snapshot?: FileSnapshotPoint | null
  isStreaming?: boolean
  isError?: boolean
  isRateLimit?: boolean
  /** Shown only in this window (e.g. "switched account"); never part of the saved transcript. */
  localOnly?: boolean
  /** On a note: the chat forked here because two apps continued it from the same point. */
  fork?: ForkInfo
  /**
   * Sent while Claude was working. 'claude': handed to the running turn, Claude sees it at its
   * next step; 'later': the turn was already ending, so it goes out once the turn is done.
   */
  queued?: 'claude' | 'later'
}

/** A message for a turn that is still running (see the runner's pushPrompt). */
export interface PushPromptPayload {
  tabId: string
  /** The turn it was sent into; a newer or finished turn does not take it. */
  runId: string | null
  text: string
  quotes: QuoteItem[]
  images: ImageAttachment[]
  files: FileAttachment[]
}

/**
 * Claude.app and AgentHub both continued a chat from the same point (one of them hadn't seen the
 * other's newer turns), so its transcript has two branches. The newest is shown; this is the other.
 */
export interface ForkInfo {
  /** Which app wrote the branch that is not shown: 'Claude.app' or 'AgentHub'. */
  hiddenBy: string
  /** Which app the shown branch comes from. */
  shownBy: string
  /** The branch not shown, oldest first. */
  hiddenMessages: ChatTurnMessage[]
  /** That branch's last message, where Claude Code can pick it up again. */
  resumeAtUuid: string
}

export interface SessionDetailPayload {
  summary: SessionSummary
  messages: ChatTurnMessage[]
  snapshots: FileSnapshotPoint[]
}

export interface SendPromptPayload {
  tabId: string
  sessionId?: string | null
  cwd: string
  accountId: string
  model: string
  /** Passed to Claude Code as `--effort`; the runner uses DEFAULT_EFFORT when missing. */
  effort?: EffortLevel
  permissionMode: UiPermissionMode
  text: string
  quotes: QuoteItem[]
  images: ImageAttachment[]
  files: FileAttachment[]
  useWorktree?: boolean
  worktreeName?: string
  /** Chosen by the renderer so it can ignore late events from an earlier turn of the same tab. */
  runId?: string
  /**
   * Set when re-running a failed turn. If the failed prompt already reached the transcript,
   * the runner asks Claude to continue instead of sending the same prompt twice.
   */
  retry?: { reason: RetryReason }
  /** Sent by another chat or as AgentHub's note about one, not typed by the user. */
  origin?: 'agent'
}

/**
 * A chat asked, through AgentHub's chat tools, for a turn in another chat, a new chat, or another
 * chat's mode. The window does it as if the user had, in a tab it opens in the background.
 */
export interface AgentRequest {
  requestId: string
  kind: 'message' | 'start' | 'mode'
  /** The chat to run or change ('message', 'mode'). */
  sessionId?: string
  cwd: string
  /** The message to send ('message', 'start'). */
  text?: string
  /** A new chat's title ('start'). */
  title?: string
  /** The asking chat's account: a tab opened for the request runs on it. */
  accountId: string
  model?: string
  effort?: EffortLevel
  permissionMode?: UiPermissionMode
}

export interface AgentRequestResult {
  requestId: string
  ok: boolean
  error?: string
  /** The tab that runs it. */
  tabId?: string
}

export type RetryReason = 'rate_limit' | 'error'

export interface SendPromptResult {
  started: boolean
  error?: string
  cwd?: string
  runId?: string
  /** True when the runner sent a "please continue" note instead of repeating the prompt. */
  sentAsContinuation?: boolean
}

export interface PendingPermissionRequest {
  requestId: string
  tabId: string
  sessionId: string
  toolName: string
  input: Record<string, unknown>
  decisionReason?: string
  blockedPath?: string
  /**
   * Permission rules "allow for this session" would add, e.g. `Bash(npm test *)`, or just the
   * tool name when Claude Code suggests no narrower rule. Missing when it makes no sense.
   */
  sessionAllowRules?: string[]
  createdAt: number
}

export interface PermissionDecisionInput {
  requestId: string
  behavior: 'allow' | 'allow_session' | 'deny'
  message?: string
  updatedInput?: Record<string, unknown>
  /**
   * Approve and switch the running turn (and the session) to this mode at the same time:
   * "allow and switch to Auto", or approving a plan.
   */
  nextMode?: UiPermissionMode
}

export interface SetPermissionModeInput {
  tabId: string
  sessionId?: string | null
  mode: UiPermissionMode
}

export interface SetPermissionModeResult {
  /** The tab's running turn switched right away (false when nothing was running). */
  appliedNow: boolean
}

export interface AskQuestionOption {
  label: string
  description?: string
}

export interface AskQuestionItem {
  question: string
  header?: string
  options: AskQuestionOption[]
  multiSelect?: boolean
}

export interface PendingAskQuestionRequest {
  requestId: string
  tabId: string
  sessionId: string
  questions: AskQuestionItem[]
  createdAt: number
}

export interface AskQuestionAnswerInput {
  requestId: string
  answers: Record<string, string>
  cancelled?: boolean
}

export interface RateLimitAlert {
  tabId: string
  sessionId: string
  failedAccountId: string
  failedAccountLabel: string
  suggestedAccountId: string | null
  suggestedAccountLabel: string | null
  message: string
  resetAt?: number | null
  retryPayload?: SendPromptPayload
}

export interface StreamEventEnvelope {
  tabId: string
  /** Which turn of the tab produced the event (see SendPromptPayload.runId). */
  runId?: string
  sessionId: string
  accountId: string
  accountLabel: string
  kind:
    | 'session_init'
    | 'message_upsert'
    | 'turn_complete'
    | 'status_change'
    | 'permission_request'
    | 'ask_question'
    | 'rate_limit'
    | 'snapshot_update'
    | 'error'
    /** Claude Code changed the mode by itself (e.g. after a plan was approved). */
    | 'permission_mode'
    /** A one-line note for the conversation, shown only in this window. */
    | 'notice'
  status?: SessionRunStatus
  message?: ChatTurnMessage
  permissionMode?: UiPermissionMode
  noticeText?: string
  permission?: PendingPermissionRequest
  question?: PendingAskQuestionRequest
  rateLimit?: RateLimitAlert
  snapshot?: FileSnapshotPoint
  errorText?: string
  costUsd?: number
  durationMs?: number
  /** Gemini/Codex: the account lacked the tab's model, so the turn ran on `to` instead. */
  modelFallback?: { from: string; to: string }
}

export interface AgentTeammate {
  name: string
  agentId: string
  agentType: string
  model?: string
  color?: string
  status: 'active' | 'idle'
  cwd?: string
}

export interface TeammateMessage {
  id: string
  teamName: string
  from: string
  to: string
  text: string
  summary?: string
  timestamp: number
  color?: string
}

export interface AgentTeamTask {
  id: string
  teamName: string
  subject: string
  description?: string
  status: 'pending' | 'in_progress' | 'completed'
  owner?: string
  blockedBy?: string[]
  activeForm?: string
  updatedAt?: number
}

export interface AgentTeamSnapshot {
  teamName: string
  description?: string
  leadSessionId?: string
  updatedAt: number
  members: AgentTeammate[]
  messages: TeammateMessage[]
  tasks: AgentTeamTask[]
}

export interface GitDiffLine {
  type: 'context' | 'add' | 'del' | 'hunk'
  oldLine?: number
  newLine?: number
  content: string
}

export interface GitFileDiff {
  filePath: string
  status: 'M' | 'A' | 'D' | 'U' | 'R'
  additions: number
  deletions: number
  lines: GitDiffLine[]
  /** The change is too long to show; `lines` is empty on purpose. */
  linesOmitted?: boolean
}

export interface GitStatusSummary {
  isGitRepo: boolean
  branch: string
  isWorktree: boolean
  cwd: string
  files: GitFileDiff[]
  totalAdditions: number
  totalDeletions: number
  /** Changed files left out of `files` because there were too many to send. */
  omittedFileCount?: number
}

export interface WorktreeCreateInput {
  repoCwd: string
  branchName: string
  baseRef?: string
}

export interface WorktreeInfo {
  path: string
  branch: string
  head: string
  isMain: boolean
}

export interface ClaudeBinaryStatus {
  found: boolean
  binaryPath: string | null
  version: string | null
  source: 'custom' | 'cli_path' | 'desktop_bundle' | 'missing'
  checkedCandidates: string[]
}

export interface EnvironmentOverview {
  claude: ClaudeBinaryStatus
  claudeHomeDir: string
  desktopSessionsDir: string
  appDataDir: string
  platform: string
}

export interface DesktopBridgeAccountTarget {
  accountUuid: string
  orgUuid: string
  dirPath: string
  sessionCount: number
}

export interface DesktopBridgeStatus {
  installed: boolean
  running: boolean
  enabled: boolean
  pid?: number
  lastSyncAt?: number
  syncCount?: number
  canonicalSessionCount: number
  backupDir?: string
  accountTargets: DesktopBridgeAccountTarget[]
}

/** One model a Gemini or Codex chat can use, with the effort levels it accepts. */
export interface VendorModelOption {
  /** What the CLI is given: a Codex slug, or a Gemini model without its effort suffix. */
  value: string
  label: string
  desc?: string
  /** Lowest first; empty when the model has no effort choice. */
  efforts: EffortLevel[]
  /** Gemini only: the model is reached through the Gemini subscription but made by another company. */
  viaGemini?: boolean
}

export interface VendorModelCatalog {
  /** Built-in Gemini list, used only until agy has said what an account can use. */
  gemini: VendorModelOption[]
  /** What the user's own `~/.codex` lists. */
  codex: VendorModelOption[]
  /** What each Gemini/Codex account can use, by account id (accounts differ). */
  byAccount?: Record<string, VendorModelOption[]>
  /** Codex's own default model and effort from `~/.codex/config.toml`, if set. */
  codexDefaultModel?: string
  codexDefaultEffort?: EffortLevel
}

export interface VendorLoginResult {
  accountId: string
  ok: boolean
  /** Progress, not the end: e.g. the sign-in link is ready (`url`). */
  pending?: boolean
  url?: string
  email?: string
  error?: string
}
