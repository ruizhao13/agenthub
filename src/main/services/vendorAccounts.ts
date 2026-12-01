import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import type {
  AccountProfile,
  AccountQuota,
  EffortLevel,
  VendorLoginResult,
  VendorModelCatalog,
  VendorModelOption
} from '@shared/types'
import { ALL_EFFORTS, GEMINI_FALLBACK_MODELS, modelFamily, parseAgyModelList } from '@shared/vendors'
import { buildEnhancedPath } from './claudeBinary'
import { readJsonWithRecovery, writeJsonAtomic } from './jsonStore'

export type ExternalVendor = 'gemini' | 'codex'

interface VendorAccountRecord {
  id: string
  vendor: ExternalVendor
  label: string
  color: string
  /** Gemini: the HOME agy runs with. Codex: its CODEX_HOME. */
  homeDir: string
  /** Codex only: the user's own `~/.codex`, shared with the Codex app. */
  isDefaultHome?: boolean
  email?: string
  createdAt: number
  lastUsedAt?: number
  /** Used before limits were kept per model family; converted on load. */
  rateLimitedUntil?: number | null
  lastRateLimitMessage?: string | null
  /** Model family (see `modelFamily`) -> when its quota on this account comes back. */
  limits?: Record<string, { until: number; message: string }>
  /** Codex only: the last background quota check (see codexQuota.ts). */
  quota?: AccountQuota
}

interface Registry {
  accounts: VendorAccountRecord[]
}

const GEMINI_COLORS = ['#4C8DF6', '#7B61FF', '#1FA4C9', '#5468D4']
const CODEX_COLORS = ['#10A37F', '#2E8B57', '#3F9C8F', '#5F7F3A']

/** agy keeps its login in the Keychain unless it thinks it runs over SSH; then it uses files. */
const AGY_FILE_LOGIN_ENV = { SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 22' }

const GEMINI_TOKEN = ['.gemini', 'antigravity-cli', 'antigravity-oauth-token']

/** Conversation data every Gemini account folder shares, so a chat can move between accounts. */
const GEMINI_SHARED_DIRS = ['conversations', 'brain']

const AGY_CANDIDATES = [
  '/Applications/Gemini.app/Contents/Helpers/agy',
  '/Applications/Antigravity.app/Contents/Resources/bin/agy',
  join(homedir(), '.local/bin/agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy'
]

const CODEX_CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
  join(homedir(), '.local/bin/codex'),
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex'
]

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** A Codex `auth.json` that can run turns: a ChatGPT login (with its refresh token) or an API key. */
function isCodexLogin(auth: any): boolean {
  return Boolean(auth?.tokens?.refresh_token || auth?.OPENAI_API_KEY)
}

/**
 * Puts a finished Codex sign-in in place of an account's login by moving it over the old one:
 * one step, never half-written, and no second copy of the login stays behind.
 */
function installCodexLogin(fresh: string, target: string): void {
  try {
    renameSync(fresh, target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    // Another disk: copy next to the target, then swap it in
    const next = `${target}.agenthub-${process.pid}-${Date.now()}`
    copyFileSync(fresh, next)
    chmodSync(next, 0o600)
    renameSync(next, target)
  }
}

function readJsonFile(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function jwtEmail(token: unknown): string | undefined {
  if (typeof token !== 'string' || token.split('.').length !== 3) return undefined
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return typeof payload.email === 'string' ? payload.email : undefined
  } catch {
    return undefined
  }
}

/** Environment without any other vendor's credentials or endpoints. */
function cleanBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(OPENAI_|CODEX_|GEMINI_|GOOGLE_GENAI|ANTIGRAVITY_|AGY_|SSH_)/.test(k)) continue
    env[k] = v
  }
  env.PATH = buildEnhancedPath()
  return env
}

function lexists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Points `link` at `target`, replacing an old link (never a real file or folder). */
function ensureSymlink(link: string, target: string): void {
  try {
    const st = lstatSync(link)
    if (!st.isSymbolicLink()) return
    if (readlinkSync(link) === target) return
    unlinkSync(link)
  } catch {
    // Missing: create below
  }
  try {
    symlinkSync(target, link)
  } catch {
    // Raced with another run doing the same
  }
}

/**
 * The Terminal script for one Gemini sign-in. In SSH mode agy prints the Google link wrapped
 * over several lines (a click in Terminal only gets the first one) and then asks for the code
 * the browser shows. `script` keeps Terminal talking to agy directly and logs the screen, so a
 * watcher can rebuild the link, open it, and end agy once the login file is written (before
 * agy's first-run setup screens).
 */
