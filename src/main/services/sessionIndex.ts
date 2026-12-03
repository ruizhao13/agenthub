import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync
} from 'fs'
import { open, stat } from 'fs/promises'
import { homedir } from 'os'
import { basename, join, sep } from 'path'
import chokidar, { type FSWatcher } from 'chokidar'
import type {
  AccountProfile,
  ProjectGroup,
  SessionDetailPayload,
  SessionRunStatus,
  SessionSummary,
  UiPermissionMode
} from '@shared/types'
import { isUiPermissionMode, toUiPermissionMode } from '@shared/permissionMode'
import type { AccountPoolManager } from './accountPool'
import { readJsonWithRecovery, writeJsonAtomic } from './jsonStore'
import type { VendorSessionStore } from './vendorSessions'
import { ClaudeAppRecords, type ClaudeAppChatInfo } from './claudeAppRecords'
import {
  appendTranscriptRow,
  extractUserPrompt,
  readLastUserPrompt,
  sampleTranscriptLines,
  TranscriptParser,
  type TranscriptSample,
  type UserPromptInfo
} from './transcript'

/** Bytes read per step when loading a transcript. */
const TRANSCRIPT_CHUNK_BYTES = 1024 * 1024
/** Hand control back to the event loop after parsing this many bytes. */
const TRANSCRIPT_YIELD_BYTES = 2 * 1024 * 1024
/** Parsed sessions kept in memory so reopening or finishing a turn is cheap. */
const MAX_CACHED_TRANSCRIPTS = 4

interface TranscriptCacheEntry {
  path: string
  ino: number
  cwd: string
  /** Bytes of complete rows already fed to the parser. */
  offset: number
  lastUsed: number
  parser: TranscriptParser
}

interface DesktopLocalSessionMeta {
  desktopLocalId: string
  parentDesktopLocalId?: string
  isSideSession?: boolean
  cliSessionId: string
  originDesktopAccountUuid: string
  cwd: string
  title?: string
  previousTitles?: string[]
  createdAt?: number
  updatedAt?: number
  model?: string
  isArchived?: boolean
  /** The mode the chat runs in there, for a chat AgentHub has not run yet. */
  permissionMode?: UiPermissionMode
  /** Used to pick the newest copy when the same session exists in several account folders. */
  fileMtimeMs: number
}

