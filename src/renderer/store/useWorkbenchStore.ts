import type { BranchPoint, BranchingPromptPayload } from '@shared/branching'
import { create } from 'zustand'
import type {
  AccountProfile,
  AgentRequest,
  AgentRequestResult,
  AgentTeamSnapshot,
  AgentVendor,
  ChatTurnMessage,
  EffortLevel,
  EnvironmentOverview,
  FileAttachment,
  FileSnapshotPoint,
  GitStatusSummary,
  ImageAttachment,
  PendingAskQuestionRequest,
  PendingPermissionRequest,
  ProjectGroup,
  QuoteItem,
  RateLimitAlert,
  SessionRunStatus,
  SessionSummary,
  StreamEventEnvelope,
  UiPermissionMode,
  VendorModelCatalog
} from '@shared/types'
import { DEFAULT_EFFORT } from '@shared/effort'
import {
  canBeDefaultMode,
  FALLBACK_PERMISSION_MODE,
  isUiPermissionMode
} from '@shared/permissionMode'
import {
  closestModel,
  defaultVendorModel,
  modelBase,
  VENDOR_LABEL,
  vendorModelLabel,
  vendorOf
} from '@shared/vendors'

export interface WorkbenchTab {
  id: string
  sessionId: string | null
  /** Loaded for another chat's request, without a visible tab until opened by the user. */
  background: boolean
  /** Which agent runs this chat; a chat keeps it once it has a session. */
  vendor: AgentVendor
  projectSlug: string
  cwd: string
  title: string
  accountId: string
  model: string
  /** Sent as `--effort` with this tab's turns; takes effect from the next message. */
  effort: EffortLevel
  permissionMode: UiPermissionMode
  useWorktree: boolean
  worktreeName: string
  messages: ChatTurnMessage[]
  snapshots: FileSnapshotPoint[]
  status: SessionRunStatus
  draftText: string
  quotes: QuoteItem[]
  images: ImageAttachment[]
  /** Files and folders attached to the draft, by path. */
  files: FileAttachment[]
  pendingPermissions: PendingPermissionRequest[]
  pendingQuestions: PendingAskQuestionRequest[]
  rateLimitAlert: RateLimitAlert | null
  errorBanner: string | null
  isLoadingHistory?: boolean
  /** The turn this tab is waiting on; events from older turns are ignored. */
  activeRunId: string | null
  /** Automatic account switches since the user last sent a message (caps relay loops). */
  autoRelayCount: number
  /**
   * Set by "rewind conversation" and on a fork tab: the next message continues the session
   * from just before that user message instead of from its end (a fork: in a new session).
   */
  branchFrom?: PendingBranch | null
  /** Branch point of the last message sent, so retrying it branches the same way. */
  lastBranchFrom?: BranchPoint | null
  /** The last mode note shown (e.g. "auto unavailable"), so it is not repeated every turn. */
  modeNotice?: string | null
  /** The user pressed stop: messages sent meanwhile that Claude didn't get go back to the composer. */
  stopRequested?: boolean
}

/** What a message sent while Claude was working carried, to send or restore it later. */
interface QueuedContent {
  text: string
  quotes: QuoteItem[]
  images: ImageAttachment[]
  files: FileAttachment[]
}

/** A pending "continue from just before this message", with a short label for the notice. */
export type PendingBranch = BranchPoint & {
  label: string
  /** The text a rewind put into the empty composer, cleared again if the rewind is undone. */
  filledDraft?: string
}

interface WorkbenchState {
  initialized: boolean
  theme: 'light' | 'dark'
  sidebarCollapsed: boolean
  sidebarSearch: string
  envOverview: EnvironmentOverview | null
  accounts: AccountProfile[]
  projectGroups: ProjectGroup[]
  agentTeams: AgentTeamSnapshot[]
  /** Models Gemini and Codex chats can pick (null until loaded). */
  vendorModels: VendorModelCatalog | null

  tabs: WorkbenchTab[]
  activeTabId: string
  splitTabId: string | null
  focusedPaneTabId: string

  rightDrawerOpen: boolean
  rightDrawerTab: 'diff' | 'terminal' | 'teams'
  gitByCwd: Record<string, GitStatusSummary>

  accountModalOpen: boolean
  newSessionModalOpen: boolean
  newSessionPresetCwd: string | null
  /** Switch to the next ready account by itself when one runs out of quota. */
  autoRelay: boolean
  /**
   * Chats whose turn ended while they were not on screen: they keep a blue dot, like
   * Claude.app's unread dot, until they are shown. Saved, so a restart keeps them.
   */
  unreadSessionIds: string[]

  // Actions
  hydrate: () => Promise<void>
  toggleTheme: () => void
  /** Applies a theme; `remember` stores it as the user's explicit choice. */
  setTheme: (theme: 'light' | 'dark', remember?: boolean) => void
  setSidebarCollapsed: (v: boolean) => void
  setSidebarSearch: (q: string) => void
  setAccountModalOpen: (v: boolean) => void
  openNewSessionModal: (presetCwd?: string | null) => void
  closeNewSessionModal: () => void

  setAccounts: (accounts: AccountProfile[]) => void
  setProjectGroups: (groups: ProjectGroup[]) => void
  setAgentTeams: (teams: AgentTeamSnapshot[]) => void
  setVendorModels: (catalog: VendorModelCatalog) => void

  setActiveTab: (tabId: string) => void
  setFocusedPaneTab: (tabId: string) => void
  toggleSplitView: (targetTabId?: string) => void
  closeTab: (tabId: string) => void

  openHistoricalSession: (
    summary: SessionSummary,
    /** `background`: load the chat for a turn another chat asked for. */
    opts?: { inNewTab?: boolean; inSplitPane?: boolean; background?: boolean }
  ) => Promise<void>
  createDraftTab: (opts: {
    cwd: string
    accountId?: string
    /** Used when no account is given: the chat starts on this vendor's first account. */
    vendor?: AgentVendor
    useWorktree?: boolean
    worktreeName?: string
    inSplitPane?: boolean
    background?: boolean
  }) => string
  /**
   * What a chat asked for through AgentHub's chat tools: a turn in another chat, a new chat, or
   * another chat's mode. Done in a tab opened in the background; the main process gets the outcome.
   */
  handleAgentRequest: (req: AgentRequest) => Promise<void>

  updateTabDraft: (tabId: string, text: string) => void
  setTabModel: (tabId: string, model: string) => void
  setTabEffort: (tabId: string, effort: EffortLevel) => void
  /**
   * Switches the tab's mode, remembers it for the session (and, unless Plan, for new sessions)
   * and applies it to a running turn at once. `localOnly` when the runner already knows.
   */
  setTabPermissionMode: (
    tabId: string,
    mode: UiPermissionMode,
    opts?: { localOnly?: boolean }
  ) => void
  /** False when the chat cannot move to that account (another vendor): nothing changed. */
  switchTabAccount: (tabId: string, accountId: string) => Promise<boolean>

  /** Adds a quote to the tab's composer; returns its id. */
  addQuoteToTab: (tabId: string, quote: Omit<QuoteItem, 'id'>) => string
  /** The user's comment on one quote, sent right after it. */
  setQuoteComment: (tabId: string, quoteId: string, comment: string) => void
  removeQuoteFromTab: (tabId: string, quoteId: string) => void
  addImageToTab: (tabId: string, img: ImageAttachment) => void
  removeImageFromTab: (tabId: string, imgId: string) => void
  /** Attaches files or folders by path; one already attached is not added twice. */
  addFilesToTab: (tabId: string, files: FileAttachment[]) => void
  removeFileFromTab: (tabId: string, fileId: string) => void