export function geminiSigninScript(o: {
  home: string
  label: string
  workspace: string
  logPath: string
  tokenPath: string
  binary: string
}): string[] {
  const { home, label, workspace, logPath, tokenPath, binary } = o
  return [
    '#!/bin/zsh',
    'umask 077',
    `export HOME=${shellQuote(home)}`,
    `export SSH_CONNECTION=${shellQuote(AGY_FILE_LOGIN_ENV.SSH_CONNECTION)}`,
    'export AGY_CLI_DISABLE_AUTO_UPDATE=true',
    'unset GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_GENAI_API_KEY',
    `cd ${shellQuote(workspace)}`,
    `LOG=${shellQuote(logPath)}`,
    `TOKEN=${shellQuote(tokenPath)}`,
    ': > "$LOG"',
    'START=$(date +%s)',
    'SELF=$$',
    'clear',
    `echo ${shellQuote(`AgentHub · 登录 Gemini 账号「${label}」`)}`,
    `echo ${shellQuote('1. 先按一下回车（选「1. Google OAuth」），浏览器会自动打开 Google 登录页。')}`,
    `echo ${shellQuote('2. 在浏览器里登录并允许，页面上会出现一串授权码：复制它，回到这个窗口粘贴，再按回车。')}`,
    `echo ${shellQuote('3. 登录成功后这个窗口会自己结束，回到 AgentHub 就能用了。')}`,
    'echo',
    '{',
    '  opened=0',
    '  for i in {1..1200}; do',
    '    sleep 1',
    '    kill -0 $SELF 2>/dev/null || break',
    "    if (( ! opened )) && grep -q 'paste it below' \"$LOG\" 2>/dev/null; then",
    String.raw`      url=$(LC_ALL=C sed -E $'s#\x1b\\][^\x07]*\x07##g; s#\x1b\\[[0-9;?<>=]*[ -/]*[@-~]##g' "$LOG" | tr -d '\r' | LC_ALL=C awk '/https:\/\/accounts\.google\.com\//{f=1} f && /───/{exit} f{print}' | tr -d ' \t\n' | grep -oE 'https://accounts\.google\.com/[^[:space:]]+' | head -1)`,
    '      if [[ $url == *redirect_uri=*state=* ]]; then /usr/bin/open "$url"; opened=1; fi',
    '    fi',
    '    if [[ -s $TOKEN ]] && grep -q refresh_token "$TOKEN" 2>/dev/null && (( $(stat -f %m "$TOKEN") >= START )); then',
    '      sleep 2',
    '      pkill -TERM -P $SELF 2>/dev/null',
    '      kill -TERM $SELF 2>/dev/null',
    '      sleep 1',
    '      rm -f "$LOG"',
    `      printf '\\n\\n%s\\n' ${shellQuote('登录好了，这个窗口可以关掉了。')}`,
    '      exit 0',
    '    fi',
    '  done',
    '  rm -f "$LOG"',
    '} &!',
    `exec /usr/bin/script -q -F "$LOG" ${shellQuote(binary)}`
  ]
}

