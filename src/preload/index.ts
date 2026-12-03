import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AccountProfile,
  AgentRequest,
  AgentRequestResult,
  AgentTeamSnapshot,
  AskQuestionAnswerInput,
  ClaudeBinaryStatus,
  CreateSubscriptionAccountInput,
  DesktopBridgeStatus,
  EnvironmentOverview,
  FileAttachment,
  GitStatusSummary,
  ImportTokenAccountInput,
  ImportTokenResult,
  PermissionDecisionInput,
  PickedAttachment,
  ProjectGroup,
  SaveApiEndpointAccountInput,
  PushPromptPayload,
  SendPromptPayload,
  SendPromptResult,
  SessionDetailPayload,
  SetPermissionModeInput,
  SetPermissionModeResult,
  StreamEventEnvelope,
  VendorLoginResult,
  VendorModelCatalog,
  WorktreeCreateInput,
  WorktreeInfo
} from '@shared/types'

export const agentHubApi = {
  // Environment
  getEnvironmentOverview: (): Promise<EnvironmentOverview> =>
    ipcRenderer.invoke('env:overview'),
  setClaudeBinaryPath: (path: string | null): Promise<ClaudeBinaryStatus> =>
    ipcRenderer.invoke('env:set-claude-binary', path),
  pickDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:pick-directory'),
  openPathInFinder: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke('shell:open-path', targetPath),
  /** Selects the file (or folder) in a Finder window, without opening it. */
  showInFolder: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke('shell:show-in-folder', targetPath),

  // Attachments: files go by their path on this Mac, as in Claude.app
  /** A dropped or pasted file's path, or '' for data that has none (e.g. from a web page). */
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  /** The attach dialog: files and folders, several at once. */
  pickAttachments: (): Promise<PickedAttachment[]> => ipcRenderer.invoke('attachments:pick'),
  /** Files and folders by path, as attachments; paths that don't exist are left out. */
  describePaths: (paths: string[]): Promise<FileAttachment[]> =>
    ipcRenderer.invoke('attachments:describe', paths),
  /** Saves data that has no file of its own, so it can be attached by path. */
  savePastedFile: (
    data: Uint8Array,
    mimeType: string,
    name: string
  ): Promise<{ file?: FileAttachment; error?: string }> =>
    ipcRenderer.invoke('attachments:save-pasted', data, mimeType, name),

  // Multi-account pool
  listAccounts: (): Promise<AccountProfile[]> =>
    ipcRenderer.invoke('accounts:list'),
  refreshAllAccounts: (): Promise<AccountProfile[]> =>
    ipcRenderer.invoke('accounts:refresh-all'),
  createSubscriptionAccount: (
    input: CreateSubscriptionAccountInput
  ): Promise<AccountProfile> =>
    ipcRenderer.invoke('accounts:create-subscription', input),
  saveApiEndpointAccount: (
    input: SaveApiEndpointAccountInput
  ): Promise<AccountProfile> =>
    ipcRenderer.invoke('accounts:save-api-endpoint', input),
  importTokenAccounts: (
    inputs: ImportTokenAccountInput[]
  ): Promise<ImportTokenResult> =>
    ipcRenderer.invoke('accounts:import-tokens', inputs),
  loginSubscriptionAccount: (
    accountId: string
  ): Promise<{ started: boolean; error?: string; account?: AccountProfile }> =>
    ipcRenderer.invoke('accounts:login', accountId),
  renameAccount: (
    accountId: string,
    label: string
  ): Promise<AccountProfile | null> =>
    ipcRenderer.invoke('accounts:rename', accountId, label),
  removeAccount: (accountId: string): Promise<boolean> =>
    ipcRenderer.invoke('accounts:remove', accountId),
  clearAccountRateLimit: (
    accountId: string
  ): Promise<AccountProfile | null> =>
    ipcRenderer.invoke('accounts:clear-rate-limit', accountId),
  setDefaultAccount: (accountId: string): Promise<string> =>
    ipcRenderer.invoke('accounts:set-default', accountId),

  // Global unified session history
  listProjectGroups: (): Promise<ProjectGroup[]> =>
    ipcRenderer.invoke('sessions:list-groups'),
  rebuildSessionIndex: (): Promise<ProjectGroup[]> =>
    ipcRenderer.invoke('sessions:rebuild-index'),
  getSessionDetail: (
    sessionId: string
  ): Promise<SessionDetailPayload | null> =>
    ipcRenderer.invoke('sessions:detail', sessionId),
  bindSessionAccount: (
    sessionId: string,
    accountId: string
  ): Promise<boolean> =>
    ipcRenderer.invoke('sessions:bind-account', sessionId, accountId),
  renameSession: (
    sessionId: string,
    projectSlug: string,
    title: string
  ): Promise<boolean> =>
    ipcRenderer.invoke('sessions:rename', sessionId, projectSlug, title),

  // Gemini (agy) and Codex accounts and models
  getVendorModels: (): Promise<VendorModelCatalog> => ipcRenderer.invoke('vendor:models'),
  createVendorAccount: (
    vendor: 'gemini' | 'codex',
    label: string
  ): Promise<AccountProfile> => ipcRenderer.invoke('vendor:create-account', vendor, label),
  loginVendorAccount: (accountId: string): Promise<{ started: boolean; error?: string }> =>
    ipcRenderer.invoke('vendor:login', accountId),
  /** Reads a Codex account's quota again now (every account's when none is given); the result comes with the account list. */
  refreshVendorQuota: (accountId?: string): Promise<boolean> =>
    ipcRenderer.invoke('vendor:refresh-quota', accountId),
  onVendorLoginResult: (cb: (result: VendorLoginResult) => void): (() => void) => {
    const handler = (_e: unknown, result: VendorLoginResult): void => cb(result)
    ipcRenderer.on('vendor:login-result', handler)
    return () => ipcRenderer.removeListener('vendor:login-result', handler)
  },
  onVendorModelsUpdated: (cb: (catalog: VendorModelCatalog) => void): (() => void) => {
    const handler = (_e: unknown, catalog: VendorModelCatalog): void => cb(catalog)
    ipcRenderer.on('vendor:models-updated', handler)
    return () => ipcRenderer.removeListener('vendor:models-updated', handler)
  },

  // Execution & Interactive Approvals / AskUserQuestion
  sendPrompt: (payload: SendPromptPayload): Promise<SendPromptResult> =>
    ipcRenderer.invoke('runner:send-prompt', payload),
  /** Hands a message to the tab's running turn; false if that turn is already finishing. */
  pushPrompt: (payload: PushPromptPayload): Promise<boolean> =>
    ipcRenderer.invoke('runner:push-prompt', payload),
  interruptTab: (tabId: string): Promise<boolean> =>
    ipcRenderer.invoke('runner:interrupt', tabId),
  resolvePermission: (decision: PermissionDecisionInput): Promise<boolean> =>
    ipcRenderer.invoke('runner:resolve-permission', decision),
  resolveAskQuestion: (answer: AskQuestionAnswerInput): Promise<boolean> =>
    ipcRenderer.invoke('runner:resolve-question', answer),
  /** Remembers a tab's mode for its session and switches its running turn right away. */
  setPermissionMode: (input: SetPermissionModeInput): Promise<SetPermissionModeResult> =>
    ipcRenderer.invoke('runner:set-permission-mode', input),

  // File snapshots rollback
  rollbackSnapshot: (
    sessionId: string,
    messageId: string
  ): Promise<{
    ok: boolean
    restoredCount: number
    removedNewCount: number
    errors: string[]
  }> => ipcRenderer.invoke('snapshots:rollback', sessionId, messageId),

  // Agent Teams
  listAgentTeams: (): Promise<AgentTeamSnapshot[]> =>
    ipcRenderer.invoke('teams:list'),

  // Official Claude.app Sidebar Sync Bridge Plugin
  getDesktopBridgeStatus: (): Promise<DesktopBridgeStatus> =>
    ipcRenderer.invoke('bridge:status'),
  runDesktopBridgeAction: (
    action: 'install' | 'sync' | 'stop'
  ): Promise<DesktopBridgeStatus> =>
    ipcRenderer.invoke('bridge:action', action),
  setDesktopBridgeEnabled: (enabled: boolean): Promise<DesktopBridgeStatus> =>
    ipcRenderer.invoke('bridge:set-enabled', enabled),

  // Git Diff & Worktree
  getGitStatusAndDiff: (cwd: string): Promise<GitStatusSummary> =>
    ipcRenderer.invoke('git:status-diff', cwd),
  listWorktrees: (repoCwd: string): Promise<WorktreeInfo[]> =>
    ipcRenderer.invoke('git:list-worktrees', repoCwd),
  createWorktree: (
    input: WorktreeCreateInput
  ): Promise<{
    ok: boolean
    worktreePath?: string
    branch?: string
    error?: string
  }> => ipcRenderer.invoke('git:create-worktree', input),

  // PTY Terminal
  openPty: (
    ptyId: string,
    cwd: string,
    accountId: string
  ): Promise<{ backlog: string }> =>
    ipcRenderer.invoke('pty:open', ptyId, cwd, accountId),
  writePty: (ptyId: string, data: string): void =>
    ipcRenderer.send('pty:write', ptyId, data),
  resizePty: (ptyId: string, cols: number, rows: number): void =>
    ipcRenderer.send('pty:resize', ptyId, cols, rows),
  killPty: (ptyId: string): Promise<boolean> =>
    ipcRenderer.invoke('pty:kill', ptyId),

  /** What the window did with a chat's request (see onAgentRequest). */
  answerAgentRequest: (result: AgentRequestResult): Promise<boolean> =>
    ipcRenderer.invoke('agent:answer', result),

  // Subscriptions
  /** A chat asks, through AgentHub's chat tools, for a turn in another chat or a new chat. */
  onAgentRequest: (cb: (req: AgentRequest) => void): (() => void) => {
    const handler = (_e: unknown, req: AgentRequest): void => cb(req)
    ipcRenderer.on('agent:request', handler)
    return () => ipcRenderer.removeListener('agent:request', handler)
  },
  onStreamEvent: (cb: (evt: StreamEventEnvelope) => void): (() => void) => {
    const handler = (_e: unknown, evt: StreamEventEnvelope): void => cb(evt)
    ipcRenderer.on('stream:event', handler)
    return () => ipcRenderer.removeListener('stream:event', handler)
  },
  onAccountsUpdated: (cb: (accounts: AccountProfile[]) => void): (() => void) => {
    const handler = (_e: unknown, list: AccountProfile[]): void => cb(list)
    ipcRenderer.on('accounts:updated', handler)
    return () => ipcRenderer.removeListener('accounts:updated', handler)
  },
  onSessionsUpdated: (cb: (groups: ProjectGroup[]) => void): (() => void) => {
    const handler = (_e: unknown, groups: ProjectGroup[]): void => cb(groups)
    ipcRenderer.on('sessions:updated', handler)
    return () => ipcRenderer.removeListener('sessions:updated', handler)
  },
  onTeamsUpdated: (
    cb: (teams: AgentTeamSnapshot[]) => void
  ): (() => void) => {
    const handler = (_e: unknown, teams: AgentTeamSnapshot[]): void => cb(teams)
    ipcRenderer.on('teams:updated', handler)
    return () => ipcRenderer.removeListener('teams:updated', handler)
  },
  onPtyData: (
    cb: (payload: { ptyId: string; chunk: string }) => void
  ): (() => void) => {
    const handler = (
      _e: unknown,
      payload: { ptyId: string; chunk: string }
    ): void => cb(payload)
    ipcRenderer.on('pty:data', handler)
    return () => ipcRenderer.removeListener('pty:data', handler)
  }
}

contextBridge.exposeInMainWorld('agentHub', agentHubApi)