  /**
   * Sends the composer's draft, or with `edit` an edited user message from just before it, or
   * `content` held back earlier. While Claude is working, the draft goes to the running turn.
   */
  sendTabPrompt: (
    tabId: string,
    edit?: { messageId: string; text: string },
    content?: QueuedContent,
    /** `origin: 'agent'`: sent by another chat, not typed by the user. */
    opts?: { origin?: 'agent' }
  ) => Promise<void>
  interruptTabRun: (tabId: string) => Promise<void>
  /**
   * After a turn: messages sent while it ran that are in the transcript now reached Claude; the
   * rest go out as the next turn, or, if the turn was stopped or failed, back into the composer.
   */
  settleQueuedMessages: (tabId: string, ended: SessionRunStatus, stopped: boolean) => Promise<void>
  relayToNextAccountAndRetry: (
    tabId: string,
    targetAccountId: string,
    opts?: { auto?: boolean }
  ) => Promise<void>
  setAutoRelay: (enabled: boolean) => void
  dismissRateLimitAlert: (tabId: string) => void
  /** Re-sends the tab's last user message after a failure, optionally on another account. */
  retryLastPrompt: (tabId: string, accountId?: string) => Promise<void>
  dismissErrorBanner: (tabId: string) => void
  /**
   * "Restore conversation": shows the conversation up to just before this message and puts
   * its text back in an empty composer; the next message continues from there.
   */
  rewindConversation: (tabId: string, messageId: string) => void
  /** Undoes a rewind that has not been sent yet. */
  cancelRewind: (tabId: string) => Promise<void>
  /** Opens a tab that continues the conversation from just before this message, as a new session; returns its id. */
  forkFromMessage: (tabId: string, messageId: string) => string | null
  /**
   * Opens a tab that continues the conversation from right after this reply (its last message),
   * as a new session, like Claude.app's fork under a reply; returns its id.
   */
  forkAfterReply: (tabId: string, messageId: string) => string | null
  /**
   * At a fork between Claude.app and AgentHub (a note carrying `fork`): shows the branch that
   * was hidden, and the next message continues that branch. Undone like a rewind.
   */
  continueFromForkBranch: (tabId: string, noteId: string) => void

  handleStreamEvent: (evt: StreamEventEnvelope) => void
  refreshGitForCwd: (cwd: string) => Promise<void>
  setRightDrawer: (open: boolean, tab?: 'diff' | 'terminal' | 'teams') => void
  reloadTabSessionDetail: (tabId: string) => Promise<void>
}

function makeTabId(): string {
  return `tab_${Math.random().toString(36).slice(2, 10)}`
}

const AUTO_RELAY_KEY = 'agenthub.autoRelay'
const PERMISSION_MODE_KEY = 'agenthub.permissionMode'

/** The mode new sessions start in: the last one the user picked (never Plan). */
export function readDefaultPermissionMode(): UiPermissionMode {
  try {
    const saved = localStorage.getItem(PERMISSION_MODE_KEY)
    return isUiPermissionMode(saved) && canBeDefaultMode(saved) ? saved : FALLBACK_PERMISSION_MODE
  } catch {
    return FALLBACK_PERMISSION_MODE
  }
}

function saveDefaultPermissionMode(mode: UiPermissionMode): void {
  if (!canBeDefaultMode(mode)) return
  try {
    localStorage.setItem(PERMISSION_MODE_KEY, mode)
  } catch {
    // Storage unavailable: new sessions fall back to the built-in default
  }
}
/** Automatic switches allowed per message before asking the user. */
const MAX_AUTO_RELAYS = 3

function readAutoRelay(): boolean {
  try {
    return localStorage.getItem(AUTO_RELAY_KEY) !== '0'
  } catch {
    return true
  }
}

const UNREAD_SESSIONS_KEY = 'agenthub.unreadSessions'