export class VendorAccountsManager {
  private readonly registryPath: string
  /** Outside ~/Library on purpose: a Gemini HOME mirrors the real one and must not contain itself. */
  private readonly agentHubDir: string
  private readonly geminiRoot: string
  private readonly geminiShared: string
  private readonly codexRoot: string
  private readonly signinDir: string
  private readonly realCodexHome = join(homedir(), '.codex')
  private registry: Registry = { accounts: [] }
  private modelCachePath: string
  /** What each Gemini account can use, as `agy models` said (accounts differ). */
  private geminiModels: Record<string, VendorModelOption[]> = {}
  private geminiModelsFetching = new Map<string, Promise<VendorModelOption[] | null>>()
  private loginWatchers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly appDataRoot: string,
    private readonly onModelsChanged: () => void = () => {},
    options: { agentHubDir?: string; refreshModelsOnStart?: boolean } = {}
  ) {
    this.agentHubDir = options.agentHubDir || join(homedir(), '.agenthub')
    this.geminiRoot = join(this.agentHubDir, 'gemini-homes')
    this.geminiShared = join(this.agentHubDir, 'gemini-shared')
    this.codexRoot = join(this.agentHubDir, 'codex-homes')
    this.signinDir = join(this.agentHubDir, 'signin')
    this.registryPath = join(appDataRoot, 'vendor-accounts.json')
    this.modelCachePath = join(appDataRoot, 'vendor-models.json')
    const loaded = readJsonWithRecovery(
      this.registryPath,
      (v): v is Registry => Boolean(v) && Array.isArray((v as Registry).accounts)
    )
    this.registry = loaded.value || { accounts: [] }
    // An older file kept one list for all accounts; it is not trusted for any one account
    const cached = readJsonFile(this.modelCachePath)
    if (cached?.byAccount && typeof cached.byAccount === 'object') {
      for (const [id, list] of Object.entries(cached.byAccount)) {
        if (Array.isArray(list) && list.length > 0) this.geminiModels[id] = list as VendorModelOption[]
      }
    }
    this.migrateLimits()
    this.discover()
    if (options.refreshModelsOnStart !== false) {
      // Lists can change (new models, another plan): ask again on every start, off the hot path
      setTimeout(() => void this.refreshAllGeminiModels(), 2500).unref?.()
    }
  }

  /** Limits used to be per account; agy's quota is per model family, so keep them that way. */
  private migrateLimits(): void {
    let changed = false
    for (const rec of this.registry.accounts) {
      if (rec.rateLimitedUntil) {
        if (rec.rateLimitedUntil > Date.now()) {
          // Before this change the only limits seen were on Gemini's own models
          rec.limits = {
            ...rec.limits,
            [rec.vendor === 'codex' ? 'codex' : 'gemini']: {
              until: rec.rateLimitedUntil,
              message: rec.lastRateLimitMessage || ''
            }
          }
        }
        rec.rateLimitedUntil = null
        rec.lastRateLimitMessage = null
        changed = true
      }
    }
    if (changed) this.save()
  }

  private save(): void {
    writeJsonAtomic(this.registryPath, this.registry)
  }

  // ------------------------------------------------------------ discovery

  /**
   * Adopts logins that already exist: the user's own `~/.codex`, and Gemini folders made
   * outside the app (first moving any left in the app's data folder, where a mirrored HOME
   * would contain itself).
   */
  private discover(): void {
    let changed = false

    if (
      existsSync(join(this.realCodexHome, 'auth.json')) &&
      !this.registry.accounts.some((a) => a.vendor === 'codex' && a.isDefaultHome)
    ) {
      this.registry.accounts.push({
        id: 'codex_default_home',
        vendor: 'codex',
        label: 'Codex（本机登录）',
        color: CODEX_COLORS[0],
        homeDir: this.realCodexHome,
        isDefaultHome: true,
        createdAt: Date.now()
      })
      changed = true
    }

    const legacyRoot = join(this.appDataRoot, 'gemini-homes')
    if (existsSync(legacyRoot)) {
      mkdirSync(this.geminiRoot, { recursive: true, mode: 0o700 })
      for (const name of readdirSync(legacyRoot)) {
        const from = join(legacyRoot, name)
        const to = join(this.geminiRoot, name)
        if (!existsSync(join(from, ...GEMINI_TOKEN)) || existsSync(to)) continue
        try {
          renameSync(from, to)
        } catch {
          // Leave it; it is simply not adopted
        }
      }
    }

    if (existsSync(this.geminiRoot)) {
      for (const name of readdirSync(this.geminiRoot)) {
        const home = join(this.geminiRoot, name)
        if (this.registry.accounts.some((a) => a.homeDir === home)) continue
        if (!existsSync(join(home, ...GEMINI_TOKEN))) continue
        const email = this.geminiEmail(home)
        this.registry.accounts.push({
          id: `gemini_${name.replace(/[^A-Za-z0-9_-]/g, '_')}`,
          vendor: 'gemini',
          label: email ? `Gemini · ${email.split('@')[0]}` : 'Gemini',
          color: GEMINI_COLORS[this.countOf('gemini') % GEMINI_COLORS.length],
          homeDir: home,
          email,
          createdAt: Date.now()
        })
        changed = true
      }
    }

    if (changed) this.save()
  }

  private countOf(vendor: ExternalVendor): number {
    return this.registry.accounts.filter((a) => a.vendor === vendor).length
  }

  // ------------------------------------------------------------ profiles

  private geminiEmail(home: string): string | undefined {
    const token = readJsonFile(join(home, ...GEMINI_TOKEN))
    return typeof token?.id_token_email === 'string' ? token.id_token_email : undefined
  }

  private isLoggedIn(rec: VendorAccountRecord): boolean {
    if (rec.vendor === 'gemini') {
      const token = readJsonFile(join(rec.homeDir, ...GEMINI_TOKEN))
      return Boolean(token?.token?.refresh_token || token?.token?.access_token)
    }
    const auth = readJsonFile(join(rec.homeDir, 'auth.json'))
    return Boolean(auth?.tokens?.refresh_token || auth?.OPENAI_API_KEY)
  }

  private emailOf(rec: VendorAccountRecord): string | undefined {
    if (rec.vendor === 'gemini') return this.geminiEmail(rec.homeDir) || rec.email
    const auth = readJsonFile(join(rec.homeDir, 'auth.json'))
    return jwtEmail(auth?.tokens?.id_token) || rec.email
  }

  private toProfile(rec: VendorAccountRecord): AccountProfile {
    return {
      id: rec.id,
      label: rec.label,
      kind: rec.vendor === 'gemini' ? 'gemini_home' : 'codex_home',
      vendor: rec.vendor,
      color: rec.color,
      configDir: rec.homeDir,
      isDefaultHome: rec.isDefaultHome,
      loggedIn: this.isLoggedIn(rec),
      email: this.emailOf(rec),
      authMethod: rec.vendor === 'gemini' ? 'google' : 'chatgpt',
      // Never the whole account: one used-up model family must not hide the others
      rateLimitedUntil: null,
      rateLimitedFamilies: this.activeLimits(rec),
      lastRateLimitMessage:
        Object.values(rec.limits || {}).find((l) => l.until > Date.now())?.message || null,
      lastUsedAt: rec.lastUsedAt,
      symlinksHealthy: true,
      createdAt: rec.createdAt,
      quota: rec.vendor === 'codex' ? rec.quota || null : undefined
    }
  }

  // ------------------------------------------------------------ quota

  /**
   * Codex accounts whose quota can be read: signed in with ChatGPT. An API key has no
   * plan quota, and an account that isn't signed in has nothing to read.
   */
  codexQuotaTargets(): Array<{ id: string; homeDir: string; isDefaultHome: boolean }> {
    return this.registry.accounts
      .filter((a) => a.vendor === 'codex' && Boolean(readJsonFile(join(a.homeDir, 'auth.json'))?.tokens?.refresh_token))
      .map((a) => ({ id: a.id, homeDir: a.homeDir, isDefaultHome: Boolean(a.isDefaultHome) }))
  }

  getQuota(id: string): AccountQuota | null {
    return this.registry.accounts.find((a) => a.id === id)?.quota || null
  }

  setQuota(id: string, quota: AccountQuota): void {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return
    rec.quota = quota
    this.save()
  }

  list(): AccountProfile[] {
    const order = (a: VendorAccountRecord): number => (a.vendor === 'gemini' ? 0 : 1)
    return [...this.registry.accounts]
      .sort((a, b) => order(a) - order(b) || a.createdAt - b.createdAt)
      .map((r) => this.toProfile(r))
  }

  has(id: string | null | undefined): boolean {
    return Boolean(id && this.registry.accounts.some((a) => a.id === id))
  }

  get(id: string | null | undefined): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === id)
    return rec ? this.toProfile(rec) : null
  }

  vendorOf(id: string): ExternalVendor | null {
    return this.registry.accounts.find((a) => a.id === id)?.vendor || null
  }

  // ------------------------------------------------------------ edits

  create(vendor: ExternalVendor, label: string): AccountProfile {
    const id = `${vendor}_${randomUUID().slice(0, 8)}`
    const homeDir = join(vendor === 'gemini' ? this.geminiRoot : this.codexRoot, id)
    mkdirSync(homeDir, { recursive: true, mode: 0o700 })
    const colors = vendor === 'gemini' ? GEMINI_COLORS : CODEX_COLORS
    const rec: VendorAccountRecord = {
      id,
      vendor,
      label: label.trim() || (vendor === 'gemini' ? 'Gemini 账号' : 'Codex 账号'),
      color: colors[this.countOf(vendor) % colors.length],
      homeDir,
      createdAt: Date.now()
    }
    this.registry.accounts.push(rec)
    this.save()
    if (vendor === 'gemini') this.prepareGeminiHome(homeDir)
    else this.prepareCodexHome(rec)
    return this.toProfile(rec)
  }

  rename(id: string, label: string): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec || !label.trim()) return null
    rec.label = label.trim()
    this.save()
    return this.toProfile(rec)
  }

  /** Forgets the account. Its folder is moved aside, never deleted, and never re-adopted. */
  remove(id: string): boolean {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return false
    this.stopLoginWatch(id)
    if (!rec.isDefaultHome && existsSync(rec.homeDir)) {
      const aside = join(this.agentHubDir, 'removed', `${rec.id}-${Date.now()}`)
      try {
        mkdirSync(join(this.agentHubDir, 'removed'), { recursive: true, mode: 0o700 })
        renameSync(rec.homeDir, aside)
      } catch {
        // Keep going: the registry entry is what the app uses
      }
    }
    this.registry.accounts = this.registry.accounts.filter((a) => a.id !== id)
    this.save()
    if (this.geminiModels[id]) {
      delete this.geminiModels[id]
      this.saveModelCache()
    }
    return true
  }

  markUsed(id: string): void {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return
    rec.lastUsedAt = Date.now()
    this.save()
  }

  /** Model families of this account that are out of quota now -> when they come back. */
  private activeLimits(rec: VendorAccountRecord): Record<string, number> {
    const now = Date.now()
    const out: Record<string, number> = {}
    for (const [family, limit] of Object.entries(rec.limits || {})) {
      if (limit.until > now) out[family] = limit.until
    }
    return out
  }

  /** Only `family` (e.g. Gemini's own models) is out of quota; the account's other models still run. */
  markRateLimited(id: string, family: string, message: string, resetAt: number | null): void {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return
    rec.limits = {
      ...rec.limits,
      // Unknown reset time: assume an hour, so this family is not picked again right away
      [family]: { until: resetAt || Date.now() + 60 * 60 * 1000, message: message.slice(0, 500) }
    }
    this.save()
  }

  clearRateLimit(id: string): AccountProfile | null {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return null
    rec.limits = {}
    rec.rateLimitedUntil = null
    rec.lastRateLimitMessage = null
    this.save()
    return this.toProfile(rec)
  }

  /**
   * Another signed-in account of the same vendor whose `family` still has quota, preferring
   * one known to have models of that family (Gemini accounts do not all have the same ones).
   */
  pickNextRelayAccount(failedId: string, family: string): AccountProfile | null {
    const failed = this.registry.accounts.find((a) => a.id === failedId)
    if (!failed) return null
    const candidates = this.registry.accounts
      .filter(
        (a) =>
          a.vendor === failed.vendor &&
          a.id !== failedId &&
          !this.activeLimits(a)[family] &&
          this.isLoggedIn(a)
      )
      .map((a) => {
        const known = a.vendor === 'gemini' ? this.geminiModels[a.id] : this.readCodexModels(a.homeDir)
        const hasFamily = known && known.length > 0
          ? known.some((m) => modelFamily(a.vendor, m.value) === family)
          : null
        return { a, hasFamily }
      })
      .filter((c) => c.hasFamily !== false)
      .sort(
        (x, y) =>
          Number(y.hasFamily === true) - Number(x.hasFamily === true) ||
          (x.a.lastUsedAt || 0) - (y.a.lastUsedAt || 0)
      )
    return candidates[0] ? this.toProfile(candidates[0].a) : null
  }

  // ------------------------------------------------------------ runtime

  resolveBinary(vendor: ExternalVendor): string | null {
    const candidates = vendor === 'gemini' ? AGY_CANDIDATES : CODEX_CANDIDATES
    for (const c of candidates) if (existsSync(c)) return c
    const name = vendor === 'gemini' ? 'agy' : 'codex'
    for (const dir of buildEnhancedPath().split(':')) {
      if (dir && existsSync(join(dir, name))) return join(dir, name)
    }
    return null
  }

  /**
   * agy has no setting for where it keeps its login, only HOME. Each Gemini account gets a
   * HOME of its own that mirrors the real one with links (git config, SSH keys, projects...),
   * so the commands Gemini runs behave as usual, while `.gemini` belongs to the account and its
   * conversations live in a folder all accounts share.
   */
  private prepareGeminiHome(home: string): void {
    const realHome = homedir()
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })

    for (const name of GEMINI_SHARED_DIRS) {
      const shared = join(this.geminiShared, name)
      mkdirSync(shared, { recursive: true, mode: 0o700 })
      const local = join(home, '.gemini', 'antigravity-cli', name)
      try {
        const st = lstatSync(local)
        if (st.isDirectory() && !st.isSymbolicLink()) {
          // Made by agy before this folder was set up: move its contents to the shared place
          for (const entry of readdirSync(local)) {
            const target = join(shared, entry)
            if (!lexists(target)) renameSync(join(local, entry), target)
          }
          if (readdirSync(local).length === 0) rmdirSync(local)
        }
      } catch {
        // Missing: linked below
      }
      ensureSymlink(local, shared)
    }

    // Antigravity settings (MCP servers, skills) are the user's own, as with agy in a terminal
    const realGeminiConfig = join(realHome, '.gemini', 'config')
    if (existsSync(realGeminiConfig)) {
      ensureSymlink(join(home, '.gemini', 'config'), realGeminiConfig)
    }

    // `.agenthub` holds these folders themselves: linking it would make HOME contain itself
    this.mirrorDir(realHome, home, new Set(['.gemini', '.agenthub', '.config']))
    // agy on Linux keeps a login file in ~/.config/antigravity; keep that per account too
    if (existsSync(join(realHome, '.config'))) {
      const configDir = join(home, '.config')
      try {
        if (lstatSync(configDir).isSymbolicLink()) unlinkSync(configDir)
      } catch {
        // Missing
      }
      mkdirSync(configDir, { recursive: true, mode: 0o700 })
      this.mirrorDir(join(realHome, '.config'), configDir, new Set(['antigravity']))
    }
  }

  /** Links each entry of `source` into `dest`, leaving real files there and pruning dead links. */
  private mirrorDir(source: string, dest: string, skip: Set<string>): void {
    let entries: string[] = []
    try {
      entries = readdirSync(source)
    } catch {
      return
    }
    for (const name of entries) {
      if (skip.has(name)) continue
      const link = join(dest, name)
      if (lexists(link)) {
        try {
          if (lstatSync(link).isSymbolicLink() && !existsSync(link)) unlinkSync(link)
          else continue
        } catch {
          continue
        }
      }
      try {
        symlinkSync(join(source, name), link)
      } catch {
        // A name that cannot be linked is simply not mirrored
      }
    }
    try {
      for (const name of readdirSync(dest)) {
        const p = join(dest, name)
        if (lstatSync(p).isSymbolicLink() && !existsSync(p)) unlinkSync(p)
      }
    } catch {
      // Best effort
    }
  }

  /**
   * A new private folder for one Codex sign-in, under ~/.agenthub/signin/codex, named after the
   * account. It is kept afterwards with codex's log; a sign-in the app could not finish putting
   * in place (it quit half-way) stays there too instead of being lost.
   */
  private makeCodexStaging(id: string): string {
    const root = join(this.signinDir, 'codex')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    return mkdtempSync(join(root, `${id}-`))
  }

  /** A separate Codex login shares the user's session folder, so threads continue across accounts. */
  private prepareCodexHome(rec: VendorAccountRecord): void {
    if (rec.isDefaultHome) return
    mkdirSync(rec.homeDir, { recursive: true, mode: 0o700 })
    const sharedSessions = join(this.realCodexHome, 'sessions')
    mkdirSync(sharedSessions, { recursive: true })
    ensureSymlink(join(rec.homeDir, 'sessions'), sharedSessions)
  }

  /** What a turn needs to run on this account: the CLI, its environment and extra arguments. */
  runtime(
    id: string
  ):
    | { ok: true; vendor: ExternalVendor; binary: string; env: Record<string, string>; extraArgs: string[] }
    | { ok: false; error: string } {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return { ok: false, error: '找不到这个账号' }
    const binary = this.resolveBinary(rec.vendor)
    if (!binary) {
      return {
        ok: false,
        error:
          rec.vendor === 'gemini'
            ? '这台电脑上没找到 agy（Gemini 的命令行工具）。安装 Gemini 或 Antigravity 桌面版后会自带。'
            : '这台电脑上没找到 codex 命令行工具。安装 ChatGPT 桌面版（带 Codex）后会自带。'
      }
    }
    if (!this.isLoggedIn(rec)) {
      return { ok: false, error: `「${rec.label}」还没登录，请先在账号管理里登录。` }
    }
    const env = cleanBaseEnv()
    if (rec.vendor === 'gemini') {
      this.prepareGeminiHome(rec.homeDir)
      Object.assign(env, AGY_FILE_LOGIN_ENV, {
        HOME: rec.homeDir,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
      })
      return { ok: true, vendor: 'gemini', binary, env, extraArgs: [] }
    }
    this.prepareCodexHome(rec)
    env.CODEX_HOME = rec.homeDir
    return {
      ok: true,
      vendor: 'codex',
      binary,
      env,
      extraArgs: rec.isDefaultHome ? [] : ['-c', 'cli_auth_credentials_store="file"']
    }
  }

  // ------------------------------------------------------------ sign-in

  /**
   * Gemini: opens agy's own sign-in in a Terminal window (it needs a real terminal) and
   * watches for the login file. Codex: runs `codex login`, which opens the browser itself,
   * in a staging folder; only a finished sign-in replaces the account's login.
   */
  startLogin(
    id: string,
    onResult: (result: VendorLoginResult) => void
  ): { started: boolean; error?: string } {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return { started: false, error: '找不到这个账号' }
    const binary = this.resolveBinary(rec.vendor)
    if (!binary) {
      return {
        started: false,
        error:
          rec.vendor === 'gemini'
            ? '没找到 agy（Gemini 的命令行工具），请先安装 Gemini 或 Antigravity 桌面版。'
            : '没找到 codex 命令行工具，请先安装 ChatGPT 桌面版（带 Codex）。'
      }
    }

    if (rec.vendor === 'gemini') {
      this.prepareGeminiHome(rec.homeDir)
      mkdirSync(this.signinDir, { recursive: true, mode: 0o700 })
      const workspace = join(this.signinDir, 'workspace')
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      const script = join(this.signinDir, `${rec.id}.command`)
      const logPath = join(this.signinDir, `${rec.id}.log`)
      const tokenPath = join(rec.homeDir, ...GEMINI_TOKEN)
      const lines = geminiSigninScript({
        home: rec.homeDir,
        label: rec.label,
        workspace,
        logPath,
        tokenPath,
        binary
      })
      writeFileSync(script, lines.join('\n') + '\n', { mode: 0o700 })
      chmodSync(script, 0o700)
      const startedAt = Date.now()
      const opener = spawn('/usr/bin/open', ['-a', 'Terminal', script], { stdio: 'ignore' })
      opener.on('error', () => {})
      this.watchForLogin(id, () => {
        try {
          return statSync(tokenPath).mtimeMs >= startedAt - 1000 && this.isLoggedIn(rec)
        } catch {
          return false
        }
      }, onResult)
      return { started: true }
    }

    // codex signs in into a folder of its own, never the account's: a sign-in that is abandoned,
    // fails or is cancelled (codex cancels a pending one when the next starts) must not cost
    // the account the login it already has. A re-login of "本机" once lost ~/.codex/auth.json.
    this.prepareCodexHome(rec)
    const staging = this.makeCodexStaging(rec.id)
    const env = cleanBaseEnv()
    env.CODEX_HOME = staging
    // A file in the staging folder (codex's default too), so it can be moved into place
    const args = ['login', '-c', 'cli_auth_credentials_store="file"']
    const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let sentUrl = false
    const onChunk = (buf: Buffer): void => {
      const url = buf.toString('utf8').match(/https:\/\/auth\.openai\.com\/[^\s"'<>]+/)
      if (url && !sentUrl) {
        sentUrl = true
        onResult({ accountId: id, ok: false, pending: true, url: url[0] })
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.on('error', (err) => onResult({ accountId: id, ok: false, error: err.message }))
    child.on('close', (code) => {
      const fresh = join(staging, 'auth.json')
      // Only a sign-in that produced a login and was put in place counts: an account that
      // was signed in before is still signed in after a failed attempt, which is no success
      let installed = false
      let installError: string | undefined
      if (code === 0 && isCodexLogin(readJsonFile(fresh))) {
        try {
          mkdirSync(rec.homeDir, { recursive: true, mode: 0o700 })
          installCodexLogin(fresh, join(rec.homeDir, 'auth.json'))
          installed = true
        } catch (err) {
          installError = `登录成功了，但没能存进账号文件夹（登录文件还在 ${fresh}）：${
            err instanceof Error ? err.message : String(err)
          }`
        }
      }
      const ok = installed && this.isLoggedIn(rec)
      if (ok) rec.email = this.emailOf(rec)
      this.save()
      onResult({
        accountId: id,
        ok,
        email: ok ? rec.email : undefined,
        error: ok
          ? undefined
          : installError ||
            `codex login 没有完成（退出码 ${code ?? '无'}）${this.isLoggedIn(rec) ? '，原来的登录还在' : ''}`
      })
      if (ok) this.onModelsChanged()
    })
    return { started: true }
  }

  private watchForLogin(
    id: string,
    done: () => boolean,
    onResult: (result: VendorLoginResult) => void
  ): void {
    this.stopLoginWatch(id)
    const deadline = Date.now() + 15 * 60 * 1000
    const timer = setInterval(() => {
      const rec = this.registry.accounts.find((a) => a.id === id)
      if (!rec) {
        this.stopLoginWatch(id)
        return
      }
      if (done()) {
        this.stopLoginWatch(id)
        rec.email = this.emailOf(rec)
        if (rec.email && /^Gemini( 账号)?$/.test(rec.label)) {
          rec.label = `Gemini · ${rec.email.split('@')[0]}`
        }
        this.save()
        onResult({ accountId: id, ok: true, email: rec.email })
        // This account may have other models than the rest
        void this.fetchGeminiModels(id)
      } else if (Date.now() > deadline) {
        this.stopLoginWatch(id)
        onResult({ accountId: id, ok: false, error: '15 分钟内没有完成登录，可以再点一次登录。' })
      }
    }, 2000)
    this.loginWatchers.set(id, timer)
  }

  private stopLoginWatch(id: string): void {
    const t = this.loginWatchers.get(id)
    if (t) clearInterval(t)
    this.loginWatchers.delete(id)
  }

  // ------------------------------------------------------------ models

  private readCodexDefaults(): { model?: string; effort?: EffortLevel } {
    let text = ''
    try {
      text = readFileSync(join(this.realCodexHome, 'config.toml'), 'utf8')
    } catch {
      return {}
    }
    // Only top-level keys: stop at the first [section]
    const top = text.split(/^\s*\[/m)[0]
    const model = top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1]
    const effort = top.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1] as EffortLevel | undefined
    return { model, effort: effort && ALL_EFFORTS.includes(effort) ? effort : undefined }
  }

  /** What a Codex home lists in its `models_cache.json` (written by codex itself). */
  private readCodexModels(home: string = this.realCodexHome): VendorModelOption[] {
    const cache = readJsonFile(join(home, 'models_cache.json'))
    const models: any[] = Array.isArray(cache?.models) ? cache.models : []
    return models
      .filter((m) => typeof m?.slug === 'string' && m.visibility !== 'hide')
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m) => ({
        value: m.slug,
        label: typeof m.display_name === 'string' ? m.display_name : m.slug,
        desc: typeof m.description === 'string' ? m.description : undefined,
        efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
          .map((l: any) => l?.effort)
          .filter((e: any): e is EffortLevel => ALL_EFFORTS.includes(e))
      }))
  }

  getModelCatalog(): VendorModelCatalog {
    const defaults = this.readCodexDefaults()
    const byAccount: Record<string, VendorModelOption[]> = {}
    for (const rec of this.registry.accounts) {
      const list =
        rec.vendor === 'gemini' ? this.geminiModels[rec.id] : this.readCodexModels(rec.homeDir)
      if (list && list.length > 0) byAccount[rec.id] = list
    }
    return {
      gemini: GEMINI_FALLBACK_MODELS,
      codex: this.readCodexModels(),
      byAccount,
      codexDefaultModel: defaults.model,
      codexDefaultEffort: defaults.effort
    }
  }

  /**
   * What this account can use, asking agy first if it has not been asked yet (a few seconds).
   * Null when it cannot be known; the caller then runs the model it was given.
   */
  async ensureModels(id: string): Promise<VendorModelOption[] | null> {
    const rec = this.registry.accounts.find((a) => a.id === id)
    if (!rec) return null
    if (rec.vendor === 'codex') {
      const list = this.readCodexModels(rec.homeDir)
      return list.length > 0 ? list : null
    }
    return this.geminiModels[id] || (await this.fetchGeminiModels(id))
  }

  /** Every signed-in Gemini account, one after another (each starts an agy process). */
  async refreshAllGeminiModels(): Promise<void> {
    for (const rec of this.registry.accounts) {
      if (rec.vendor === 'gemini' && this.isLoggedIn(rec)) await this.fetchGeminiModels(rec.id)
    }
  }

  private saveModelCache(): void {
    try {
      writeJsonAtomic(
        this.modelCachePath,
        { byAccount: this.geminiModels, fetchedAt: Date.now() },
        { keepBackup: false }
      )
    } catch {
      // The lists are still used for this run
    }
  }

  /** Runs `agy models` as this account; each Gemini account can have different models. */
  fetchGeminiModels(id: string): Promise<VendorModelOption[] | null> {
    const running = this.geminiModelsFetching.get(id)
    if (running) return running
    const rt = this.runtime(id)
    if (!rt.ok || rt.vendor !== 'gemini') return Promise.resolve(null)
    mkdirSync(this.signinDir, { recursive: true, mode: 0o700 })
    const job = new Promise<VendorModelOption[] | null>((resolve) => {
      let out = ''
      const child = spawn(rt.binary, ['models'], {
        env: rt.env,
        cwd: this.signinDir,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 45000)
      child.stdout?.on('data', (b: Buffer) => {
        out += b.toString('utf8')
      })
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.geminiModelsFetching.delete(id)
        const parsed = parseAgyModelList(out)
        if (parsed.length === 0) {
          resolve(this.geminiModels[id] || null)
          return
        }
        const before = JSON.stringify(this.geminiModels[id] || [])
        this.geminiModels[id] = parsed
        this.saveModelCache()
        if (JSON.stringify(parsed) !== before) this.onModelsChanged()
        resolve(parsed)
      }
      child.on('error', finish)
      child.on('close', finish)
    })
    this.geminiModelsFetching.set(id, job)
    return job
  }
}
