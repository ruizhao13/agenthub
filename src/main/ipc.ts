import { BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import { homedir } from 'os'
import { join } from 'path'
import type {
  AccountProfile,
  AgentRequestResult,
  AskQuestionAnswerInput,
  CreateSubscriptionAccountInput,
  EnvironmentOverview,
  ImportTokenAccountInput,
  PermissionDecisionInput,
  SaveApiEndpointAccountInput,
  PushPromptPayload,
  SendPromptPayload,
  SetPermissionModeInput,
  StreamEventEnvelope,
  WorktreeCreateInput
} from '@shared/types'
import { AccountPoolManager } from './services/accountPool'
import { AgentTeamsWatcher } from './services/agentTeams'
import { ChatTools } from './services/chatTools'
import {
  describeAttachmentPaths,
  pickedAttachments,
  savePastedFile
} from './services/attachments'
import { resolveClaudeBinary } from './services/claudeBinary'
import { CodexQuotaService } from './services/codexQuota'
import { DesktopBridgeService } from './services/desktopBridgeService'
import { GitService } from './services/gitService'
import { PtyTerminalService } from './services/ptyService'
import { SessionIndexService } from './services/sessionIndex'
import { ClaudeSessionRunner } from './services/sessionRunner'
import { SnapshotRollbackService } from './services/snapshotRollback'
import { VendorAccountsManager, type ExternalVendor } from './services/vendorAccounts'
import { VendorSessionRunner } from './services/vendorRunner'
import { VendorSessionStore } from './services/vendorSessions'

let listVendorAccounts: (() => AccountProfile[]) | null = null

/** Claude accounts followed by the Gemini and Codex ones. */
function withVendorAccounts(claudeAccounts: AccountProfile[]): AccountProfile[] {
  const claudeOnly = claudeAccounts.filter((a) => !a.vendor || a.vendor === 'claude')
  return listVendorAccounts ? [...claudeOnly, ...listVendorAccounts()] : claudeOnly
}

function broadcast(channel: string, payload: unknown): void {
  // Every account list the window gets also carries the Gemini/Codex accounts, whoever sends it
  const out =
    channel === 'accounts:updated' && Array.isArray(payload)
      ? withVendorAccounts(payload as AccountProfile[])
      : payload
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, out)
    }
  }
}

/** Sends to one window only, since a request must be carried out once; false when none is open. */
function sendToWindow(channel: string, payload: unknown): boolean {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
  if (!win) return false
  win.webContents.send(channel, payload)
  return true
}

export interface CoreServices {
  accountPool: AccountPoolManager
  sessionIndex: SessionIndexService
  runner: ClaudeSessionRunner
  snapshots: SnapshotRollbackService
  teams: AgentTeamsWatcher
  git: GitService
  pty: PtyTerminalService
  vendorAccounts: VendorAccountsManager
  vendorRunner: VendorSessionRunner
}