function readUnreadSessions(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(UNREAD_SESSIONS_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function saveUnreadSessions(ids: string[]): void {
  try {
    localStorage.setItem(UNREAD_SESSIONS_KEY, JSON.stringify(ids))
  } catch {
    // Storage unavailable: the dots last until the window reloads
  }
}

/**
 * The account to switch to automatically, or null when the user should choose: never a
 * pay-per-use API, never one known to be out of quota or signed out, and never the same
 * account again.
 */
function autoRelayTarget(
  alert: RateLimitAlert,
  accounts: AccountProfile[]
): AccountProfile | null {
  const target = accounts.find((a) => a.id === alert.suggestedAccountId)
  if (!target || target.kind === 'api_endpoint' || !target.loggedIn) return null
  if (target.rateLimitedUntil && target.rateLimitedUntil > Date.now()) return null
  if (target.id === alert.failedAccountId) return null
  return target
}

/** The note left in the chat when a chat moves to another account to continue. */
function relayNoteText(
  fromLabel: string | undefined,
  toLabel: string,
  auto: boolean
): string {
  if (!fromLabel || fromLabel === toLabel) {
    return auto ? `额度用完了，已自动换到「${toLabel}」继续` : `用「${toLabel}」继续`
  }
  return auto
    ? `「${fromLabel}」的额度用完了，已自动换到「${toLabel}」`
    : `已从「${fromLabel}」换到「${toLabel}」`
}

function makeRunId(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** A one-line note in the conversation that exists only in this window. */
function localNote(text: string): ChatTurnMessage {
  return {
    id: `local_note_${makeRunId()}`,
    role: 'system',
    timestamp: Date.now(),
    blocks: [{ type: 'text', text }],
    localOnly: true
  }
}

/**
 * Swaps in the saved transcript but keeps this window's notes (e.g. "switched account"),
 * each placed before the first saved message that is newer than it.
 */
function mergeLocalNotes(
  saved: ChatTurnMessage[],
  shown: ChatTurnMessage[]
): ChatTurnMessage[] {
  const notes = shown.filter((m) => m.localOnly)
  if (notes.length === 0) return saved
  const out = [...saved]
  for (const note of notes) {
    const idx = out.findIndex((m) => !m.localOnly && m.timestamp > note.timestamp)
    out.splice(idx === -1 ? out.length : idx, 0, note)
  }
  return out
}

/** Text, images, files and quotes of a user message, to send it again. */
function promptOfMessage(msg: ChatTurnMessage | undefined): {
  text: string
  images: ImageAttachment[]
  files: FileAttachment[]
  quotes: QuoteItem[]
} {
  const text = (msg?.blocks || [])
    .map((b) => (b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
  const images: ImageAttachment[] = (msg?.blocks || []).flatMap((b, i) =>
    b.type === 'image'
      ? [
          {
            id: `retry_img_${i}`,
            name: `image-${i + 1}`,
            mediaType: b.mediaType as ImageAttachment['mediaType'],
            dataBase64: b.data
          }
        ]
      : []
  )
  // Fresh ids: files of several messages may meet in one composer
  const files = (msg?.files || []).map((f, i) => ({ ...f, id: `${msg!.id}_file_${i}` }))
  return { text, images, files, quotes: msg?.quotes || [] }
}

/** Text, images, files and quotes of the tab's last user message, to send it again. */
function lastUserPromptOf(tab: WorkbenchTab): {
  text: string
  images: ImageAttachment[]
  files: FileAttachment[]
  quotes: QuoteItem[]
} {
  const prompt = promptOfMessage([...tab.messages].reverse().find((m) => m.role === 'user'))
  return { ...prompt, text: prompt.text || '请继续完成刚才没有完成的任务。' }
}

/** Requests from other chats, one at a time per chat, so two never open the same chat twice. */
const agentRequestChains = new Map<string, Promise<void>>()

function inAgentChain(key: string, work: () => Promise<void>): Promise<void> {
  const next = (agentRequestChains.get(key) || Promise.resolve()).then(work, work)
  agentRequestChains.set(key, next)
  void next.finally(() => {
    if (agentRequestChains.get(key) === next) agentRequestChains.delete(key)
  })
  return next
}

/** One short line naming a message, for notices like "已回到「…」之前". */
/** Claude is busy with this tab: replying, or waiting for an approval or an answer. */
function isWorking(tab: WorkbenchTab): boolean {
  return (
    tab.status === 'running' ||
    tab.status === 'waiting_permission' ||
    tab.status === 'waiting_question'
  )
}

/** The same message: its text, or for a message without text, its pictures and files. */
function samePrompt(a: ChatTurnMessage, b: ChatTurnMessage): boolean {
  const pa = promptOfMessage(a)
  const pb = promptOfMessage(b)
  const ta = pa.text.replace(/\s+/g, ' ').trim()
  const tb = pb.text.replace(/\s+/g, ' ').trim()
  return ta || tb
    ? ta === tb
    : pa.images.length === pb.images.length && pa.files.length === pb.files.length
}

function promptPreview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 24 ? `${line.slice(0, 24)}…` : line || '这条消息'
}

/** True if nothing the user or Claude said comes before index `idx`. */
function startsConversation(messages: ChatTurnMessage[], idx: number): boolean {
  return !messages.slice(0, idx).some((m) => m.role === 'user' || m.role === 'assistant')
}

export const THEME_STORAGE_KEY = 'agenthub.theme'

/** The user's saved choice, or null when the app should follow the system appearance. */
export function readSavedTheme(): 'light' | 'dark' | null {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    return saved === 'light' || saved === 'dark' ? saved : null
  } catch {
    return null
  }
}

export function systemPrefersDark(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

export function resolveInitialTheme(): 'light' | 'dark' {
  return readSavedTheme() || (systemPrefersDark() ? 'dark' : 'light')
}

type ChatDefaults = Pick<WorkbenchTab, 'vendor' | 'model' | 'effort' | 'permissionMode'>

/** What a new chat on this account starts with (model, effort, permission mode). */
function chatDefaults(
  account: AccountProfile | undefined,
  catalog: VendorModelCatalog | null
): ChatDefaults {
  const vendor = vendorOf(account)
  if (vendor === 'claude') {
    return {
      vendor,
      model: account?.defaultModel || 'opus',
      effort: DEFAULT_EFFORT,
      // New Claude chats start in the mode the user picked last (see readDefaultPermissionMode)
      permissionMode: readDefaultPermissionMode()
    }
  }
  return {
    vendor,
    model: defaultVendorModel(vendor, catalog, account?.id),
    effort: vendor === 'codex' ? catalog?.codexDefaultEffort || DEFAULT_EFFORT : DEFAULT_EFFORT,
    // Gemini and Codex run without per-tool approval cards for now
    permissionMode: 'auto'
  }
}

/**
 * The model a Gemini/Codex chat should use on `account`: its current one if the account has
 * it, else the closest one it has. `note` says what changed, for the conversation.
 */
function modelForAccount(
  tab: Pick<WorkbenchTab, 'vendor' | 'model'>,
  account: AccountProfile,
  catalog: VendorModelCatalog | null
): { model: string; note: string | null } {
  if (tab.vendor === 'claude') return { model: tab.model, note: null }
  const own = catalog?.byAccount?.[account.id]
  // Not known yet: keep it; the runner checks again before it runs
  if (!own || own.length === 0) return { model: tab.model, note: null }
  const base = modelBase(tab.vendor, tab.model)
  if (own.some((m) => m.value === base)) return { model: tab.model, note: null }
  const pick = closestModel(
    tab.vendor,
    base,
    own,
    defaultVendorModel(tab.vendor, catalog, account.id)
  )
  if (!pick) return { model: tab.model, note: null }
  return {
    model: pick.value,
    note: `「${account.label}」没有 ${vendorModelLabel(tab.vendor, base, catalog)}，已换成 ${pick.label}`
  }
}

/** The first of `preferred` that belongs to `vendor`, else a signed-in account of that vendor. */
export function accountForVendor(
  vendor: AgentVendor,
  accounts: AccountProfile[],
  ...preferred: Array<string | null | undefined>
): AccountProfile | undefined {
  const ofVendor = accounts.filter((a) => vendorOf(a) === vendor)
  for (const id of preferred) {
    const hit = id ? ofVendor.find((a) => a.id === id) : undefined
    if (hit) return hit
  }
  return ofVendor.find((a) => a.loggedIn) || ofVendor[0]
}

function makeDefaultTab(
  cwd: string,
  accountId: string,
  /** Vendor, model, effort and mode; a saved session passes its own mode here. */
  defaults: ChatDefaults
): WorkbenchTab {
  const folder = cwd.split('/').filter(Boolean).pop() || 'New Session'
  return {
    id: makeTabId(),
    sessionId: null,
    background: false,
    projectSlug: cwd.replace(/[/.]/g, '-'),
    cwd,
    title: `新建对话 · ${folder}`,
    accountId,
    ...defaults,
    useWorktree: false,
    worktreeName: '',
    messages: [],
    snapshots: [],
    status: 'idle',
    draftText: '',
    quotes: [],
    images: [],
    files: [],
    pendingPermissions: [],
    pendingQuestions: [],
    rateLimitAlert: null,
    errorBanner: null,
    activeRunId: null,
    autoRelayCount: 0
  }
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  initialized: false,
  theme: resolveInitialTheme(),
  sidebarCollapsed: false,
  sidebarSearch: '',
  envOverview: null,
  accounts: [],
  projectGroups: [],
  agentTeams: [],
  vendorModels: null,

  tabs: [],
  activeTabId: '',
  splitTabId: null,
  focusedPaneTabId: '',

  rightDrawerOpen: false,
  rightDrawerTab: 'diff',
  gitByCwd: {},

  accountModalOpen: false,
  newSessionModalOpen: false,
  newSessionPresetCwd: null,
  autoRelay: readAutoRelay(),
  unreadSessionIds: readUnreadSessions(),

  setAutoRelay: (enabled) => {
    try {
      localStorage.setItem(AUTO_RELAY_KEY, enabled ? '1' : '0')
    } catch {
      // Storage unavailable: the choice lasts until the window reloads
    }
    set({ autoRelay: enabled })
  },

  hydrate: async () => {
    const [envOverview, accounts, projectGroups, agentTeams, vendorModels] = await Promise.all([
      window.agentHub.getEnvironmentOverview(),
      window.agentHub.listAccounts(),
      window.agentHub.listProjectGroups(),
      window.agentHub.listAgentTeams(),
      window.agentHub.getVendorModels().catch(() => null)
    ])
    set({ vendorModels })

    const defaultAccount = accountForVendor('claude', accounts) || accounts[0]
    const defaultAccountId = defaultAccount?.id || 'acct_default_home'
    const defaultCwd =
      projectGroups[0]?.cwd || envOverview.claudeHomeDir.replace(/\/\.claude$/, '')

    const firstSession = projectGroups[0]?.sessions[0]

    if (firstSession) {
      const sessionAccount =
        accountForVendor(vendorOf(firstSession), accounts, firstSession.boundAccountId) ||
        defaultAccount
      const placeholderTab: WorkbenchTab = {
        ...makeDefaultTab(firstSession.cwd, sessionAccount?.id || defaultAccountId, {
          ...chatDefaults(sessionAccount, vendorModels),
          vendor: vendorOf(firstSession),
          ...(firstSession.model ? { model: firstSession.model } : {}),
          // The mode this session last ran in, if it saved one
          ...(firstSession.permissionMode ? { permissionMode: firstSession.permissionMode } : {})
        }),
        sessionId: firstSession.sessionId,
        projectSlug: firstSession.projectSlug,
        title: firstSession.title,
        isLoadingHistory: true
      }

      set({
        initialized: true,
        envOverview,
        accounts,
        projectGroups,
        agentTeams,
        tabs: [placeholderTab],
        activeTabId: placeholderTab.id,
        focusedPaneTabId: placeholderTab.id
      })

      const detail = await window.agentHub.getSessionDetail(
        firstSession.sessionId
      )
      if (detail) {
        set((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === placeholderTab.id
              ? {
                  ...t,
                  messages: detail.messages,
                  snapshots: detail.snapshots,
                  isLoadingHistory: false
                }
              : t
          )
        }))
      }
      get().refreshGitForCwd(firstSession.cwd)
    } else {
      const initialTab = makeDefaultTab(
        defaultCwd,
        defaultAccountId,
        chatDefaults(defaultAccount, vendorModels)
      )
      set({
        initialized: true,
        envOverview,
        accounts,
        projectGroups,
        agentTeams,
        tabs: [initialTab],
        activeTabId: initialTab.id,
        focusedPaneTabId: initialTab.id
      })
      get().refreshGitForCwd(defaultCwd)
    }
  },

  toggleTheme: () => {
    get().setTheme(get().theme === 'light' ? 'dark' : 'light', true)
  },

  setTheme: (theme, remember = false) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    if (remember) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, theme)
      } catch {
        // Storage unavailable: the choice lasts for this session only.
      }
    }
    set({ theme })
  },

  setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),
  setSidebarSearch: (q) => set({ sidebarSearch: q }),
  setAccountModalOpen: (v) => set({ accountModalOpen: v }),
  openNewSessionModal: (presetCwd = null) =>
    set({ newSessionModalOpen: true, newSessionPresetCwd: presetCwd }),
  closeNewSessionModal: () =>
    set({ newSessionModalOpen: false, newSessionPresetCwd: null }),

  setAccounts: (accounts) => set({ accounts }),
  setProjectGroups: (projectGroups) =>
    set((s) => {
      // A chat renamed in the sidebar (or retitled by Claude Code) gets the same name on its tab
      const titles = new Map<string, string>()
      for (const g of projectGroups) for (const ses of g.sessions) titles.set(ses.sessionId, ses.title)
      let retitled = false
      const tabs = s.tabs.map((t) => {
        const title = t.sessionId ? titles.get(t.sessionId) : undefined
        if (!title || title === t.title) return t
        retitled = true
        return { ...t, title }
      })
      return retitled ? { projectGroups, tabs } : { projectGroups }
    }),
  setAgentTeams: (agentTeams) => set({ agentTeams }),
  setVendorModels: (vendorModels) =>
    set((s) => ({
      vendorModels,
      // A new chat may have picked a default before its account's own list arrived
      tabs: s.tabs.map((t) => {
        if (t.vendor === 'claude' || t.sessionId || t.messages.length > 0) return t
        const own = vendorModels.byAccount?.[t.accountId]
        if (!own?.length || own.some((m) => m.value === modelBase(t.vendor as 'gemini' | 'codex', t.model))) {
          return t
        }
        return { ...t, model: defaultVendorModel(t.vendor as 'gemini' | 'codex', vendorModels, t.accountId) }
      })
    })),

  setActiveTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || tab.background) return
    set({ activeTabId: tabId, focusedPaneTabId: tabId })
    if (tab.cwd) {
      get().refreshGitForCwd(tab.cwd)
    }
  },

  setFocusedPaneTab: (tabId) => set({ focusedPaneTabId: tabId }),

  toggleSplitView: (targetTabId) => {
    const state = get()
    if (state.splitTabId) {
      set({
        splitTabId: null,
        focusedPaneTabId: state.activeTabId
      })
      return
    }
    const otherTab =
      (targetTabId && state.tabs.find((t) => !t.background && t.id === targetTabId)) ||
      state.tabs.find((t) => !t.background && t.id !== state.activeTabId)

    if (otherTab) {
      set({ splitTabId: otherTab.id })
    } else {
      // Create a second parallel tab automatically pre-bound to the next account if available!
      const activeTab = state.tabs.find((t) => t.id === state.activeTabId)
      const sameVendor = state.accounts.filter(
        (a) => vendorOf(a) === (activeTab?.vendor || 'claude')
      )
      const secondAccount =
        sameVendor.find((a) => a.id !== activeTab?.accountId) ||
        sameVendor[0] ||
        state.accounts[0]
      const newId = get().createDraftTab({
        cwd: activeTab?.cwd || '/Users',
        accountId: secondAccount?.id,
        inSplitPane: true
      })
      set({ splitTabId: newId })
    }
  },

  closeTab: (tabId) => {
    window.agentHub.interruptTab(tabId).catch(() => {})
    window.agentHub.killPty(tabId).catch(() => {})

    set((state) => {
      const remaining = state.tabs.filter((t) => t.id !== tabId)
      const firstOpenTab = remaining.find((t) => !t.background)
      if (!firstOpenTab) {
        const fallback = accountForVendor('claude', state.accounts) || state.accounts[0]
        const fallbackCwd = state.projectGroups[0]?.cwd || '/Users'
        const fresh = makeDefaultTab(
          fallbackCwd,
          fallback?.id || 'acct_default_home',
          chatDefaults(fallback, state.vendorModels)
        )
        return {
          tabs: [...remaining, fresh],
          activeTabId: fresh.id,
          splitTabId: null,
          focusedPaneTabId: fresh.id
        }
      }

      const nextActive =
        state.activeTabId === tabId ? firstOpenTab.id : state.activeTabId
      const nextSplit =
        state.splitTabId === tabId
          ? null
          : state.splitTabId === nextActive
            ? null
            : state.splitTabId

      return {
        tabs: remaining,
        activeTabId: nextActive,
        splitTabId: nextSplit,
        focusedPaneTabId:
          state.focusedPaneTabId === tabId ? nextActive : state.focusedPaneTabId
      }
    })
  },

  openHistoricalSession: async (summary, opts) => {
    const state = get()
    const existing = state.tabs.find((t) => t.sessionId === summary.sessionId)
    if (existing) {
      if (opts?.background) return
      const tabs = existing.background
        ? state.tabs.map((t) => (t.id === existing.id ? { ...t, background: false } : t))
        : state.tabs
      if (opts?.inSplitPane && existing.id !== state.activeTabId) {
        set({ tabs, splitTabId: existing.id, focusedPaneTabId: existing.id })
      } else {
        set({ tabs, activeTabId: existing.id, focusedPaneTabId: existing.id })
      }
      get().refreshGitForCwd(existing.cwd)
      return
    }

    // Keep current tab's selected account if the historical session had no bound account yet
    // (only an account of the same vendor can continue it)
    const currentTab = state.tabs.find((t) => t.id === state.activeTabId)
    const vendor = vendorOf(summary)
    const chosenAccount = accountForVendor(
      vendor,
      state.accounts,
      summary.boundAccountId,
      currentTab?.accountId
    )
    const chosenAccountId =
      chosenAccount?.id ||
      (vendor === 'claude' ? state.accounts[0]?.id : summary.boundAccountId) ||
      'acct_default_home'

    const newTab: WorkbenchTab = {
      ...makeDefaultTab(summary.cwd, chosenAccountId, {
        ...chatDefaults(chosenAccount, state.vendorModels),
        vendor,
        ...(summary.model ? { model: summary.model } : {}),
        // The mode this session last ran in, if it saved one
        ...(summary.permissionMode ? { permissionMode: summary.permissionMode } : {})
      }),
      sessionId: summary.sessionId,
      background: opts?.background ?? false,
      projectSlug: summary.projectSlug,
      title: summary.title,
      status: summary.status,
      isLoadingHistory: true
    }

    if (newTab.background) {
      set((s) => ({ tabs: [...s.tabs, newTab] }))
    } else if (opts?.inSplitPane) {
      set((s) => ({
        tabs: [...s.tabs, newTab],
        splitTabId: newTab.id,
        focusedPaneTabId: newTab.id
      }))
    } else if (
      opts?.inNewTab ||
      (currentTab &&
        (currentTab.status === 'running' ||
          currentTab.draftText.trim().length > 0))
    ) {
      set((s) => ({
        tabs: [...s.tabs, newTab],
        activeTabId: newTab.id,
        focusedPaneTabId: newTab.id
      }))
    } else if (currentTab) {
      // Replace idle active tab smoothly (like Claude Desktop clicking sidebar items)
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === s.activeTabId ? newTab : t)),
        activeTabId: newTab.id,
        focusedPaneTabId: newTab.id
      }))
    } else {
      set({
        tabs: [newTab],
        activeTabId: newTab.id,
        focusedPaneTabId: newTab.id
      })
    }

    const detail = await window.agentHub.getSessionDetail(summary.sessionId)
    if (detail) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === newTab.id
            ? {
                ...t,
                messages: detail.messages,
                snapshots: detail.snapshots,
                isLoadingHistory: false
              }
            : t
        )
      }))
    }
    get().refreshGitForCwd(summary.cwd)
  },

  createDraftTab: ({
    cwd,
    accountId,
    vendor,
    useWorktree = false,
    worktreeName = '',
    inSplitPane = false,
    background = false
  }) => {
    const state = get()
    const acct =
      state.accounts.find((a) => a.id === accountId) ||
      accountForVendor(vendor || 'claude', state.accounts) ||
      state.accounts[0]
    const tab: WorkbenchTab = {
      ...makeDefaultTab(
        cwd,
        acct?.id || 'acct_default_home',
        chatDefaults(acct, state.vendorModels)
      ),
      background,
      useWorktree,
      worktreeName,
      title: useWorktree && worktreeName
        ? `Worktree · ${worktreeName}`
        : `新建对话 · ${cwd.split('/').filter(Boolean).pop() || 'Project'}`
    }

    if (background) {
      set((s) => ({ tabs: [...s.tabs, tab] }))
    } else if (inSplitPane) {
      set((s) => ({
        tabs: [...s.tabs, tab],
        splitTabId: tab.id,
        focusedPaneTabId: tab.id
      }))
    } else {
      set((s) => ({
        tabs: [...s.tabs, tab],
        activeTabId: tab.id,
        focusedPaneTabId: tab.id
      }))
    }
    get().refreshGitForCwd(cwd)
    return tab.id
  },

  handleAgentRequest: async (req) => {
    const answer = (result: Omit<AgentRequestResult, 'requestId'>): void => {
      void window.agentHub
        .answerAgentRequest({ requestId: req.requestId, ...result })
        .catch(() => {})
    }
    const tabOf = (id: string): WorkbenchTab | undefined => get().tabs.find((t) => t.id === id)

    if (req.kind === 'mode') {
      const mode = req.permissionMode
      if (req.sessionId && mode) {
        set((s) => ({
          tabs: s.tabs.map((t) => (t.sessionId === req.sessionId ? { ...t, permissionMode: mode } : t))
        }))
      }
      answer({ ok: true })
      return
    }

    const text = (req.text || '').trim()
    if (!text) {
      answer({ ok: false, error: '没有要发的内容' })
      return
    }
    // The asking chat's account, when it is a Claude account here
    const askerAccount = accountForVendor('claude', get().accounts, req.accountId)
    const askerAccountId = askerAccount?.id === req.accountId ? req.accountId : null

    await inAgentChain(req.kind === 'start' ? `start:${req.requestId}` : `chat:${req.sessionId}`, async () => {
      try {
        let tabId: string
        if (req.kind === 'start') {
          tabId = get().createDraftTab({
            cwd: req.cwd,
            accountId: askerAccountId || undefined,
            vendor: 'claude',
            background: true
          })
          set((s) => ({
            tabs: s.tabs.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    ...(req.model ? { model: req.model } : {}),
                    ...(req.effort ? { effort: req.effort } : {}),
                    ...(req.permissionMode ? { permissionMode: req.permissionMode } : {})
                  }
                : t
            )
          }))
        } else {
          const sessionId = req.sessionId || ''
          const open = get().tabs.find((t) => t.sessionId === sessionId)
          if (open) {
            tabId = open.id
          } else {
            const known = get()
              .projectGroups.flatMap((g) => g.sessions)
              .find((s) => s.sessionId === sessionId)
            const summary: SessionSummary = known || {
              sessionId,
              projectSlug: req.cwd.replace(/[/.]/g, '-'),
              cwd: req.cwd,
              projectName: req.cwd.split('/').filter(Boolean).pop() || req.cwd,
              title: `会话 ${sessionId.slice(0, 8)}`,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              status: 'idle',
              snapshotCount: 0
            }
            await get().openHistoricalSession(summary, { background: true })
            const opened = get().tabs.find((t) => t.sessionId === sessionId)
            if (!opened) throw new Error('没能打开这个对话')
            tabId = opened.id
            // Opened for the asking chat: its account (that one is working now) and, unless this
            // chat has a mode of its own, its mode
            set((s) => ({
              tabs: s.tabs.map((t) =>
                t.id === tabId
                  ? {
                      ...t,
                      ...(askerAccountId ? { accountId: askerAccountId } : {}),
                      ...(!summary.permissionMode && req.permissionMode
                        ? { permissionMode: req.permissionMode }
                        : {}),
                      ...(req.effort ? { effort: req.effort } : {})
                    }
                  : t
              )
            }))
          }
          // An open tab whose account is out of quota moves to the asking chat's account
          const tab = tabOf(tabId)
          const account = get().accounts.find((a) => a.id === tab?.accountId)
          if (
            tab &&
            askerAccountId &&
            tab.accountId !== askerAccountId &&
            (account?.rateLimitedUntil || 0) > Date.now()
          ) {
            await get().switchTabAccount(tabId, askerAccountId)
          }
        }

        // The tab's last turn may still be settling in this window
        for (let waited = 0; waited < 8_000; waited += 200) {
          const t = tabOf(tabId)
          if (!t || !isWorking(t)) break
          await new Promise((r) => setTimeout(r, 200))
        }
        const tab = tabOf(tabId)
        if (!tab) throw new Error('标签页已经关掉了')
        if (isWorking(tab)) {
          // Still working: the message goes to that turn, as one the user sends meanwhile
          const accepted = await window.agentHub
            .pushPrompt({ tabId, runId: tab.activeRunId, text, quotes: [], images: [], files: [] })
            .catch(() => false)
          if (accepted) {
            answer({ ok: true, tabId })
            return
          }
        }
        await get().sendTabPrompt(
          tabId,
          undefined,
          { text, quotes: [], images: [], files: [] },
          { origin: 'agent' }
        )
        const after = tabOf(tabId)
        if (req.kind === 'start' && req.title && after) {
          set((s) => ({
            tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, title: req.title! } : t))
          }))
        }
        if (after?.status === 'error') {
          answer({ ok: false, error: after.errorBanner || '这一轮没能开始', tabId })
        } else {
          answer({ ok: true, tabId })
        }
      } catch (err) {
        answer({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  },

  updateTabDraft: (tabId, text) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, draftText: text } : t))
    })),

  setTabModel: (tabId, model) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, model } : t))
    })),

  setTabEffort: (tabId, effort) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, effort } : t))
    })),

  setTabPermissionMode: (tabId, permissionMode, opts) => {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab) return
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, permissionMode } : t))
    }))
    // Gemini and Codex chats have their own short menus and read the mode when a message is
    // sent: a choice there is not the default for new Claude chats, nor news for Claude's runner
    if ((tab.vendor || 'claude') !== 'claude') return
    saveDefaultPermissionMode(permissionMode)
    if (!opts?.localOnly) {
      void window.agentHub
        .setPermissionMode({ tabId, sessionId: tab.sessionId, mode: permissionMode })
        .catch(() => {
          // The next message still carries the new mode
        })
    }
  },

  switchTabAccount: async (tabId, accountId) => {
    const state = get()
    const targetTab = state.tabs.find((t) => t.id === tabId)
    const targetAccount = state.accounts.find((a) => a.id === accountId)
    if (!targetTab || !targetAccount) return false

    const targetVendor = vendorOf(targetAccount)
    if (targetVendor !== targetTab.vendor) {
      if (targetTab.sessionId) {
        // Another vendor cannot continue this chat's session; that needs a handoff
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  errorBanner: `这个对话是 ${VENDOR_LABEL[t.vendor]} 的，不能直接换成 ${VENDOR_LABEL[targetVendor]} 账号。想用 ${VENDOR_LABEL[targetVendor]}，请新建一个对话。`
                }
              : t
          )
        }))
        return false
      }
      // A draft can still change vendor: start over with that vendor's defaults
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                accountId,
                ...chatDefaults(targetAccount, s.vendorModels),
                errorBanner: null
              }
            : t
        )
      }))
      return true
    }

    // Gemini/Codex accounts do not all have the same models: move to the closest one it has
    const { model: nextModel, note } = modelForAccount(targetTab, targetAccount, state.vendorModels)
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              accountId,
              model:
                targetAccount.kind === 'api_endpoint' &&
                targetAccount.defaultModel
                  ? targetAccount.defaultModel
                  : nextModel,
              messages: note ? [...t.messages, localNote(note)] : t.messages,
              errorBanner: null
            }
          : t
      )
    }))

    // Persist session -> new account binding immediately so sidebar reflects the switch and next prompt --resumes under it
    if (targetTab.sessionId) {
      await window.agentHub.bindSessionAccount(targetTab.sessionId, accountId)
    }
    return true
  },

  addQuoteToTab: (tabId, quoteInput) => {
    const newQuote: QuoteItem = {
      ...quoteInput,
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    }
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, quotes: [...t.quotes, newQuote] } : t
      )
    }))
    return newQuote.id
  },

  setQuoteComment: (tabId, quoteId, comment) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, quotes: t.quotes.map((q) => (q.id === quoteId ? { ...q, comment } : q)) }
          : t
      )
    })),

  removeQuoteFromTab: (tabId, quoteId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, quotes: t.quotes.filter((q) => q.id !== quoteId) }
          : t
      )
    })),

  addImageToTab: (tabId, img) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, images: [...t.images, img] } : t
      )
    })),

  removeImageFromTab: (tabId, imgId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, images: t.images.filter((i) => i.id !== imgId) }
          : t
      )
    })),

  addFilesToTab: (tabId, files) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t
        const fresh = files.filter(
          (f, i) => !t.files.some((x) => x.path === f.path) && files.findIndex((x) => x.path === f.path) === i
        )
        return fresh.length > 0 ? { ...t, files: [...t.files, ...fresh] } : t
      })
    })),

  removeFileFromTab: (tabId, fileId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, files: t.files.filter((f) => f.id !== fileId) } : t
      )
    })),

  sendTabPrompt: async (tabId, edit, content, opts) => {
    const state = get()
    const tab = state.tabs.find((t) => t.id === tabId)
    if (!tab) return
    // An edited message is sent instead of the draft, keeping the original's attachments and quotes
    const edited = edit ? tab.messages.find((m) => m.id === edit.messageId) : undefined
    if (edit && (!edited?.uuid || !tab.sessionId)) return
    const original = edited ? promptOfMessage(edited) : null
    const text = edit ? edit.text : content ? content.text : tab.draftText
    const quotes = original ? original.quotes : content ? content.quotes : tab.quotes
    const images = original ? original.images : content ? content.images : tab.images
    const files = original ? original.files : content ? content.files : tab.files
    if (!text.trim() && quotes.length === 0 && images.length === 0 && files.length === 0) {
      return
    }

    // Claude is still working: hand the message to the running turn instead of stopping it, as
    // Claude Code does. Claude sees it with the next tool result, or right after this reply.
    if (!edit && !content && isWorking(tab)) {
      const sending = get().accounts.find((a) => a.id === tab.accountId)
      const queuedMsg: ChatTurnMessage = {
        id: `local_user_${Date.now()}`,
        role: 'user',
        timestamp: Date.now(),
        accountId: tab.accountId,
        accountLabel: sending?.label,
        quotes: quotes.length > 0 ? [...quotes] : undefined,
        files: files.length > 0 ? [...files] : undefined,
        blocks: [
          ...images.map((img) => ({
            type: 'image' as const,
            mediaType: img.mediaType,
            data: img.dataBase64
          })),
          ...(text.trim() ? [{ type: 'text' as const, text: text.trim() }] : [])
        ],
        queued: 'claude'
      }
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                messages: [...t.messages, queuedMsg],
                draftText: '',
                quotes: [],
                images: [],
                files: []
              }
            : t
        )
      }))
      const accepted = await window.agentHub
        .pushPrompt({ tabId, runId: tab.activeRunId, text, quotes, images, files })
        .catch(() => false)
      if (!accepted) {
        // The turn was already finishing (or is not Claude's): it goes out once the turn is done
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === queuedMsg.id ? { ...m, queued: 'later' as const } : m
                  )
                }
              : t
          )
        }))
        const now = get().tabs.find((t) => t.id === tabId)
        if (now && !isWorking(now)) await get().settleQueuedMessages(tabId, 'idle', false)
      }
      return
    }

    // Edit, rewind or fork: continue from just before that message instead of from the end
    const pending: PendingBranch | null =
      edited && original
        ? {
            beforeUserUuid: edited.uuid!,
            fromSessionId: tab.sessionId!,
            label: promptPreview(original.text)
          }
        : tab.branchFrom || null
    const branchFrom: BranchPoint | null = pending
      ? {
          beforeUserUuid: pending.beforeUserUuid,
          fromSessionId: pending.fromSessionId,
          ...(pending.fork ? { fork: true } : {}),
          ...(pending.resumeAtUuid ? { resumeAtUuid: pending.resumeAtUuid } : {})
        }
      : null

    const acct = state.accounts.find((a) => a.id === tab.accountId)

    const userMsg: ChatTurnMessage = {
      id: `local_user_${Date.now()}`,
      role: 'user',
      timestamp: Date.now(),
      accountId: tab.accountId,
      accountLabel: acct?.label,
      quotes: quotes.length > 0 ? [...quotes] : undefined,
      files: files.length > 0 ? [...files] : undefined,
      blocks: [
        ...images.map((img) => ({
          type: 'image' as const,
          mediaType: img.mediaType,
          data: img.dataBase64
        })),
        ...(text.trim()
          ? [{ type: 'text' as const, text: text.trim() }]
          : [])
      ]
    }

    const runId = makeRunId()
    const payload: BranchingPromptPayload = {
      tabId: tab.id,
      runId,
      sessionId: tab.sessionId,
      cwd: tab.cwd,
      accountId: tab.accountId,
      model: tab.model,
      effort: tab.effort,
      permissionMode: tab.permissionMode,
      text,
      quotes,
      images,
      files,
      useWorktree: !tab.sessionId ? tab.useWorktree : false,
      worktreeName: !tab.sessionId ? tab.worktreeName : undefined,
      ...(branchFrom ? { branchFrom } : {}),
      ...(opts?.origin ? { origin: opts.origin } : {})
    }

    const nextTitle =
      !tab.sessionId && !pending?.fork && text.trim()
        ? text.trim().slice(0, 48)
        : tab.title

    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t
        // An edit drops the original message and everything after it from view
        const cut = edited ? t.messages.findIndex((m) => m.id === edited.id) : -1
        const kept = cut >= 0 ? t.messages.slice(0, cut) : t.messages
        // Claude Code cannot resume from before the first message: that starts a new session
        const restarts =
          branchFrom &&
          !branchFrom.fork &&
          !branchFrom.resumeAtUuid &&
          startsConversation(kept, kept.length)
        return {
          ...t,
          title: nextTitle,
          messages: [
            ...kept,
            ...(restarts
              ? [localNote('改的是第一条消息，Claude Code 没法回到它之前，所以开了一个新会话；原来的会话还在侧边栏里。')]
              : []),
            userMsg
          ],
          ...(edit || content ? {} : { draftText: '', quotes: [], images: [], files: [] }),
          stopRequested: false,
          branchFrom: null,
          lastBranchFrom: branchFrom,
          status: 'running',
          rateLimitAlert: null,
          errorBanner: null,
          activeRunId: runId,
          autoRelayCount: 0
        }
      })
    }))

    const res = await window.agentHub.sendPrompt(payload)
    if (!res.started) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.activeRunId === runId
            ? {
                ...t,
                status: 'error',
                errorBanner: res.error || '启动会话失败'
              }
            : t
        )
      }))
    } else if (res.cwd && res.cwd !== tab.cwd) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId ? { ...t, cwd: res.cwd! } : t
        )
      }))
      get().refreshGitForCwd(res.cwd)
    }
  },

  interruptTabRun: async (tabId) => {
    // Messages sent meanwhile must not go out on their own after a stop
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, stopRequested: true } : t))
    }))
    await window.agentHub.interruptTab(tabId)
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              status: 'idle',
              pendingPermissions: [],
              pendingQuestions: []
            }
          : t
      )
    }))
    await get().settleQueuedMessages(tabId, 'idle', true)
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, stopRequested: false } : t))
    }))
  },

  settleQueuedMessages: async (tabId, ended, stopped) => {
    const before = get().tabs.find((t) => t.id === tabId)
    const pending = before?.messages.filter((m) => m.queued) || []
    if (pending.length === 0) return
    // Take them off screen first, so a second call (stop and turn end together) finds none
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, messages: t.messages.filter((m) => !m.queued) } : t
      )
    }))
    await get().reloadTabSessionDetail(tabId)
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab) return
    // Handed to Claude Code and now in the transcript: Claude got it
    const reached = (q: ChatTurnMessage): boolean =>
      q.queued === 'claude' &&
      tab.messages.some(
        (m) => m.role === 'user' && !m.queued && m.timestamp >= q.timestamp - 2000 && samePrompt(m, q)
      )
    const left = pending.filter((q) => !reached(q))
    if (left.length === 0) return
    const parts = left.map((m) => promptOfMessage(m))
    const merged: QueuedContent = {
      text: parts.map((p) => p.text).filter(Boolean).join('\n\n'),
      quotes: parts.flatMap((p) => p.quotes),
      images: parts.flatMap((p) => p.images),
      files: parts.flatMap((p) => p.files)
    }
    if (!stopped && ended === 'idle' && !isWorking(tab) && tab.status !== 'error') {
      await get().sendTabPrompt(tabId, undefined, merged)
      return
    }
    // Stopped, failed or out of quota: back to the composer rather than sent on their own
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              draftText: [t.draftText.trim(), merged.text].filter(Boolean).join('\n\n'),
              quotes: [...t.quotes, ...merged.quotes],
              images: [...t.images, ...merged.images],
              files: [...t.files, ...merged.files],
              messages: [
                ...t.messages,
                localNote(`有 ${left.length} 条消息在 Claude 停下前没送到，已放回输入框。`)
              ]
            }
          : t
      )
    }))
  },

  relayToNextAccountAndRetry: async (tabId, targetAccountId, opts) => {
    const before = get().tabs.find((t) => t.id === tabId)
    if (!before) return
    const alert = before.rateLimitAlert
    // A refused switch (another vendor's account) must not send anything
    if (!(await get().switchTabAccount(tabId, targetAccountId))) return
    // After the switch: the model may have been changed to one this account has
    const tab = get().tabs.find((t) => t.id === tabId) || before

    const targetAccount = get().accounts.find((a) => a.id === targetAccountId)
    const fromLabel = alert?.failedAccountLabel
    const toLabel = targetAccount?.label || '另一个账号'
    const runId = makeRunId()
    const noteText = relayNoteText(fromLabel, toLabel, Boolean(opts?.auto))

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              messages: [...t.messages, localNote(noteText)],
              rateLimitAlert: null,
              errorBanner: null,
              status: 'running',
              activeRunId: runId
            }
          : t
      )
    }))

    // The runner sends "continue" instead of the original prompt if that prompt was already recorded
    const original = alert?.retryPayload
    const fallback = lastUserPromptOf(tab)
    const nextPayload: BranchingPromptPayload = {
      tabId,
      runId,
      sessionId: tab.sessionId || original?.sessionId || null,
      cwd: original?.cwd || tab.cwd,
      accountId: targetAccountId,
      model:
        targetAccount?.kind === 'api_endpoint' && targetAccount.defaultModel
          ? targetAccount.defaultModel
          : tab.model,
      effort: tab.effort,
      // The tab's current choice: the user may have switched since the failed turn started
      permissionMode: tab.permissionMode,
      text: original ? original.text : fallback.text,
      quotes: original ? original.quotes : fallback.quotes,
      images: original ? original.images : fallback.images,
      files: original ? original.files || [] : fallback.files,
      useWorktree: original?.useWorktree,
      worktreeName: original?.worktreeName,
      retry: { reason: 'rate_limit' },
      // An edit, rewind or fork that never got going branches again (the runner skips it otherwise)
      ...(tab.lastBranchFrom ? { branchFrom: tab.lastBranchFrom } : {})
    }

    const res = await window.agentHub.sendPrompt(nextPayload)
    if (!res.started) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.activeRunId === runId
            ? {
                ...t,
                status: 'error',
                errorBanner: res.error || '切换账号续跑失败'
              }
            : t
        )
      }))
    }
  },

  dismissRateLimitAlert: (tabId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, rateLimitAlert: null } : t
      )
    })),

  retryLastPrompt: async (tabId, accountId) => {
    const before = get().tabs.find((t) => t.id === tabId)
    if (!before) return
    if (accountId && accountId !== before.accountId) {
      if (!(await get().switchTabAccount(tabId, accountId))) return
    }
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab) return

    const { text, images, files, quotes } = lastUserPromptOf(tab)
    const runId = makeRunId()

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              status: 'running',
              errorBanner: null,
              rateLimitAlert: null,
              activeRunId: runId,
              autoRelayCount: 0
            }
          : t
      )
    }))

    // The runner sends "continue" instead of the prompt if the failed turn already recorded it
    const retryPayload: BranchingPromptPayload = {
      tabId,
      runId,
      sessionId: tab.sessionId,
      cwd: tab.cwd,
      accountId: tab.accountId,
      model: tab.model,
      effort: tab.effort,
      permissionMode: tab.permissionMode,
      text,
      quotes,
      images,
      files,
      useWorktree: !tab.sessionId ? tab.useWorktree : false,
      worktreeName: !tab.sessionId ? tab.worktreeName : undefined,
      retry: { reason: 'error' },
      // An edit, rewind or fork that never got going branches again (the runner skips it otherwise)
      ...(tab.lastBranchFrom ? { branchFrom: tab.lastBranchFrom } : {})
    }
    const res = await window.agentHub.sendPrompt(retryPayload)
    if (!res.started) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.activeRunId === runId
            ? { ...t, status: 'error', errorBanner: res.error || '启动会话失败' }
            : t
        )
      }))
    }
  },

  dismissErrorBanner: (tabId) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              errorBanner: null,
              // Closing the banner acknowledges the failure: the red dot goes with it
              status: t.status === 'error' ? 'idle' : t.status
            }
          : t
      )
    })),

  handleStreamEvent: (evt) => {
    const target = get().tabs.find((t) => t.id === evt.tabId)
    if (!target) return
    const isStale = Boolean(
      evt.runId && target.activeRunId && evt.runId !== target.activeRunId
    )
    if (isStale) {
      // A newer turn owns this tab (retry, relay, interrupt + resend). The old turn may only
      // finish drawing messages it already showed; it must not touch status, cards or banners.
      const msg = evt.message
      if (evt.kind === 'message_upsert' && msg) {
        set((state) => ({
          tabs: state.tabs.map((tab) =>
            tab.id === evt.tabId && tab.messages.some((m) => m.id === msg.id)
              ? {
                  ...tab,
                  messages: tab.messages.map((m) => (m.id === msg.id ? msg : m))
                }
              : tab
          )
        }))
      }
      return
    }

    set((state) => ({
      tabs: state.tabs.map((tab) => {
        if (tab.id !== evt.tabId) return tab

        const nextSessionId = evt.sessionId || tab.sessionId

        if (evt.kind === 'session_init') {
          return {
            ...tab,
            sessionId: nextSessionId,
            status: evt.status || 'running'
          }
        }

        if (evt.kind === 'message_upsert' && evt.message) {
          const idx = tab.messages.findIndex((m) => m.id === evt.message!.id)
          const nextMessages =
            idx >= 0
              ? tab.messages.map((m, i) => (i === idx ? evt.message! : m))
              : [...tab.messages, evt.message!]
          return {
            ...tab,
            sessionId: nextSessionId,
            messages: nextMessages
          }
        }

        if (evt.kind === 'permission_request' && evt.permission) {
          return {
            ...tab,
            sessionId: nextSessionId,
            status: 'waiting_permission',
            pendingPermissions: [...tab.pendingPermissions, evt.permission]
          }
        }

        if (evt.kind === 'permission_mode' && evt.permissionMode) {
          return { ...tab, sessionId: nextSessionId, permissionMode: evt.permissionMode }
        }

        if (evt.kind === 'notice' && evt.noticeText) {
          // The same note on every turn would be noise: show it again only when it changes
          if (tab.modeNotice === evt.noticeText) return tab
          return {
            ...tab,
            sessionId: nextSessionId,
            modeNotice: evt.noticeText,
            messages: [...tab.messages, localNote(evt.noticeText)]
          }
        }

        if (evt.kind === 'ask_question' && evt.question) {
          return {
            ...tab,
            sessionId: nextSessionId,
            status: 'waiting_question',
            pendingQuestions: [...tab.pendingQuestions, evt.question]
          }
        }

        if (evt.kind === 'rate_limit' && evt.rateLimit) {
          return {
            ...tab,
            sessionId: nextSessionId,
            status: 'rate_limited',
            rateLimitAlert: evt.rateLimit
          }
        }

        if (evt.kind === 'error') {
          return {
            ...tab,
            sessionId: nextSessionId,
            status: 'error',
            errorBanner: evt.errorText || '执行发生异常'
          }
        }

        if (evt.kind === 'turn_complete') {
          // The account lacked the chat's model and the turn ran on another: keep using that
          const fallback = evt.modelFallback
          const adoptModel = Boolean(fallback && tab.vendor !== 'claude' && tab.model === fallback.from)
          const ended = evt.status || 'idle'
          return {
            ...tab,
            sessionId: nextSessionId,
            // A failed turn keeps its red dot while its error banner is up
            status: ended === 'idle' && tab.status === 'error' && tab.errorBanner ? 'error' : ended,
            model: adoptModel ? fallback!.to : tab.model,
            pendingPermissions: [],
            pendingQuestions: []
          }
        }

        return tab
      })
    }))

    // Out of quota: switch to the next ready account and continue, unless the user turned
    // this off, no account qualifies, or it already happened too often for this message
    if (evt.kind === 'rate_limit' && evt.rateLimit && get().autoRelay) {
      const tab = get().tabs.find((t) => t.id === evt.tabId)
      const target = autoRelayTarget(evt.rateLimit, get().accounts)
      if (tab && target && tab.autoRelayCount < MAX_AUTO_RELAYS) {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === evt.tabId ? { ...t, autoRelayCount: t.autoRelayCount + 1 } : t
          )
        }))
        void get().relayToNextAccountAndRetry(evt.tabId, target.id, { auto: true })
      }
    }

    // Refresh snapshots & git diff automatically when a turn completes
    if (evt.kind === 'turn_complete') {
      const finishedTab = get().tabs.find((t) => t.id === evt.tabId)
      if (finishedTab?.cwd) {
        get().refreshGitForCwd(finishedTab.cwd)
      }
      if (finishedTab?.messages.some((m) => m.queued)) {
        // Reloads the transcript itself, then sends or gives back what Claude didn't get
        void get().settleQueuedMessages(
          evt.tabId,
          evt.status || 'idle',
          Boolean(target.stopRequested)
        )
      } else if (finishedTab?.sessionId) {
        get().reloadTabSessionDetail(evt.tabId)
      }
      // Ended out of sight: unread until the chat is shown
      const { activeTabId, splitTabId, unreadSessionIds } = get()
      const sid = finishedTab?.sessionId
      if (
        sid &&
        evt.tabId !== activeTabId &&
        evt.tabId !== splitTabId &&
        !unreadSessionIds.includes(sid)
      ) {
        const next = [...unreadSessionIds, sid]
        saveUnreadSessions(next)
        set({ unreadSessionIds: next })
      }
    }
  },

  reloadTabSessionDetail: async (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab?.sessionId) return
    const detail = await window.agentHub.getSessionDetail(tab.sessionId)
    if (!detail) return
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              projectSlug: detail.summary.projectSlug || t.projectSlug,
              // Keep what is on screen if the saved transcript is somehow behind it (a message
              // sent mid-turn only counts once it is in the transcript)
              messages:
                detail.messages.length >=
                t.messages.filter((m) => !m.localOnly && !m.queued).length
                  ? mergeLocalNotes(detail.messages, t.messages)
                  : t.messages,
              snapshots: detail.snapshots
            }
          : t
      )
    }))
  },

  refreshGitForCwd: async (cwd) => {
    if (!cwd) return
    const summary = await window.agentHub.getGitStatusAndDiff(cwd)
    set((s) => ({
      gitByCwd: {
        ...s.gitByCwd,
        [cwd]: summary
      }
    }))
  },

  setRightDrawer: (open, tab) =>
    set((s) => ({
      rightDrawerOpen: open,
      rightDrawerTab: tab || s.rightDrawerTab
    })),

  rewindConversation: (tabId, messageId) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || !t.sessionId) return t
        const idx = t.messages.findIndex((m) => m.id === messageId)
        const msg = t.messages[idx]
        if (idx < 0 || !msg.uuid) return t
        const prompt = promptOfMessage(msg)
        const draftEmpty =
          !t.draftText.trim() &&
          t.quotes.length === 0 &&
          t.images.length === 0 &&
          t.files.length === 0
        return {
          ...t,
          messages: t.messages.slice(0, idx),
          branchFrom: {
            beforeUserUuid: msg.uuid,
            fromSessionId: t.sessionId,
            label: promptPreview(prompt.text),
            ...(draftEmpty ? { filledDraft: prompt.text } : {})
          },
          // Like Claude Code's rewind: the message comes back to be edited and sent again
          ...(draftEmpty
            ? {
                draftText: prompt.text,
                quotes: prompt.quotes,
                images: prompt.images,
                files: prompt.files
              }
            : {}),
          errorBanner: null,
          rateLimitAlert: null
        }
      })
    })),

  cancelRewind: async (tabId) => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t
        // Take back the message the rewind put in the composer, unless it was edited since
        const filled = t.branchFrom?.filledDraft
        const untouched = filled !== undefined && t.draftText === filled
        return {
          ...t,
          branchFrom: null,
          ...(untouched ? { draftText: '', quotes: [], images: [], files: [] } : {})
        }
      })
    }))
    await get().reloadTabSessionDetail(tabId)
  },

  forkFromMessage: (tabId, messageId) => {
    const src = get().tabs.find((t) => t.id === tabId)
    const idx = src ? src.messages.findIndex((m) => m.id === messageId) : -1
    const msg = src?.messages[idx]
    if (!src?.sessionId || !msg?.uuid) return null
    const prompt = promptOfMessage(msg)
    const tab: WorkbenchTab = {
      ...makeDefaultTab(src.cwd, src.accountId, {
        vendor: src.vendor,
        model: src.model,
        effort: src.effort,
        permissionMode: src.permissionMode
      }),
      projectSlug: src.projectSlug,
      title: `分叉 · ${src.title}`,
      // The conversation so far, shown until the new session's own transcript replaces it
      messages: src.messages.slice(0, idx).filter((m) => !m.localOnly),
      draftText: prompt.text,
      quotes: prompt.quotes,
      images: prompt.images,
      files: prompt.files,
      branchFrom: {
        beforeUserUuid: msg.uuid,
        fromSessionId: src.sessionId,
        fork: true,
        label: promptPreview(prompt.text)
      }
    }
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      focusedPaneTabId: tab.id
    }))
    return tab.id
  },

  forkAfterReply: (tabId, messageId) => {
    const src = get().tabs.find((t) => t.id === tabId)
    const idx = src ? src.messages.findIndex((m) => m.id === messageId) : -1
    const msg = src?.messages[idx]
    // Claude Code picks the new session up right after the reply's last transcript row
    const resumeAt = msg?.lastUuid || msg?.uuid
    if (!src?.sessionId || !msg || msg.role !== 'assistant' || !resumeAt) return null
    // The reply's words for the banner, without code blocks or Markdown marks
    const replyText = msg.blocks
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join(' ')
      .replace(/```[\s\S]*?(```|$)/g, ' ')
      .replace(/[#*`>_~]/g, '')
    const tab: WorkbenchTab = {
      ...makeDefaultTab(src.cwd, src.accountId, {
        vendor: src.vendor,
        model: src.model,
        effort: src.effort,
        permissionMode: src.permissionMode
      }),
      projectSlug: src.projectSlug,
      title: `分叉 · ${src.title}`,
      // The conversation up to and including the reply, until the new session's own transcript
      messages: src.messages.slice(0, idx + 1).filter((m) => !m.localOnly),
      branchFrom: {
        beforeUserUuid: '',
        fromSessionId: src.sessionId,
        fork: true,
        resumeAtUuid: resumeAt,
        label: promptPreview(replyText) || '这条回复'
      }
    }
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      focusedPaneTabId: tab.id
    }))
    return tab.id
  },

  continueFromForkBranch: (tabId, noteId) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || !t.sessionId) return t
        const idx = t.messages.findIndex((m) => m.id === noteId)
        const fork = idx >= 0 ? t.messages[idx].fork : undefined
        if (!fork) return t
        return {
          ...t,
          // The conversation up to the fork, then the branch that was hidden
          messages: [...t.messages.slice(0, idx), ...fork.hiddenMessages],
          branchFrom: {
            beforeUserUuid: '',
            fromSessionId: t.sessionId,
            resumeAtUuid: fork.resumeAtUuid,
            label: `${fork.hiddenBy} 那一支`
          },
          errorBanner: null,
          rateLimitAlert: null
        }
      })
    }))
}))

// A chat on screen has been seen, however it got there (sidebar, tab bar, split view,
// a closed tab handing its place over): its unread dot goes away
useWorkbenchStore.subscribe((state) => {
  if (state.unreadSessionIds.length === 0) return
  const shown = new Set<string>()
  for (const t of state.tabs) {
    if (t.sessionId && (t.id === state.activeTabId || t.id === state.splitTabId)) {
      shown.add(t.sessionId)
    }
  }
  if (!state.unreadSessionIds.some((id) => shown.has(id))) return
  const next = state.unreadSessionIds.filter((id) => !shown.has(id))
  saveUnreadSessions(next)
  useWorkbenchStore.setState({ unreadSessionIds: next })
})