/** Claude.app's per-account list of archived sessions: `{"v":1,"archived":["local_…"]}`. */
function readArchivedIndex(orgDir: string): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(orgDir, 'archived-sessions.idx'), 'utf8'))
    return new Set(
      Array.isArray(parsed?.archived)
        ? parsed.archived.filter((id: unknown) => typeof id === 'string')
        : []
    )
  } catch {
    return new Set()
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // Exists, but belongs to someone else
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

interface CliPidSessionMeta {
  sessionId: string
  pid?: number
  cwd?: string
  name?: string
  formerNames?: Array<{ name: string }>
  status?: string
  updatedAt?: number
}

interface BindingRecord {
  boundAccountId?: string | null
  customTitle?: string
  gitBranch?: string
  isWorktree?: boolean
  /** The mode the session last ran in or was switched to, restored when it is reopened. */
  permissionMode?: UiPermissionMode
  /** Rules the user allowed for the whole session, passed to each of its turns. */
  allowRules?: string[]
  /** Claude.app's record of this chat that AgentHub wrote (`local_…`), so Claude.app lists it. */
  claudeAppRecord?: string
}

/** Claude Code's session ids; Gemini and Codex chats use other ids and Claude.app can't run them. */
const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function savedPermissionMode(binding: BindingRecord | undefined): UiPermissionMode | undefined {
  const mode = binding?.permissionMode
  return isUiPermissionMode(mode) ? mode : undefined
}

/**
 * Reads first N bytes and last N bytes of a potentially huge `.jsonl` file so indexing 50+ sessions
 * takes milliseconds without loading 10MB base64 screenshot lines into memory.
 */
function readHeadAndTailLines(filePath: string, chunkSize = 65536): string[] {
  try {
    const st = statSync(filePath)
    if (st.size <= chunkSize * 2) {
      return readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
    }

    const fd = openSync(filePath, 'r')
    try {
      const headBuf = Buffer.alloc(chunkSize)
      const headRead = readSync(fd, headBuf, 0, chunkSize, 0)
      const headStr = headBuf.subarray(0, headRead).toString('utf8')
      const headLines = headStr.split('\n').slice(0, -1).filter(Boolean)

      const tailOffset = Math.max(0, st.size - chunkSize)
      const tailBuf = Buffer.alloc(st.size - tailOffset)
      const tailRead = readSync(fd, tailBuf, 0, tailBuf.length, tailOffset)
      const tailStr = tailBuf.subarray(0, tailRead).toString('utf8')
      const tailLines = tailStr.split('\n').slice(1).filter(Boolean)

      return [...headLines, ...tailLines]
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

/**
 * Greedy filesystem resolver for Claude's hyphenated project directory slug (e.g. `-Users-alice-Projects-my-app`)
 * used as fallback when `.jsonl` environment metadata is unavailable.
 */
function resolveSlugToRealPath(slug: string, knownPaths: Set<string>): string {
  for (const kp of knownPaths) {
    const encoded = kp.replace(/[/.]/g, '-')
    if (encoded === slug) return kp
  }

  const trimmed = slug.replace(/^-+/, '')
  const parts = trimmed.split('-')

  function walk(currentDir: string, index: number): string | null {
    if (index >= parts.length) {
      return existsSync(currentDir) ? currentDir : null
    }
    // Try longest hyphenated segment match first so `my-app` beats `my/app`
    for (let end = parts.length; end > index; end--) {
      const candidateName = parts.slice(index, end).join('-')
      const nextPath = join(currentDir, candidateName)
      if (existsSync(nextPath)) {
        const solved = walk(nextPath, end)
        if (solved) return solved
      }
    }
    return null
  }

  const resolved = walk('/', 0)
  return resolved || '/' + parts.join('/')
}

export class SessionIndexService {
  private readonly claudeHomeDir: string
  private readonly projectsDir: string
  private readonly cliSessionsDir: string
  private readonly desktopSessionsRoot: string
  private readonly claudeApp: ClaudeAppRecords
  private readonly bindingsPath: string
  private bindings: Record<string, BindingRecord> = {}
  private liveStatuses = new Map<string, SessionRunStatus>()
  private watcher: FSWatcher | null = null
  private debounceTimer: NodeJS.Timeout | null = null
  private cachedGroups: ProjectGroup[] = []
  private sampleCache = new Map<
    string,
    { size: number; mtimeMs: number; sample: TranscriptSample }
  >()
  private transcriptCache = new Map<string, TranscriptCacheEntry>()
  /** Chats a Claude Code process is working in, read at most every 2 s. */
  private busyCliSessions: { at: number; ids: Set<string> } | null = null
  private transcriptJobs = new Map<string, Promise<unknown>>()
  /** Gemini and Codex chats, which AgentHub records itself (no Claude transcript). */
  private vendorSessions: VendorSessionStore | null = null
  private listVendorAccounts: () => AccountProfile[] = () => []

  constructor(private readonly accountPool: AccountPoolManager) {
    const home = homedir()
    this.claudeHomeDir = accountPool.getClaudeHomeDir()
    this.projectsDir = join(this.claudeHomeDir, 'projects')
    this.cliSessionsDir = join(this.claudeHomeDir, 'sessions')
    this.desktopSessionsRoot = join(
      home,
      'Library/Application Support/Claude/claude-code-sessions'
    )
    this.claudeApp = new ClaudeAppRecords(this.desktopSessionsRoot)
    this.bindingsPath = join(
      accountPool.getAppDataRoot(),
      'session-bindings.json'
    )

    mkdirSync(this.projectsDir, { recursive: true })
    this.loadBindings()
    this.rebuildIndex()
  }

  public getDesktopSessionsRoot(): string {
    return this.desktopSessionsRoot
  }

  /** Lists Gemini/Codex chats next to Claude's, with their accounts' names and colors. */
  public attachVendorSources(
    store: VendorSessionStore,
    listVendorAccounts: () => AccountProfile[]
  ): void {
    this.vendorSessions = store
    this.listVendorAccounts = listVendorAccounts
    this.rebuildIndex()
  }

  private loadBindings(): void {
    // Custom titles and account bindings live here; an unreadable file is moved aside, not wiped
    const isBindings = (v: unknown): v is Record<string, BindingRecord> =>
      Boolean(v) && typeof v === 'object' && !Array.isArray(v)
    const loaded = readJsonWithRecovery(this.bindingsPath, isBindings)
    if (loaded.corruptCopyPath) {
      console.warn(
        `[sessions] session-bindings.json was unreadable; moved to ${loaded.corruptCopyPath}`
      )
    }
    this.bindings = loaded.value || {}
    if (loaded.recoveredFromBackup) this.saveBindings()
  }

  private saveBindings(): void {
    writeJsonAtomic(this.bindingsPath, this.bindings)
  }

  public bindSessionToAccount(sessionId: string, accountId: string): void {
    if (!sessionId) return
    this.bindings[sessionId] = {
      ...this.bindings[sessionId],
      boundAccountId: accountId
    }
    this.saveBindings()
  }

  /** Remembers the session's permission mode; the sidebar's copy is updated in place. */
  public setSessionPermissionMode(sessionId: string, mode: UiPermissionMode): void {
    if (!sessionId || this.bindings[sessionId]?.permissionMode === mode) return
    this.bindings[sessionId] = { ...this.bindings[sessionId], permissionMode: mode }
    this.saveBindings()
    for (const group of this.cachedGroups) {
      const summary = group.sessions.find((s) => s.sessionId === sessionId)
      if (summary) summary.permissionMode = mode
    }
  }

  /** Rules allowed with "allow for this session", as Claude Code rule strings. */
  public getSessionAllowRules(sessionId: string): string[] {
    const rules = sessionId ? this.bindings[sessionId]?.allowRules : undefined
    return Array.isArray(rules) ? rules.filter((r) => typeof r === 'string') : []
  }

  public addSessionAllowRules(sessionId: string, rules: string[]): void {
    if (!sessionId || rules.length === 0) return
    const current = this.getSessionAllowRules(sessionId)
    const merged = [...new Set([...current, ...rules])]
    if (merged.length === current.length) return
    this.bindings[sessionId] = { ...this.bindings[sessionId], allowRules: merged }
    this.saveBindings()
  }

  public renameSession(
    sessionId: string,
    _projectSlug: string,
    newTitle: string
  ): void {
    const clean = newTitle.trim()
    if (!clean) return
    this.bindings[sessionId] = {
      ...this.bindings[sessionId],
      customTitle: clean
    }
    this.saveBindings()

    // The same row Claude Code's /rename writes, so `claude --resume` shows the new name too
    const jsonlPath = this.locateSessionJsonlPath(sessionId)
    if (jsonlPath) {
      try {
        appendTranscriptRow(jsonlPath, {
          type: 'custom-title',
          sessionId,
          customTitle: clean
        })
      } catch {
        // AgentHub's own binding above still holds the name
      }
    }
    // And Claude.app's own record of the session, in every account folder that has it
    this.renameInDesktopApp(sessionId, clean)
    this.rebuildIndex()
  }

  private listDesktopSessionFiles(): string[] {
    const files: string[] = []
    if (!existsSync(this.desktopSessionsRoot)) return files
    try {
      for (const accountUuid of readdirSync(this.desktopSessionsRoot)) {
        if (accountUuid.startsWith('.')) continue
        const acctDir = join(this.desktopSessionsRoot, accountUuid)
        let orgs: string[] = []
        try {
          orgs = readdirSync(acctDir).filter((d) => !d.startsWith('.'))
        } catch {
          continue
        }
        for (const org of orgs) {
          try {
            for (const f of readdirSync(join(acctDir, org))) {
              if (f.startsWith('local_') && f.endsWith('.json')) files.push(join(acctDir, org, f))
            }
          } catch {
            // Not a folder
          }
        }
      }
    } catch {
      // Ignore
    }
    return files
  }

  /**
   * Renames the session the way Claude.app does itself (title, titleSource "user", old title
   * kept in previousTitles). Claude.app may only show it after it reloads its sessions.
   */
  private renameInDesktopApp(cliSessionId: string, title: string): number {
    let updated = 0
    for (const filePath of this.listDesktopSessionFiles()) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
        if (parsed?.cliSessionId !== cliSessionId || parsed.title === title) continue
        const previousTitles: string[] = Array.isArray(parsed.previousTitles)
          ? parsed.previousTitles.filter((t: unknown) => typeof t === 'string')
          : []
        if (typeof parsed.title === 'string' && parsed.title) previousTitles.push(parsed.title)
        writeJsonAtomic(
          filePath,
          { ...parsed, title, titleSource: 'user', previousTitles },
          { keepBackup: false, indent: 0, mode: statSync(filePath).mode & 0o777 }
        )
        updated++
      } catch {
        // Leave a copy we cannot read or write as it is
      }
    }
    return updated
  }

  public setLiveSessionStatus(
    sessionId: string,
    status: SessionRunStatus
  ): void {
    if (!sessionId) return
    if (status === 'idle') {
      this.liveStatuses.delete(sessionId)
    } else {
      this.liveStatuses.set(sessionId, status)
    }
  }

  public startWatching(onUpdate: (groups: ProjectGroup[]) => void): void {
    if (this.watcher) return
    const watchTargets = [this.projectsDir, this.cliSessionsDir]
    if (existsSync(this.desktopSessionsRoot)) {
      watchTargets.push(this.desktopSessionsRoot)
    }

    // Inside projects/ only `<slug>/<id>.jsonl` and `<slug>/<id>/custom-title.json` matter;
    // sub-agent transcripts and tool output folders change constantly during a turn.
    const projectsPrefix = this.projectsDir + sep
    const ignored = (p: string): boolean => {
      if (!p.startsWith(projectsPrefix)) return false
      const parts = p.slice(projectsPrefix.length).split(sep)
      if (parts.length <= 2) return false
      return !(parts.length === 3 && parts[2] === 'custom-title.json')
    }

    this.watcher = chokidar.watch(watchTargets, {
      ignoreInitial: true,
      depth: 4,
      ignored,
      awaitWriteFinish: {
        stabilityThreshold: 250,
        pollInterval: 100
      }
    })

    const trigger = (): void => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => {
        const groups = this.rebuildIndex()
        onUpdate(groups)
      }, 280)
    }

    this.watcher.on('add', trigger).on('change', trigger).on('unlink', trigger)
  }

  public stopWatching(): void {
    if (this.watcher) {
      this.watcher.close().catch(() => {})
      this.watcher = null
    }
  }

  private collectKnownProjectPaths(): Set<string> {
    const paths = new Set<string>()
    const claudeJsonPath = join(homedir(), '.claude.json')
    if (existsSync(claudeJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(claudeJsonPath, 'utf8'))
        if (parsed?.projects && typeof parsed.projects === 'object') {
          for (const key of Object.keys(parsed.projects)) {
            if (key.startsWith('/')) paths.add(key)
          }
        }
      } catch {
        // Ignore
      }
    }

    const worktreesJsonPath = join(
      homedir(),
      'Library/Application Support/Claude/git-worktrees.json'
    )
    if (existsSync(worktreesJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(worktreesJsonPath, 'utf8'))
        const cwds = parsed?.untrackedDirGc?.cwds
        if (cwds && typeof cwds === 'object') {
          for (const key of Object.keys(cwds)) {
            if (key.startsWith('/')) paths.add(key)
          }
        }
      } catch {
        // Ignore
      }
    }
    return paths
  }

  /**
   * Scans ALL account UUID folders in `~/Library/Application Support/Claude/claude-code-sessions/*\/*\/local_*.json`
   * so switching accounts NEVER hides or strands any session created in official Claude Desktop!
   */
  private loadDesktopSessionsAcrossAllAccounts(): Map<
    string,
    DesktopLocalSessionMeta
  > {
    const map = new Map<string, DesktopLocalSessionMeta>()
    if (!existsSync(this.desktopSessionsRoot)) return map

    try {
      const accountUuids = readdirSync(this.desktopSessionsRoot).filter(
        (d) => !d.startsWith('.')
      )
      for (const accountUuid of accountUuids) {
        const acctDir = join(this.desktopSessionsRoot, accountUuid)
        let orgUuids: string[] = []
        try {
          if (!statSync(acctDir).isDirectory()) continue
          orgUuids = readdirSync(acctDir).filter((d) => !d.startsWith('.'))
        } catch {
          continue
        }

        for (const orgUuid of orgUuids) {
          const orgDir = join(acctDir, orgUuid)
          let files: string[] = []
          try {
            if (!statSync(orgDir).isDirectory()) continue
            files = readdirSync(orgDir).filter(
              (f) => f.startsWith('local_') && f.endsWith('.json')
            )
          } catch {
            continue
          }

          const archivedIds = readArchivedIndex(orgDir)
          for (const file of files) {
            try {
              const filePath = join(orgDir, file)
              const raw = readFileSync(filePath, 'utf8')
              const fileMtimeMs = statSync(filePath).mtimeMs
              const parsed = JSON.parse(raw)
              const cliSessionId = parsed.cliSessionId
              const cwd =
                parsed.folderPlace?.realPath ||
                parsed.cwd ||
                parsed.originCwd ||
                ''
              if (typeof cliSessionId === 'string' && cliSessionId) {
                const prevMeta = map.get(cliSessionId)
                const nextUpdated =
                  typeof parsed.lastActivityAt === 'number'
                    ? parsed.lastActivityAt
                    : 0
                // Newest activity wins; on a tie, the most recently written copy (e.g. just archived)
                if (
                  prevMeta &&
                  ((prevMeta.updatedAt || 0) > nextUpdated ||
                    ((prevMeta.updatedAt || 0) === nextUpdated &&
                      prevMeta.fileMtimeMs >= fileMtimeMs))
                ) {
                  continue
                }
                const desktopLocalId = parsed.sessionId || file.replace(/\.json$/, '')
                map.set(cliSessionId, {
                  fileMtimeMs,
                  desktopLocalId,
                  parentDesktopLocalId:
                    typeof parsed.spawnedFrom?.sessionId === 'string'
                      ? parsed.spawnedFrom.sessionId
                      : undefined,
                  isSideSession: Boolean(parsed.spawnedFrom?.sideSession),
                  cliSessionId,
                  originDesktopAccountUuid: accountUuid,
                  cwd,
                  title:
                    typeof parsed.title === 'string' ? parsed.title : undefined,
                  previousTitles: Array.isArray(parsed.previousTitles)
                    ? parsed.previousTitles
                    : undefined,
                  createdAt:
                    typeof parsed.createdAt === 'number'
                      ? parsed.createdAt
                      : undefined,
                  updatedAt:
                    typeof parsed.lastActivityAt === 'number'
                      ? parsed.lastActivityAt
                      : undefined,
                  model:
                    typeof parsed.model === 'string' ? parsed.model : undefined,
                  permissionMode: toUiPermissionMode(parsed.permissionMode) || undefined,
                  isArchived:
                    Boolean(parsed.isArchived) || archivedIds.has(desktopLocalId)
                })
              }
            } catch {
              // Ignore malformed file
            }
          }
        }
      }
    } catch {
      // Ignore
    }

    return map
  }

  private loadCliPidSessions(): Map<string, CliPidSessionMeta> {
    const map = new Map<string, CliPidSessionMeta>()
    if (!existsSync(this.cliSessionsDir)) return map
    try {
      const files = readdirSync(this.cliSessionsDir).filter((f) =>
        f.endsWith('.json')
      )
      for (const file of files) {
        try {
          const parsed = JSON.parse(
            readFileSync(join(this.cliSessionsDir, file), 'utf8')
          )
          if (typeof parsed?.sessionId === 'string') {
            const prev = map.get(parsed.sessionId)
            if (!prev || (parsed.updatedAt || 0) >= (prev.updatedAt || 0)) {
              map.set(parsed.sessionId, parsed)
            }
          }
        } catch {
          // Ignore
        }
      }
    } catch {
      // Ignore
    }
    return map
  }

  private countSessionSnapshotFiles(sessionId: string): number {
    const histDir = join(this.claudeHomeDir, 'file-history', sessionId)
    if (!existsSync(histDir)) return 0
    try {
      return readdirSync(histDir).filter((f) => !f.startsWith('.')).length
    } catch {
      return 0
    }
  }

  public rebuildIndex(): ProjectGroup[] {
    const knownPaths = this.collectKnownProjectPaths()
    const desktopMap = this.loadDesktopSessionsAcrossAllAccounts()
    const cliPidMap = this.loadCliPidSessions()
    const accountsMap = new Map(
      [...this.accountPool.listAccounts(), ...this.listVendorAccounts()].map((a) => [a.id, a])
    )

    const sessionsByCwd = new Map<string, SessionSummary[]>()
    const seenSessionIds = new Set<string>()
    const seenTranscriptPaths = new Set<string>()

    if (existsSync(this.projectsDir)) {
      let projectSlugs: string[] = []
      try {
        projectSlugs = readdirSync(this.projectsDir).filter(
          (d) => !d.startsWith('.')
        )
      } catch {
        projectSlugs = []
      }

      for (const slug of projectSlugs) {
        const slugDir = join(this.projectsDir, slug)
        let entries: string[] = []
        try {
          if (!statSync(slugDir).isDirectory()) continue
          entries = readdirSync(slugDir).filter((f) => f.endsWith('.jsonl'))
        } catch {
          continue
        }

        const fallbackCwd = resolveSlugToRealPath(slug, knownPaths)

        for (const jsonlFile of entries) {
          const sessionId = jsonlFile.replace(/\.jsonl$/, '')
          seenSessionIds.add(sessionId)

          const jsonlPath = join(slugDir, jsonlFile)
          let st: ReturnType<typeof statSync>
          try {
            st = statSync(jsonlPath)
          } catch {
            continue
          }

          const desktopMeta = desktopMap.get(sessionId)
          const pidMeta = cliPidMap.get(sessionId)
          const binding = this.bindings[sessionId]

          // Check custom-title.json inside <slug>/<sessionId>/custom-title.json
          let fileCustomTitle: string | undefined
          const customTitlePath = join(slugDir, sessionId, 'custom-title.json')
          if (existsSync(customTitlePath)) {
            try {
              const ct = JSON.parse(readFileSync(customTitlePath, 'utf8'))
              if (typeof ct?.customTitle === 'string' && ct.customTitle.trim()) {
                fileCustomTitle = ct.customTitle.trim()
              }
            } catch {
              // Ignore
            }
          }

          // Head/tail sample of the transcript, cached until the file changes
          const sample = this.sampleTranscript(jsonlPath, st)
          seenTranscriptPaths.add(jsonlPath)
          const detectedCwd = desktopMeta?.cwd || pidMeta?.cwd || sample.cwd
          const detectedModel = sample.model || desktopMeta?.model || ''
          const detectedWorktree = Boolean(binding?.isWorktree) || sample.isWorktree
          const detectedBranch = binding?.gitBranch || sample.gitBranch
          const firstUserPrompt = sample.firstUserPrompt
          const inlineCustomTitle = sample.customTitle

          const finalCwd = detectedCwd || fallbackCwd
          const rawTitle =
            binding?.customTitle ||
            fileCustomTitle ||
            inlineCustomTitle ||
            desktopMeta?.title ||
            pidMeta?.name ||
            firstUserPrompt.replace(/\s+/g, ' ').slice(0, 64) ||
            `会话 ${sessionId.slice(0, 8)}`

          const boundAccount = binding?.boundAccountId
            ? accountsMap.get(binding.boundAccountId)
            : undefined

          const updatedAt = Math.max(
            st.mtimeMs,
            desktopMeta?.updatedAt || 0,
            pidMeta?.updatedAt || 0
          )
          const createdAt = desktopMeta?.createdAt || st.birthtimeMs || st.mtimeMs

          const summary: SessionSummary = {
            sessionId,
            desktopLocalId: desktopMeta?.desktopLocalId,
            parentDesktopLocalId: desktopMeta?.parentDesktopLocalId,
            isSideSession: desktopMeta?.isSideSession,
            originDesktopAccountUuid: desktopMeta?.originDesktopAccountUuid,
            isArchived: desktopMeta?.isArchived || undefined,
            projectSlug: slug,
            cwd: finalCwd,
            projectName: basename(finalCwd) || slug,
            title: rawTitle,
            previousTitles:
              desktopMeta?.previousTitles ||
              pidMeta?.formerNames?.map((f) => f.name),
            createdAt,
            updatedAt,
            model: detectedModel || undefined,
            isWorktree: detectedWorktree,
            gitBranch: detectedBranch || undefined,
            boundAccountId: boundAccount?.id || null,
            boundAccountLabel: boundAccount?.label || null,
            boundAccountColor: boundAccount?.color || null,
            // The mode it last ran in here, else the one Claude.app has for it
            permissionMode: savedPermissionMode(binding) || desktopMeta?.permissionMode,
            status: this.liveStatuses.get(sessionId) || 'idle',
            snapshotCount: this.countSessionSnapshotFiles(sessionId)
          }

          const list = sessionsByCwd.get(finalCwd) || []
          list.push(summary)
          sessionsByCwd.set(finalCwd, list)
        }
      }
    }

    // Also include any Desktop local_*.json sessions whose jsonl hasn't materialized yet
    for (const [cliSessionId, desktopMeta] of desktopMap.entries()) {
      if (seenSessionIds.has(cliSessionId) || !desktopMeta.cwd) continue
      const binding = this.bindings[cliSessionId]
      const boundAccount = binding?.boundAccountId
        ? accountsMap.get(binding.boundAccountId)
        : undefined
      const summary: SessionSummary = {
        sessionId: cliSessionId,
        desktopLocalId: desktopMeta.desktopLocalId,
        originDesktopAccountUuid: desktopMeta.originDesktopAccountUuid,
        isArchived: desktopMeta.isArchived || undefined,
        projectSlug: desktopMeta.cwd.replace(/[/.]/g, '-'),
        cwd: desktopMeta.cwd,
        projectName: basename(desktopMeta.cwd) || desktopMeta.cwd,
        title:
          binding?.customTitle ||
          desktopMeta.title ||
          `会话 ${cliSessionId.slice(0, 8)}`,
        previousTitles: desktopMeta.previousTitles,
        createdAt: desktopMeta.createdAt || Date.now(),
        updatedAt: desktopMeta.updatedAt || Date.now(),
        model: desktopMeta.model,
        boundAccountId: boundAccount?.id || null,
        boundAccountLabel: boundAccount?.label || null,
        boundAccountColor: boundAccount?.color || null,
        permissionMode: savedPermissionMode(binding) || desktopMeta.permissionMode,
        status: this.liveStatuses.get(cliSessionId) || 'idle',
        snapshotCount: this.countSessionSnapshotFiles(cliSessionId)
      }
      const list = sessionsByCwd.get(desktopMeta.cwd) || []
      list.push(summary)
      sessionsByCwd.set(desktopMeta.cwd, list)
    }

    for (const record of this.vendorSessions?.list() || []) {
      if (seenSessionIds.has(record.sessionId) || !record.cwd) continue
      const binding = this.bindings[record.sessionId]
      const boundAccount = accountsMap.get(binding?.boundAccountId || record.accountId || '')
      let isWorktree = Boolean(binding?.isWorktree)
      try {
        // A linked worktree has a `.git` file instead of a folder
        isWorktree = isWorktree || statSync(join(record.cwd, '.git')).isFile()
      } catch {
        // Not a git checkout
      }
      const summary: SessionSummary = {
        sessionId: record.sessionId,
        vendor: record.vendor,
        projectSlug: record.cwd.replace(/[/.]/g, '-'),
        cwd: record.cwd,
        projectName: basename(record.cwd) || record.cwd,
        title: binding?.customTitle || record.title,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        model: record.model,
        isWorktree,
        gitBranch: binding?.gitBranch,
        boundAccountId: boundAccount?.id || null,
        boundAccountLabel: boundAccount?.label || null,
        boundAccountColor: boundAccount?.color || null,
        status: this.liveStatuses.get(record.sessionId) || 'idle',
        snapshotCount: 0,
        messageCount: record.messages.length
      }
      const list = sessionsByCwd.get(record.cwd) || []
      list.push(summary)
      sessionsByCwd.set(record.cwd, list)
    }

    const groups: ProjectGroup[] = []
    for (const [cwd, sessions] of sessionsByCwd.entries()) {
      sessions.sort((a, b) => b.updatedAt - a.updatedAt)
      const isGitRepo = existsSync(join(cwd, '.git'))
      groups.push({
        cwd,
        projectName: basename(cwd) || cwd,
        isGitRepo,
        sessions,
        latestUpdatedAt: sessions[0]?.updatedAt || 0
      })
    }

    groups.sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt)
    this.cachedGroups = groups
    for (const cachedPath of this.sampleCache.keys()) {
      if (!seenTranscriptPaths.has(cachedPath)) this.sampleCache.delete(cachedPath)
    }
    return groups
  }

  public listProjectGroups(): ProjectGroup[] {
    if (this.cachedGroups.length === 0) {
      return this.rebuildIndex()
    }
    return this.cachedGroups
  }

  public findSessionSummary(sessionId: string): SessionSummary | null {
    for (const group of this.listProjectGroups()) {
      const hit = group.sessions.find((s) => s.sessionId === sessionId)
      if (hit) return hit
    }
    return null
  }

  /** Where the chat's transcript is, or null. */
  public transcriptPath(sessionId: string): string | null {
    return this.locateSessionJsonlPath(sessionId)
  }

  /**
   * True when a Claude Code process outside AgentHub (Claude.app's, or one in a terminal) is
   * working in this chat right now, per Claude Code's own list of running sessions. Callers rule
   * out AgentHub's own turns first: they register there too.
   */
  public runningOutsideAgentHub(sessionId: string): boolean {
    const now = Date.now()
    if (!this.busyCliSessions || now - this.busyCliSessions.at > 2_000) {
      const ids = new Set<string>()
      for (const [sid, meta] of this.loadCliPidSessions()) {
        if (meta.status !== 'busy') continue
        if (typeof meta.pid === 'number' && !processAlive(meta.pid)) continue
        ids.add(sid)
      }
      this.busyCliSessions = { at: now, ids }
    }
    return this.busyCliSessions.ids.has(sessionId)
  }

  private locateSessionJsonlPath(sessionId: string): string | null {
    const summary = this.findSessionSummary(sessionId)
    if (summary?.projectSlug) {
      const direct = join(
        this.projectsDir,
        summary.projectSlug,
        `${sessionId}.jsonl`
      )
      if (existsSync(direct)) return direct
    }

    if (!existsSync(this.projectsDir)) return null
    try {
      for (const slug of readdirSync(this.projectsDir)) {
        const candidate = join(this.projectsDir, slug, `${sessionId}.jsonl`)
        if (existsSync(candidate)) return candidate
      }
    } catch {
      // Ignore
    }
    return null
  }

  /**
   * What Claude.app's record of a chat needs, from the first and last rows of its transcript.
   * `startedInClaudeApp` tells whether its first prompt was typed there.
   */
  private readChatFacts(
    sessionId: string
  ): (ClaudeAppChatInfo & { startedInClaudeApp: boolean }) | null {
    const jsonlPath = this.locateSessionJsonlPath(sessionId)
    if (!jsonlPath) return null
    let first = 0
    let last = 0
    let lastPromptAt: number | undefined
    let aiTitle = ''
    let fileTitle = ''
    let firstPrompt = ''
    let firstPromptFrom = ''
    let firstPromptVersion = ''
    let cwd = ''
    let model = ''
    let promptCount = 0
    for (const line of readHeadAndTailLines(jsonlPath)) {
      let obj: any
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      const t = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
      if (!Number.isNaN(t)) {
        if (!first || t < first) first = t
        if (t > last) last = t
      }
      if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') aiTitle = obj.aiTitle
      if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') fileTitle = obj.customTitle
      if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd
      if (obj.type === 'assistant' && typeof obj.message?.model === 'string' && !obj.message.model.startsWith('<')) {
        model = obj.message.model
      }
      const prompt = extractUserPrompt(obj)
      if (prompt) {
        promptCount++
        if (!Number.isNaN(t)) lastPromptAt = t
        if (!firstPrompt) {
          firstPrompt = prompt.text.replace(/\s+/g, ' ').trim()
          firstPromptFrom = typeof obj.entrypoint === 'string' ? obj.entrypoint : ''
          firstPromptVersion = typeof obj.version === 'string' ? obj.version : ''
        }
      }
    }
    const userTitle = this.bindings[sessionId]?.customTitle || fileTitle
    const fallbackCwd = this.findSessionSummary(sessionId)?.cwd || ''
    // Claude.app runs only the Claude Code it bundles: another version means AgentHub wrote it
    const bundled = this.claudeApp.bundledCliVersions()
    const startedInClaudeApp =
      firstPromptFrom === 'claude-desktop' &&
      (bundled.size === 0 || !firstPromptVersion || bundled.has(firstPromptVersion))
    return {
      cliSessionId: sessionId,
      cwd: cwd || fallbackCwd,
      title: (userTitle || aiTitle || firstPrompt.slice(0, 50) || 'AgentHub 对话').trim(),
      titleFromUser: Boolean(userTitle),
      model: model || undefined,
      createdAt: first || Date.now(),
      lastActivityAt: last || Date.now(),
      lastPromptAt,
      promptCount: Math.max(promptCount, 1),
      startedInClaudeApp
    }
  }

  /**
   * Lists an AgentHub chat in Claude.app too (from Claude.app's next start): writes Claude.app's
   * record of it when there is none, or refreshes the one AgentHub wrote earlier. Chats Claude.app
   * made keep their own record untouched, and a record the user deleted in Claude.app stays gone.
   */
  public syncChatToClaudeApp(
    sessionId: string,
    turn: { model?: string; effort?: string; permissionMode?: UiPermissionMode } = {}
  ): void {
    if (!CLAUDE_SESSION_ID.test(sessionId)) return
    try {
      const facts = this.readChatFacts(sessionId)
      if (!facts?.cwd) return
      const info: ClaudeAppChatInfo = {
        ...facts,
        lastActivityAt: Math.max(facts.lastActivityAt, Date.now()),
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.effort ? { effort: turn.effort } : {}),
        ...(turn.permissionMode ? { permissionMode: turn.permissionMode } : {})
      }
      const written = this.bindings[sessionId]?.claudeAppRecord
      if (written) {
        const file = this.claudeApp.findById(written)
        if (file) this.claudeApp.refresh(file, info)
        return
      }
      if (this.claudeApp.indexByCliSession().has(sessionId)) return
      const localId = this.claudeApp.create(info)
      if (localId) {
        this.bindings[sessionId] = { ...this.bindings[sessionId], claudeAppRecord: localId }
        this.saveBindings()
      }
    } catch (err) {
      console.warn('[claude-app] could not write the chat record', err)
    }
  }

  /** True when the user opened this chat in Claude.app at or after `since` (Claude.app records that). */
  public claudeAppOpenedSince(sessionId: string, since: number): boolean {
    const localId = this.findSessionSummary(sessionId)?.desktopLocalId
    const record = localId ? this.claudeApp.findById(localId) : null
    return Number(record?.data.lastFocusedAt) >= since
  }

  /**
   * Once at startup: lists in Claude.app the Claude chats AgentHub ran before it wrote records.
   * A chat that began in Claude.app and has no record there was deleted there, so it is skipped.
   */
  public backfillClaudeAppRecords(): number {
    let created = 0
    try {
      const listed = this.claudeApp.indexByCliSession()
      for (const [sessionId, binding] of Object.entries(this.bindings)) {
        if (!CLAUDE_SESSION_ID.test(sessionId) || binding.claudeAppRecord || listed.has(sessionId)) {
          continue
        }
        const facts = this.readChatFacts(sessionId)
        if (!facts?.cwd || facts.startedInClaudeApp || !existsSync(facts.cwd)) continue
        const localId = this.claudeApp.create({
          ...facts,
          ...(binding.permissionMode ? { permissionMode: binding.permissionMode } : {})
        })
        if (!localId) break
        binding.claudeAppRecord = localId
        created++
      }
    } catch (err) {
      console.warn('[claude-app] could not list earlier chats', err)
    }
    if (created > 0) this.saveBindings()
    return created
  }

  /** The last prompt recorded in the session's transcript (null if none or no transcript). */
  public findLastUserPrompt(sessionId: string): UserPromptInfo | null {
    const jsonlPath = this.locateSessionJsonlPath(sessionId)
    return jsonlPath ? readLastUserPrompt(jsonlPath) : null
  }

  /**
   * Where Claude Code should resume to continue a session from just before one of its user
   * messages (edit, rewind, fork); null if that message is not in the transcript.
   */
  public async findResumePointBefore(
    sessionId: string,
    userUuid: string
  ): Promise<{ resumeAt: string | null } | null> {
    const jsonlPath = this.locateSessionJsonlPath(sessionId)
    if (!jsonlPath || !existsSync(jsonlPath)) return null
    const summary = this.findSessionSummary(sessionId)
    const cwd = summary ? summary.cwd : homedir()
    const parser = await this.withTranscriptLock(sessionId, () =>
      this.readTranscriptIncrementally(sessionId, jsonlPath, cwd)
    )
    return parser.resumePointBefore(userUuid)
  }

  /** Sidebar facts from a transcript's first and last rows, re-read only when the file changes. */
  private sampleTranscript(
    jsonlPath: string,
    st: { size: number; mtimeMs: number }
  ): TranscriptSample {
    const cached = this.sampleCache.get(jsonlPath)
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.sample
    }
    const sample = sampleTranscriptLines(readHeadAndTailLines(jsonlPath))
    this.sampleCache.set(jsonlPath, { size: st.size, mtimeMs: st.mtimeMs, sample })
    return sample
  }

  /**
   * Parses the conversation and file snapshots from `<sessionId>.jsonl`. The parsed state is
   * kept per session, so after a turn only the rows appended since the last read are parsed,
   * and the file is read without blocking the main process.
   */
  public async getSessionDetail(
    sessionId: string
  ): Promise<SessionDetailPayload | null> {
    const vendorRecord = this.vendorSessions?.get(sessionId)
    if (vendorRecord) {
      const found = this.findSessionSummary(sessionId)
      const summary: SessionSummary = found || {
        sessionId,
        vendor: vendorRecord.vendor,
        projectSlug: vendorRecord.cwd.replace(/[/.]/g, '-'),
        cwd: vendorRecord.cwd,
        projectName: basename(vendorRecord.cwd) || vendorRecord.cwd,
        title: vendorRecord.title,
        createdAt: vendorRecord.createdAt,
        updatedAt: vendorRecord.updatedAt,
        model: vendorRecord.model,
        status: this.liveStatuses.get(sessionId) || 'idle',
        snapshotCount: 0
      }
      return {
        summary: { ...summary, messageCount: vendorRecord.messages.length },
        messages: vendorRecord.messages,
        snapshots: []
      }
    }

    const summary = this.findSessionSummary(sessionId)
    const jsonlPath = this.locateSessionJsonlPath(sessionId)
    if (!summary && !jsonlPath) return null

    const effectiveSummary: SessionSummary = summary || {
      sessionId,
      projectSlug: '',
      cwd: homedir(),
      projectName: basename(homedir()),
      title: `会话 ${sessionId.slice(0, 8)}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'idle',
      snapshotCount: 0
    }

    if (!jsonlPath || !existsSync(jsonlPath)) {
      return { summary: effectiveSummary, messages: [], snapshots: [] }
    }

    const parser = await this.withTranscriptLock(sessionId, () =>
      this.readTranscriptIncrementally(sessionId, jsonlPath, effectiveSummary.cwd)
    )
    const { messages, snapshots } = parser.result()
    return {
      summary: {
        ...effectiveSummary,
        snapshotCount: Math.max(effectiveSummary.snapshotCount, snapshots.length),
        messageCount: messages.length
      },
      messages,
      snapshots
    }
  }

  /** Runs transcript reads for one session one at a time, so rows are never fed twice. */
  private async withTranscriptLock<T>(
    sessionId: string,
    job: () => Promise<T>
  ): Promise<T> {
    const previous = this.transcriptJobs.get(sessionId) || Promise.resolve()
    const next = previous.catch(() => undefined).then(job)
    this.transcriptJobs.set(sessionId, next)
    try {
      return await next
    } finally {
      if (this.transcriptJobs.get(sessionId) === next) {
        this.transcriptJobs.delete(sessionId)
      }
    }
  }

  private async readTranscriptIncrementally(
    sessionId: string,
    jsonlPath: string,
    cwd: string
  ): Promise<TranscriptParser> {
    const st = await stat(jsonlPath)
    let entry = this.transcriptCache.get(sessionId)
    // Start over if the file was replaced, truncated or moved, or the project folder changed
    if (
      !entry ||
      entry.path !== jsonlPath ||
      entry.ino !== st.ino ||
      entry.cwd !== cwd ||
      st.size < entry.offset
    ) {
      entry = {
        path: jsonlPath,
        ino: st.ino,
        cwd,
        offset: 0,
        lastUsed: 0,
        parser: new TranscriptParser(sessionId, cwd)
      }
    }
    entry.lastUsed = Date.now()
    this.transcriptCache.set(sessionId, entry)
    this.evictTranscriptCache()
    if (st.size === entry.offset) return entry.parser

    const handle = await open(jsonlPath, 'r')
    try {
      let pos = entry.offset
      let pending: Buffer = Buffer.alloc(0)
      let bytesSinceYield = 0
      while (pos < st.size) {
        const want = Math.min(TRANSCRIPT_CHUNK_BYTES, st.size - pos)
        const buf = Buffer.alloc(want)
        const { bytesRead } = await handle.read(buf, 0, want, pos)
        if (bytesRead <= 0) break
        pos += bytesRead
        const data =
          pending.length > 0
            ? Buffer.concat([pending, buf.subarray(0, bytesRead)])
            : buf.subarray(0, bytesRead)
        let start = 0
        let nl = data.indexOf(0x0a, start)
        while (nl !== -1) {
          if (nl > start) entry.parser.feedLine(data.toString('utf8', start, nl))
          bytesSinceYield += nl - start + 1
          start = nl + 1
          if (bytesSinceYield >= TRANSCRIPT_YIELD_BYTES) {
            // Let streaming events and other IPC run while a big session loads
            bytesSinceYield = 0
            await new Promise<void>((r) => setImmediate(r))
          }
          nl = data.indexOf(0x0a, start)
        }
        pending = data.subarray(start)
        entry.offset = pos - pending.length
      }
      if (pending.length > 0) {
        // A last row without a newline is consumed only once it is complete JSON
        const text = pending.toString('utf8')
        try {
          JSON.parse(text)
          entry.parser.feedLine(text)
          entry.offset = pos
        } catch {
          // Still being written; picked up on the next read
        }
      }
    } finally {
      await handle.close()
    }
    return entry.parser
  }

  private evictTranscriptCache(): void {
    const excess = this.transcriptCache.size - MAX_CACHED_TRANSCRIPTS
    if (excess <= 0) return
    const byAge = [...this.transcriptCache.entries()].sort(
      (a, b) => a[1].lastUsed - b[1].lastUsed
    )
    for (const [id] of byAge.slice(0, excess)) {
      if (!this.transcriptJobs.has(id)) this.transcriptCache.delete(id)
    }
  }
}