export function registerIpcHandlers(): CoreServices {
  const accountPool = new AccountPoolManager()
  const sessionIndex = new SessionIndexService(accountPool)
  const git = new GitService()
  const snapshots = new SnapshotRollbackService(accountPool, sessionIndex)
  const teams = new AgentTeamsWatcher(accountPool)
  const pty = new PtyTerminalService(accountPool)
  const desktopBridge = new DesktopBridgeService()

  const runner = new ClaudeSessionRunner(
    accountPool,
    sessionIndex,
    git,
    (evt: StreamEventEnvelope) => broadcast('stream:event', evt),
    () => broadcast('accounts:updated', accountPool.listAccounts()),
    () => broadcast('sessions:updated', sessionIndex.listProjectGroups())
  )

  // Claude chats that open, message and read other chats: the turns they ask for run in the
  // window, in tabs it opens in the background
  const chatTools = new ChatTools(
    sessionIndex,
    (req) => sendToWindow('agent:request', req),
    () => broadcast('sessions:updated', sessionIndex.listProjectGroups())
  )
  chatTools.attachRunner(runner)
  runner.setChatTools(chatTools)

  // Gemini (agy) and Codex: their own accounts, chat records and runner
  const vendorAccounts = new VendorAccountsManager(accountPool.getAppDataRoot(), () =>
    broadcast('vendor:models-updated', vendorAccounts.getModelCatalog())
  )
  listVendorAccounts = () => vendorAccounts.list()
  const vendorSessions = new VendorSessionStore(
    join(accountPool.getAppDataRoot(), 'vendor-sessions')
  )
  sessionIndex.attachVendorSources(vendorSessions, () => vendorAccounts.list())
  const vendorRunner = new VendorSessionRunner(
    vendorAccounts,
    vendorSessions,
    sessionIndex,
    git,
    (evt: StreamEventEnvelope) => broadcast('stream:event', evt),
    () => broadcast('accounts:updated', accountPool.listAccounts()),
    () => broadcast('sessions:updated', sessionIndex.listProjectGroups())
  )

  // Codex quota in the background: costs no quota and keeps each login from running out
  const codexQuota = new CodexQuotaService(
    vendorAccounts,
    (accountId) => vendorRunner.isAccountBusy(accountId),
    () => broadcast('accounts:updated', accountPool.listAccounts()),
    join(homedir(), '.agenthub', 'signin', 'codex')
  )
  vendorRunner.setCodexQuota(codexQuota)
  codexQuota.start()

  sessionIndex.startWatching((groups) => {
    broadcast('sessions:updated', groups)
  })

  // Claude chats AgentHub ran before it listed them in Claude.app; after startup, off the hot path
  setTimeout(() => {
    const listed = sessionIndex.backfillClaudeAppRecords()
    if (listed > 0) console.log(`[claude-app] Listed ${listed} earlier AgentHub chats in Claude.app`)
  }, 5000)

  teams.startWatching((teamSnapshots) => {
    broadcast('teams:updated', teamSnapshots)
  })

  // Background refresh auth statuses on boot without blocking window display.
  setTimeout(() => {
    accountPool
      .refreshAllAuthStatuses()
      .then((list) => {
        broadcast('accounts:updated', list)
      })
      .catch(() => {})
  }, 300)

  // Environment & Binary
  ipcMain.handle('env:overview', (): EnvironmentOverview => {
    return {
      claude: resolveClaudeBinary(accountPool.getCustomBinaryPath()),
      claudeHomeDir: accountPool.getClaudeHomeDir(),
      desktopSessionsDir: sessionIndex.getDesktopSessionsRoot(),
      appDataDir: accountPool.getAppDataRoot(),
      platform: process.platform
    }
  })

  ipcMain.handle('env:set-claude-binary', (_e, binaryPath: string | null) => {
    accountPool.setCustomBinaryPath(binaryPath)
    return resolveClaudeBinary(accountPool.getCustomBinaryPath())
  })

  // Directory picker & external links
  ipcMain.handle('dialog:pick-directory', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win!, {
      title: '选择项目工作目录',
      defaultPath: homedir(),
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('shell:open-path', async (_e, targetPath: string) => {
    await shell.openPath(targetPath)
    return true
  })

  ipcMain.handle('shell:show-in-folder', (_e, targetPath: string) => {
    if (typeof targetPath === 'string' && targetPath) shell.showItemInFolder(targetPath)
    return true
  })

  // Attachments go by their path on this Mac, as in Claude.app; pasted data is saved first
  ipcMain.handle('attachments:pick', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '添加文件或文件夹',
      buttonLabel: '添加',
      properties: ['openFile', 'openDirectory', 'multiSelections']
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    return pickedAttachments(result.filePaths)
  })

  ipcMain.handle('attachments:describe', (_e, paths: unknown) => describeAttachmentPaths(paths))

  ipcMain.handle('attachments:save-pasted', (_e, data: unknown, mimeType: unknown, name: unknown) =>
    savePastedFile(data, mimeType, name)
  )

  // Account Pool Management
  ipcMain.handle('accounts:list', () => withVendorAccounts(accountPool.listAccounts()))

  ipcMain.handle('accounts:refresh-all', async () => {
    const list = await accountPool.refreshAllAuthStatuses()
    broadcast('accounts:updated', list)
    return withVendorAccounts(list)
  })

  ipcMain.handle(
    'accounts:create-subscription',
    (_e, input: CreateSubscriptionAccountInput) => {
      const created = accountPool.createSubscriptionAccount(input)
      broadcast('accounts:updated', accountPool.listAccounts())
      return created
    }
  )

  ipcMain.handle(
    'accounts:save-api-endpoint',
    (_e, input: SaveApiEndpointAccountInput) => {
      const saved = accountPool.saveApiEndpointAccount(input)
      broadcast('accounts:updated', accountPool.listAccounts())
      return saved
    }
  )

  ipcMain.handle(
    'accounts:import-tokens',
    (_e, inputs: ImportTokenAccountInput[]) => {
      const result = accountPool.importTokenAccounts(inputs)
      broadcast('accounts:updated', accountPool.listAccounts())
      return result
    }
  )

  ipcMain.handle('accounts:login', async (_e, accountId: string) => {
    return accountPool.triggerSubscriptionLogin(accountId, () => {
      broadcast('accounts:updated', accountPool.listAccounts())
    })
  })

  ipcMain.handle(
    'accounts:rename',
    (_e, accountId: string, label: string) => {
      const updated = vendorAccounts.has(accountId)
        ? vendorAccounts.rename(accountId, label)
        : accountPool.renameAccount(accountId, label)
      broadcast('accounts:updated', accountPool.listAccounts())
      broadcast('sessions:updated', sessionIndex.rebuildIndex())
      return updated
    }
  )

  ipcMain.handle('accounts:remove', (_e, accountId: string) => {
    const ok = vendorAccounts.has(accountId)
      ? vendorAccounts.remove(accountId)
      : accountPool.removeAccount(accountId)
    broadcast('accounts:updated', accountPool.listAccounts())
    return ok
  })

  ipcMain.handle('accounts:clear-rate-limit', (_e, accountId: string) => {
    const updated = vendorAccounts.has(accountId)
      ? vendorAccounts.clearRateLimit(accountId)
      : accountPool.clearAccountRateLimit(accountId)
    broadcast('accounts:updated', accountPool.listAccounts())
    return updated
  })

  ipcMain.handle('accounts:set-default', (_e, accountId: string) => {
    accountPool.setDefaultAccountId(accountId)
    return accountPool.getDefaultAccountId()
  })

  // Sessions & History Index
  ipcMain.handle('sessions:list-groups', () => {
    return sessionIndex.listProjectGroups()
  })

  ipcMain.handle('sessions:rebuild-index', () => {
    const groups = sessionIndex.rebuildIndex()
    broadcast('sessions:updated', groups)
    return groups
  })

  ipcMain.handle('sessions:detail', (_e, sessionId: string) => {
    return sessionIndex.getSessionDetail(sessionId)
  })

  ipcMain.handle(
    'sessions:bind-account',
    (_e, sessionId: string, accountId: string) => {
      sessionIndex.bindSessionToAccount(sessionId, accountId)
      const groups = sessionIndex.rebuildIndex()
      broadcast('sessions:updated', groups)
      return true
    }
  )

  ipcMain.handle(
    'sessions:rename',
    (_e, sessionId: string, projectSlug: string, title: string) => {
      sessionIndex.renameSession(sessionId, projectSlug, title)
      const groups = sessionIndex.listProjectGroups()
      broadcast('sessions:updated', groups)
      return true
    }
  )

  // Session Execution, Permission Approvals & AskUserQuestion
  ipcMain.handle('runner:send-prompt', async (_e, payload: SendPromptPayload) => {
    // A tab may have run the other kind of agent before (e.g. a draft switched vendor)
    if (vendorAccounts.has(payload.accountId)) {
      await runner.interruptTab(payload.tabId)
      return vendorRunner.sendPrompt(payload)
    }
    await vendorRunner.interruptTab(payload.tabId)
    return runner.sendPrompt(payload)
  })

  // A message sent while the tab's Claude turn is still running (Gemini/Codex turns don't take one)
  ipcMain.handle('runner:push-prompt', (_e, payload: PushPromptPayload) => runner.pushPrompt(payload))

  // The window carried out (or couldn't) what a chat asked for through the chat tools
  ipcMain.handle('agent:answer', (_e, result: AgentRequestResult) => chatTools.answer(result))

  ipcMain.handle('runner:interrupt', async (_e, tabId: string) => {
    const stoppedVendor = await vendorRunner.interruptTab(tabId)
    const stoppedClaude = await runner.interruptTab(tabId)
    return stoppedVendor || stoppedClaude
  })

  // Gemini and Codex accounts and models
  ipcMain.handle('vendor:models', () => vendorAccounts.getModelCatalog())

  ipcMain.handle('vendor:create-account', (_e, vendor: ExternalVendor, label: string) => {
    if (vendor !== 'gemini' && vendor !== 'codex') throw new Error('不支持的厂商')
    const created = vendorAccounts.create(vendor, label || '')
    broadcast('accounts:updated', accountPool.listAccounts())
    return created
  })

  ipcMain.handle('vendor:login', (_e, accountId: string) => {
    return vendorAccounts.startLogin(accountId, (result) => {
      if (!result.pending) broadcast('accounts:updated', accountPool.listAccounts())
      broadcast('vendor:login-result', result)
      // Read the new login's quota right away; on a new account this also does codex's
      // one-time history indexing now, before the first turn
      if (result.ok && vendorAccounts.vendorOf(accountId) === 'codex') {
        void codexQuota.check(accountId, { first: true })
      }
    })
  })

  ipcMain.handle('vendor:refresh-quota', (_e, accountId?: string) => {
    if (accountId) void codexQuota.check(accountId, { first: true })
    else codexQuota.checkAll()
    return true
  })

  ipcMain.handle(
    'runner:resolve-permission',
    (_e, decision: PermissionDecisionInput) => {
      return runner.resolvePermission(decision)
    }
  )

  ipcMain.handle(
    'runner:resolve-question',
    (_e, answer: AskQuestionAnswerInput) => {
      return runner.resolveAskQuestion(answer)
    }
  )

  ipcMain.handle(
    'runner:set-permission-mode',
    async (_e, input: SetPermissionModeInput) => {
      const result = await runner.setPermissionMode(input)
      // The sidebar's copy carries each session's mode, which reopening it restores
      broadcast('sessions:updated', sessionIndex.listProjectGroups())
      return result
    }
  )

  // File History Snapshot Rollback
  ipcMain.handle(
    'snapshots:rollback',
    (_e, sessionId: string, messageId: string) => {
      return snapshots.rollbackToSnapshot(sessionId, messageId)
    }
  )

  // Agent Teams
  ipcMain.handle('teams:list', () => {
    return teams.listTeams()
  })

  // Official Claude.app Multi-Account Sidebar Sync Bridge (Pure Manual One-Click Mode)
  ipcMain.handle('bridge:status', () => {
    return desktopBridge.getStatus()
  })

  ipcMain.handle('bridge:action', () => {
    const status = desktopBridge.syncNow()
    const groups = sessionIndex.rebuildIndex()
    broadcast('sessions:updated', groups)
    return status
  })

  ipcMain.handle('bridge:set-enabled', () => {
    return desktopBridge.syncNow()
  })

  // Git Diff & Worktree
  ipcMain.handle('git:status-diff', (_e, cwd: string) => {
    return git.getStatusAndDiff(cwd)
  })

  ipcMain.handle('git:list-worktrees', (_e, repoCwd: string) => {
    return git.listWorktrees(repoCwd)
  })

  ipcMain.handle('git:create-worktree', (_e, input: WorktreeCreateInput) => {
    return git.createWorktree(input)
  })

  // Embedded Account-Aware PTY Debug Terminal
  ipcMain.handle(
    'pty:open',
    (_e, ptyId: string, cwd: string, accountId: string) => {
      return pty.openOrAttach(
        ptyId,
        cwd,
        accountId,
        (id, chunk) => broadcast('pty:data', { ptyId: id, chunk }),
        (id, code) => broadcast('pty:exit', { ptyId: id, code })
      )
    }
  )

  ipcMain.on('pty:write', (_e, ptyId: string, data: string) => {
    pty.write(ptyId, data)
  })

  ipcMain.on('pty:resize', (_e, ptyId: string, cols: number, rows: number) => {
    pty.resize(ptyId, cols, rows)
  })

  ipcMain.handle('pty:kill', (_e, ptyId: string) => {
    pty.kill(ptyId)
    return true
  })

  return {
    accountPool,
    sessionIndex,
    runner,
    snapshots,
    teams,
    git,
    pty,
    vendorAccounts,
    vendorRunner
  }
}
