import { existsSync, lstatSync, mkdirSync, rmSync } from 'fs'
import { execFile, spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { homedir } from 'os'
import { basename, join } from 'path'
import { app, safeStorage, shell } from 'electron'
import type {
  AccountKind,
  AccountProfile,
  AccountQuota,
  CreateSubscriptionAccountInput,
  ImportTokenAccountInput,
  SaveApiEndpointAccountInput
} from '@shared/types'
import { maskSecret, parseTokenText } from '@shared/tokenText'
import { buildEnhancedPath, resolveClaudeBinary } from './claudeBinary'
import { claudeQuotaFrom } from './claudeUsage'
import { readJsonWithRecovery, writeJsonAtomic } from './jsonStore'
import {
  linkSharedDir,
  linkSharedFile,
  SHARED_FILES,
  SHARED_SUBDIRS,
  slotLinksHealthy
} from './slotLinks'

const PALETTE = [
  '#D97757',
  '#2563EB',
  '#059669',
  '#7C3AED',
  '#D97706',
  '#DB2777',
  '#0891B2'
]

export interface StoredAccountRecord {
  id: string
  label: string
  kind: AccountKind
  color: string
  configDir: string
  isDefaultHome?: boolean
  loggedIn: boolean
  email?: string
  subscriptionType?: string
  orgName?: string
  authMethod?: string
  baseUrl?: string
  encryptedTokenBase64?: string
  plainFallbackToken?: string
  maskedToken?: string
  defaultModel?: string
  smallFastModel?: string
  rateLimitedUntil?: number | null
  lastRateLimitMessage?: string | null
  lastUsedAt?: number
  createdAt: number
  tokenMode?: 'oauth' | 'api_key'
  tokenFingerprint?: string
  /** What Claude Code last reported about this login's quota windows during a turn. */
  quota?: AccountQuota
}

interface RegistryFile {
  version: 1
  activeDefaultAccountId: string | null
  customClaudeBinaryPath?: string | null
  accounts: StoredAccountRecord[]
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  // Strip ANSI escape codes and locate outer {...}
  const stripped = raw.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  try {
    return JSON.parse(stripped.slice(start, end + 1))
  } catch {
    return null
  }
}

export class AccountPoolManager {
  private readonly claudeHomeDir: string
  private readonly appDataRoot: string
  private readonly accountsRoot: string
  private readonly registryPath: string
  private registry: RegistryFile

  constructor() {
    this.claudeHomeDir = join(homedir(), '.claude')
    this.appDataRoot = join(app.getPath('userData'))
    this.accountsRoot = join(this.appDataRoot, 'accounts')
    this.registryPath = join(this.appDataRoot, 'accounts-registry.json')

    mkdirSync(this.appDataRoot, { recursive: true })
    mkdirSync(this.accountsRoot, { recursive: true })
    this.ensureClaudeHomeSharedDirs()
    this.registry = this.loadOrInitRegistry()
    this.ensureAllAccountSymlinks()
  }

  public getClaudeHomeDir(): string {
    return this.claudeHomeDir
  }

  public getAppDataRoot(): string {
    return this.appDataRoot
  }

  public getCustomBinaryPath(): string | null {
    return this.registry.customClaudeBinaryPath || null
  }

  public setCustomBinaryPath(binaryPath: string | null): void {
    this.registry.customClaudeBinaryPath = binaryPath?.trim() || null
    this.saveRegistry()
  }

  private ensureClaudeHomeSharedDirs(): void {
    mkdirSync(this.claudeHomeDir, { recursive: true })
    for (const sub of SHARED_SUBDIRS) {
      mkdirSync(join(this.claudeHomeDir, sub), { recursive: true })
    }
  }

  private loadOrInitRegistry(): RegistryFile {
    const isRegistry = (v: unknown): v is RegistryFile => {
      const accounts = (v as RegistryFile | null)?.accounts
      return Array.isArray(accounts) && accounts.length > 0
    }
    // An unreadable registry is moved aside (never overwritten) and the last good copy is used
    const loaded = readJsonWithRecovery(this.registryPath, isRegistry)
    if (loaded.corruptCopyPath) {
      console.warn(
        `[accounts] accounts-registry.json was unreadable; moved to ${loaded.corruptCopyPath}` +
          (loaded.recoveredFromBackup ? ', restored the previous version' : '')
      )
    }
    if (loaded.value) {
      if (loaded.recoveredFromBackup) writeJsonAtomic(this.registryPath, loaded.value)
      return loaded.value
    }

    // Seed default slot pointing to ~/.claude so existing CLI login/config works out of the box
    const defaultAccount: StoredAccountRecord = {
      id: 'acct_default_home',
      label: '主槽位 (~/.claude)',
      kind: 'subscription',
      color: PALETTE[0],
      configDir: this.claudeHomeDir,
      isDefaultHome: true,
      loggedIn: false,
      createdAt: Date.now(),
      lastUsedAt: Date.now()
    }

    const initial: RegistryFile = {
      version: 1,
      activeDefaultAccountId: defaultAccount.id,
      customClaudeBinaryPath: null,
      accounts: [defaultAccount]
    }
    writeJsonAtomic(this.registryPath, initial)
    return initial
  }

  private saveRegistry(): void {
    writeJsonAtomic(this.registryPath, this.registry)
  }

  /**
   * Ensures an isolated CLAUDE_CONFIG_DIR shares ~/.claude's history, plans, agents, commands,
   * settings.json and CLAUDE.md via symlinks, while keeping its own `.claude.json` and macOS
   * Keychain credential slot isolated. Anything already in the slot is merged or backed up,
   * never deleted.
   */
  public ensureAccountSlotSymlinks(configDir: string): boolean {
    this.ensureClaudeHomeSharedDirs()
    if (configDir === this.claudeHomeDir) {
      return true
    }

    mkdirSync(configDir, { recursive: true })
    const ctx = {
      backupRoot: join(this.appDataRoot, 'slot-backups'),
      slotName: basename(configDir)
    }
    let allHealthy = true
    for (const sub of SHARED_SUBDIRS) {
      if (!linkSharedDir(this.claudeHomeDir, configDir, sub, ctx)) allHealthy = false
    }
    for (const file of SHARED_FILES) {
      if (!linkSharedFile(this.claudeHomeDir, configDir, file, ctx)) allHealthy = false
    }
    return allHealthy
  }

  private ensureAllAccountSymlinks(): void {
    for (const acct of this.registry.accounts) {
      this.ensureAccountSlotSymlinks(acct.configDir)
    }
  }

  private encryptSecret(plain: string): {
    encryptedTokenBase64?: string
    plainFallbackToken?: string
  } {
    if (safeStorage.isEncryptionAvailable()) {
      const buf = safeStorage.encryptString(plain)
      return { encryptedTokenBase64: buf.toString('base64') }
    }
    return { plainFallbackToken: plain }
  }

  private decryptSecret(record: StoredAccountRecord): string | null {
    if (record.encryptedTokenBase64 && safeStorage.isEncryptionAvailable()) {
      try {
        return safeStorage.decryptString(
          Buffer.from(record.encryptedTokenBase64, 'base64')
        )
      } catch {
        return null
      }
    }
    return record.plainFallbackToken || null
  }

  private toPublicProfile(record: StoredAccountRecord): AccountProfile {
    // Auto-clear expired rate limits
    if (record.rateLimitedUntil && record.rateLimitedUntil <= Date.now()) {
      record.rateLimitedUntil = null
      record.lastRateLimitMessage = null
    }
    const symlinksHealthy = this.checkSymlinksHealthy(record.configDir)
    const usesStoredToken =
      record.kind === 'api_endpoint' || record.kind === 'oauth_token'
    const hasToken = Boolean(
      record.encryptedTokenBase64 || record.plainFallbackToken
    )
    const profile: AccountProfile = {
      id: record.id,
      label: record.label,
      kind: record.kind,
      color: record.color,
      configDir: record.configDir,
      isDefaultHome: record.isDefaultHome,
      loggedIn: usesStoredToken ? hasToken : record.loggedIn,
      email: record.email,
      subscriptionType: record.subscriptionType,
      orgName: record.orgName,
      authMethod: record.authMethod,
      baseUrl: record.baseUrl,
      hasToken,
      maskedToken: record.maskedToken,
      defaultModel: record.defaultModel,
      smallFastModel: record.smallFastModel,
      rateLimitedUntil: record.rateLimitedUntil ?? null,
      lastRateLimitMessage: record.lastRateLimitMessage ?? null,
      lastUsedAt: record.lastUsedAt,
      symlinksHealthy,
      createdAt: record.createdAt,
      tokenMode: record.tokenMode,
      quota: record.quota ?? null
    }
    return profile
  }

  private checkSymlinksHealthy(configDir: string): boolean {
    if (configDir === this.claudeHomeDir) return true
    return slotLinksHealthy(this.claudeHomeDir, configDir)
  }

  public listAccounts(): AccountProfile[] {
    return this.registry.accounts.map((r) => this.toPublicProfile(r))
  }

  public getAccountById(accountId?: string | null): AccountProfile | null {
    const found =
      this.registry.accounts.find((a) => a.id === accountId) ||
      this.registry.accounts.find(
        (a) => a.id === this.registry.activeDefaultAccountId
      ) ||
      this.registry.accounts[0]
    return found ? this.toPublicProfile(found) : null
  }

  public getDefaultAccountId(): string {
    return (
      this.registry.activeDefaultAccountId ||
      this.registry.accounts[0]?.id ||
      'acct_default_home'
    )
  }

  public setDefaultAccountId(accountId: string): void {
    if (this.registry.accounts.some((a) => a.id === accountId)) {
      this.registry.activeDefaultAccountId = accountId
      this.saveRegistry()
    }
  }

  /**
   * Build isolated runtime environment variables for spawning `claude` or PTY under a given account slot.
   */
  public buildAccountRuntimeEnv(accountId: string): Record<string, string> {
    const record =
      this.registry.accounts.find((a) => a.id === accountId) ||
      this.registry.accounts[0]
    if (!record) {
      return {
        ...(process.env as Record<string, string>),
        PATH: buildEnhancedPath(),
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1'
      }
    }

    this.ensureAccountSlotSymlinks(record.configDir)

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PATH: buildEnhancedPath(),
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1'
    }

    // Always set CLAUDE_CONFIG_DIR explicitly so Keychain slot stays deterministic
    env.CLAUDE_CONFIG_DIR = record.configDir

    if (record.kind === 'api_endpoint') {
      const token = this.decryptSecret(record)
      if (record.baseUrl) {
        env.ANTHROPIC_BASE_URL = record.baseUrl
      }
      if (token) {
        env.ANTHROPIC_AUTH_TOKEN = token
        env.ANTHROPIC_API_KEY = token
      }
      if (record.defaultModel) {
        env.ANTHROPIC_MODEL = record.defaultModel
      }
      if (record.smallFastModel) {
        env.ANTHROPIC_SMALL_FAST_MODEL = record.smallFastModel
      }
    } else if (this.isTokenSlot(record)) {
      // Token-based slot: use only its own token and ignore any ambient credentials/endpoints.
      delete env.ANTHROPIC_API_KEY
      delete env.ANTHROPIC_AUTH_TOKEN
      delete env.ANTHROPIC_BASE_URL
      delete env.CLAUDE_CODE_OAUTH_TOKEN
      const token = this.slotToken(record)
      if (token) {
        if (record.tokenMode === 'api_key') {
          env.ANTHROPIC_API_KEY = token
        } else {
          env.CLAUDE_CODE_OAUTH_TOKEN = token
        }
      }
    } else {
      // Subscription account: strip any ambient API key overrides so OAuth subscription quota is used cleanly
      delete env.ANTHROPIC_API_KEY
      delete env.ANTHROPIC_AUTH_TOKEN
      delete env.ANTHROPIC_BASE_URL
      delete env.CLAUDE_CODE_OAUTH_TOKEN
    }

    return env
  }

  /** Slots that run on a stored token instead of a Keychain login. */
  private isTokenSlot(record: StoredAccountRecord): boolean {
    return record.kind === 'oauth_token'
  }

  private slotToken(record: StoredAccountRecord): string | null {
    return this.decryptSecret(record)
  }

  /**
   * Imports one or more long-lived tokens (e.g. `claude setup-token` output, or `.env` files with
   * `CLAUDE_CODE_OAUTH_TOKEN=` / `ANTHROPIC_API_KEY=` lines). Each token becomes its own account slot
   * sharing the global `~/.claude/projects` history. Duplicate tokens are skipped.
   */
  public importTokenAccounts(inputs: ImportTokenAccountInput[]): {
    imported: AccountProfile[]
    skipped: Array<{ source: string; reason: string }>
  } {
    const imported: AccountProfile[] = []
    const skipped: Array<{ source: string; reason: string }> = []
    const knownFingerprints = new Set(
      this.registry.accounts
        .map((a) => a.tokenFingerprint)
        .filter((f): f is string => Boolean(f))
    )

    for (const input of inputs) {
      const source = input.label.trim() || '未命名'
      const parsedTokens = parseTokenText(input.token)
      if (parsedTokens.length === 0) {
        skipped.push({ source, reason: '没有识别到令牌' })
        continue
      }

      parsedTokens.forEach((parsed, idx) => {
        const fingerprint = createHash('sha256')
          .update(parsed.token)
          .digest('hex')
          .slice(0, 16)
        const label =
          parsedTokens.length > 1 ? `${source} #${idx + 1}` : source
        if (knownFingerprints.has(fingerprint)) {
          skipped.push({ source: label, reason: '这个令牌已经导入过' })
          return
        }
        knownFingerprints.add(fingerprint)

        const id = `acct_tok_${randomUUID().slice(0, 8)}`
        const configDir = join(this.accountsRoot, id)
        this.ensureAccountSlotSymlinks(configDir)
        const enc = this.encryptSecret(parsed.token)

        const record: StoredAccountRecord = {
          id,
          label,
          kind: 'oauth_token',
          color: PALETTE[this.registry.accounts.length % PALETTE.length],
          configDir,
          loggedIn: true,
          encryptedTokenBase64: enc.encryptedTokenBase64,
          plainFallbackToken: enc.plainFallbackToken,
          maskedToken: maskSecret(parsed.token),
          tokenMode: parsed.mode,
          tokenFingerprint: fingerprint,
          createdAt: Date.now()
        }
        this.registry.accounts.push(record)
        imported.push(this.toPublicProfile(record))
      })
    }

    if (imported.length > 0) this.saveRegistry()
    return { imported, skipped }
  }

  public createSubscriptionAccount(
    input: CreateSubscriptionAccountInput
  ): AccountProfile {
    const id = `acct_${randomUUID().slice(0, 8)}`
    const configDir = join(this.accountsRoot, id)
    this.ensureAccountSlotSymlinks(configDir)

    const color =
      input.color || PALETTE[this.registry.accounts.length % PALETTE.length]
    const record: StoredAccountRecord = {
      id,
      label: input.label.trim() || `Claude 账号 ${this.registry.accounts.length + 1}`,
      kind: 'subscription',
      color,
      configDir,
      loggedIn: false,
      email: input.emailHint?.trim() || undefined,
      createdAt: Date.now()
    }

    this.registry.accounts.push(record)
    this.saveRegistry()
    return this.toPublicProfile(record)
  }

  public saveApiEndpointAccount(
    input: SaveApiEndpointAccountInput
  ): AccountProfile {
    const existing = input.id
      ? this.registry.accounts.find((a) => a.id === input.id)
      : undefined

    if (existing) {
      existing.label = input.label.trim() || existing.label
      existing.baseUrl = input.baseUrl.trim()
      existing.defaultModel = input.defaultModel?.trim() || undefined
      existing.smallFastModel = input.smallFastModel?.trim() || undefined
      if (input.color) existing.color = input.color
      if (input.apiToken && input.apiToken.trim()) {
        const enc = this.encryptSecret(input.apiToken.trim())
        existing.encryptedTokenBase64 = enc.encryptedTokenBase64
        existing.plainFallbackToken = enc.plainFallbackToken
        existing.maskedToken = maskSecret(input.apiToken.trim())
        existing.loggedIn = true
      }
      this.ensureAccountSlotSymlinks(existing.configDir)
      this.saveRegistry()
      return this.toPublicProfile(existing)
    }

    const id = `acct_api_${randomUUID().slice(0, 8)}`
    const configDir = join(this.accountsRoot, id)
    this.ensureAccountSlotSymlinks(configDir)

    const tokenClean = input.apiToken?.trim() || ''
    const enc = tokenClean ? this.encryptSecret(tokenClean) : {}

    const record: StoredAccountRecord = {
      id,
      label: input.label.trim() || '备用兼容 API',
      kind: 'api_endpoint',
      color:
        input.color || PALETTE[this.registry.accounts.length % PALETTE.length],
      configDir,
      loggedIn: Boolean(tokenClean),
      baseUrl: input.baseUrl.trim(),
      encryptedTokenBase64: enc.encryptedTokenBase64,
      plainFallbackToken: enc.plainFallbackToken,
      maskedToken: tokenClean ? maskSecret(tokenClean) : undefined,
      defaultModel: input.defaultModel?.trim() || undefined,
      smallFastModel: input.smallFastModel?.trim() || undefined,
      createdAt: Date.now()
    }

    this.registry.accounts.push(record)
    this.saveRegistry()
    return this.toPublicProfile(record)
  }

  public renameAccount(accountId: string, label: string): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return null
    rec.label = label.trim() || rec.label
    this.saveRegistry()
    return this.toPublicProfile(rec)
  }

  public removeAccount(accountId: string): boolean {
    const idx = this.registry.accounts.findIndex((a) => a.id === accountId)
    if (idx === -1) return false
    const rec = this.registry.accounts[idx]
    if (rec.isDefaultHome) return false

    this.registry.accounts.splice(idx, 1)
    if (this.registry.activeDefaultAccountId === accountId) {
      this.registry.activeDefaultAccountId = this.registry.accounts[0]?.id || null
    }
    this.saveRegistry()

    // Remove only the isolated slot wrapper (never follow symlinks into ~/.claude!)
    if (rec.configDir !== this.claudeHomeDir && existsSync(rec.configDir)) {
      // Anything the slot kept in its own folders moves into ~/.claude first; if that
      // fails, the slot folder is left on disk rather than deleted with its content
      const migrated = this.ensureAccountSlotSymlinks(rec.configDir)
      for (const name of [...SHARED_SUBDIRS, ...SHARED_FILES]) {
        const linkPath = join(rec.configDir, name)
        try {
          if (lstatSync(linkPath).isSymbolicLink()) rmSync(linkPath, { force: true })
        } catch {
          // Not there
        }
      }
      if (migrated) {
        try {
          rmSync(rec.configDir, { recursive: true, force: true })
        } catch {
          // Ignore
        }
      }
    }
    return true
  }

  public async refreshAccountAuthStatus(
    accountId: string
  ): Promise<AccountProfile | null> {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return null
    this.ensureAccountSlotSymlinks(rec.configDir)

    if (rec.kind === 'api_endpoint') {
      return this.toPublicProfile(rec)
    }

    const bin = resolveClaudeBinary(this.getCustomBinaryPath())
    if (!bin.found || !bin.binaryPath) {
      return this.toPublicProfile(rec)
    }

    const env = this.buildAccountRuntimeEnv(rec.id)
    return new Promise((resolve) => {
      execFile(
        bin.binaryPath!,
        ['auth', 'status', '--json'],
        { env, timeout: 8000 },
        (_err, stdout, stderr) => {
          const parsed = extractJsonObject(`${stdout || ''}\n${stderr || ''}`)
          if (parsed) {
            rec.loggedIn = Boolean(parsed.loggedIn)
            if (typeof parsed.email === 'string' && parsed.email) {
              rec.email = parsed.email
            }
            if (
              typeof parsed.subscriptionType === 'string' &&
              parsed.subscriptionType
            ) {
              rec.subscriptionType = parsed.subscriptionType
            }
            if (typeof parsed.orgName === 'string' && parsed.orgName) {
              rec.orgName = parsed.orgName
            }
            if (typeof parsed.authMethod === 'string') {
              rec.authMethod = parsed.authMethod
            }
            this.saveRegistry()
          }
          resolve(this.toPublicProfile(rec))
        }
      )
    })
  }

  public async refreshAllAuthStatuses(): Promise<AccountProfile[]> {
    await Promise.all(
      this.registry.accounts.map((a) => this.refreshAccountAuthStatus(a.id))
    )
    return this.listAccounts()
  }

  /**
   * Launches one-time browser OAuth login (`claude auth login --claudeai`) for a specific account slot.
   * Stores refresh credentials into that slot's dedicated macOS Keychain entry so future switches are 0ms.
   */
  public async triggerSubscriptionLogin(
    accountId: string,
    onProgress?: (acct: AccountProfile) => void
  ): Promise<{ started: boolean; error?: string; account?: AccountProfile }> {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return { started: false, error: '账号槽位不存在' }

    const bin = resolveClaudeBinary(this.getCustomBinaryPath())
    if (!bin.found || !bin.binaryPath) {
      return { started: false, error: '未检测到本机 claude 二进制文件' }
    }

    this.ensureAccountSlotSymlinks(rec.configDir)
    const env = this.buildAccountRuntimeEnv(rec.id)
    const args = ['auth', 'login', '--claudeai']
    if (rec.email) {
      args.push('--email', rec.email)
    }

    const child = spawn(bin.binaryPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let openedUrl = false
    const handleChunk = (buf: Buffer): void => {
      const text = buf.toString('utf8')
      const urlMatch = text.match(/https:\/\/claude\.ai\/[^\s"'<>]+/)
      if (urlMatch && !openedUrl) {
        openedUrl = true
        shell.openExternal(urlMatch[0]).catch(() => {})
      }
    }

    child.stdout?.on('data', handleChunk)
    child.stderr?.on('data', handleChunk)

    child.on('close', async () => {
      const updated = await this.refreshAccountAuthStatus(accountId)
      if (updated && onProgress) {
        onProgress(updated)
      }
    })

    return {
      started: true,
      account: this.toPublicProfile(rec)
    }
  }

  public markAccountUsed(accountId: string): void {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return
    rec.lastUsedAt = Date.now()
    this.saveRegistry()
  }

  public markAccountRateLimited(
    accountId: string,
    message: string,
    resetAt?: number | null
  ): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return null
    rec.rateLimitedUntil = resetAt || Date.now() + 30 * 60 * 1000
    rec.lastRateLimitMessage = message
    this.saveRegistry()
    return this.toPublicProfile(rec)
  }

  /**
   * Claude Code reported the quota windows of the login a turn ran on. Kept only for a slot
   * with one fixed login (a subscription, an imported token): on any other the account
   * behind it can change from turn to turn. Returns whether anything was recorded.
   */
  public noteClaudeQuota(accountId: string, rateLimitInfo: unknown): boolean {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec || (rec.kind !== 'subscription' && rec.kind !== 'oauth_token')) return false
    const next = claudeQuotaFrom(rateLimitInfo, rec.quota)
    if (!next) return false
    rec.quota = next
    this.saveRegistry()
    return true
  }

  public clearAccountRateLimit(accountId: string): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === accountId)
    if (!rec) return null
    rec.rateLimitedUntil = null
    rec.lastRateLimitMessage = null
    this.saveRegistry()
    return this.toPublicProfile(rec)
  }

  /**
   * Picks the next ready account when the active account hits a Rate Limit / Usage Limit.
   * Priority:
   * 1. Logged-in subscription accounts not currently rate-limited
   * 2. Configured API fallback accounts (DeepSeek / Zhipu GLM) not rate-limited
   */
  public pickNextRelayAccount(excludeAccountId: string): AccountProfile | null {
    const now = Date.now()
    const profiles = this.listAccounts()
    const claudeLoginKinds: AccountKind[] = ['subscription', 'oauth_token']

    const readySub = profiles.find(
      (a) =>
        a.id !== excludeAccountId &&
        claudeLoginKinds.includes(a.kind) &&
        a.loggedIn &&
        (!a.rateLimitedUntil || a.rateLimitedUntil <= now)
    )
    if (readySub) return readySub

    const readyApi = profiles.find(
      (a) =>
        a.id !== excludeAccountId &&
        a.kind === 'api_endpoint' &&
        a.loggedIn &&
        (!a.rateLimitedUntil || a.rateLimitedUntil <= now)
    )
    if (readyApi) return readyApi

    // A slot whose login status hasn't been refreshed yet may still work; one that is
    // known to be rate-limited won't, so it is never suggested
    const anyOther = profiles.find(
      (a) =>
        a.id !== excludeAccountId &&
        (!a.rateLimitedUntil || a.rateLimitedUntil <= now)
    )
    return anyOther || null
  }
}
