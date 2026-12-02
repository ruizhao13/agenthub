import { execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { join } from 'path'
import type { UiPermissionMode } from '@shared/types'
import { writeJsonAtomic } from './jsonStore'

/**
 * Claude.app lists a Claude Code chat when one of its account folders
 * (`claude-code-sessions/<account>/<org>/`) holds a small record of it, `local_<uuid>.json`, that
 * points at the chat's transcript (`cliSessionId`). The conversation itself is the transcript both
 * apps share, so a record is all Claude.app needs to show a chat started in AgentHub and continue
 * it. Claude.app reads these records when it starts, so a new one shows up after its next start.
 */

/** What AgentHub knows about one of its chats when it writes Claude.app's record of it. */
export interface ClaudeAppChatInfo {
  cliSessionId: string
  cwd: string
  title: string
  /** The user named the chat, so Claude.app keeps the name instead of making its own. */
  titleFromUser: boolean
  model?: string
  effort?: string
  permissionMode?: UiPermissionMode
  createdAt: number
  lastActivityAt: number
  lastPromptAt?: number
  promptCount: number
}

export interface ClaudeAppRecordFile {
  path: string
  data: Record<string, any>
}

const RECORD_FILE = /^local_[0-9a-f-]+\.json$/i

/** Claude.app's settings for a new chat, copied from the records it wrote itself. */
const DEFAULT_FIELDS = [
  'chromePermissionMode',
  'remoteMcpServersConfig',
  'interruptedAwaitingPerson',
  'lastSpawnRootDetected',
  'autoChosenInApp',
  'steeredByRemoteClient',
  'remoteControlAutoEligible',
  'startedFromEnvironmentId',
  'classifierSummaryEnabled',
  'reportFindingsCard',
  'turnBoxDeclared',
  'turnBoxMounted',
  'autoModeServerFallbackPrompt',
  'sendToProjectRemoteControlOffer'
]

/** Claude.app stores Claude Code's own names for the modes. */
const CLAUDE_APP_MODE: Record<UiPermissionMode, string> = {
  ask: 'default',
  auto: 'auto',
  plan: 'plan',
  bypass: 'bypassPermissions'
}

const CLAUDE_APP_PROCESS = '/Applications/Claude.app/Contents/MacOS/Claude'
let startedAtCache: { at: number; value: number | null } | null = null

/**
 * When Claude.app last started, or null when it isn't running. Claude.app holds the chats it has
 * open in memory until it quits, so turns written elsewhere after this moment are new to it.
 */
export function claudeAppStartedAt(): number | null {
  const now = Date.now()
  if (startedAtCache && now - startedAtCache.at < 10_000) return startedAtCache.value
  let value: number | null = null
  try {
    const out = execFileSync('ps', ['-axo', 'etime=,comm='], { encoding: 'utf8', timeout: 2000 })
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/)
      if (!m || m[5] !== CLAUDE_APP_PROCESS) continue
      const [days, hours, minutes, seconds] = [m[1], m[2], m[3], m[4]].map((v) => Number(v) || 0)
      value = now - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
      break
    }
  } catch {
    value = null
  }
  startedAtCache = { at: now, value }
  return value
}

function readRecord(path: string): ClaudeAppRecordFile | null {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? { path, data } : null
  } catch {
    return null
  }
}

/** The most common value of a field (Claude.app's default for it), or undefined. */
function commonValue(records: ClaudeAppRecordFile[], key: string): unknown {
  const counts = new Map<string, number>()
  for (const r of records) {
    if (!(key in r.data)) continue
    const k = JSON.stringify(r.data[key])
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  let best: string | undefined
  let bestCount = 0
  for (const [k, n] of counts) {
    if (n > bestCount) {
      best = k
      bestCount = n
    }
  }
  return best === undefined ? undefined : JSON.parse(best)
}

export class ClaudeAppRecords {
  constructor(private readonly root: string) {}

  /**
   * The Claude Code versions Claude.app bundles (`Claude/claude-code/<version>/`). Claude.app only
   * runs these, so a transcript row written by another version came from elsewhere, even if it
   * says `claude-desktop` (an AgentHub started from a Claude.app chat inherited that label).
   */
  bundledCliVersions(): Set<string> {
    try {
      return new Set(
        readdirSync(join(this.root, '..', 'claude-code')).filter((v) => /^\d+\.\d+\.\d+/.test(v))
      )
    } catch {
      return new Set()
    }
  }

  /** `<root>/<account>/<org>` folders, one per Claude.app account. */
  private accountFolders(): string[] {
    const folders: string[] = []
    if (!existsSync(this.root)) return folders
    for (const account of readdirSync(this.root)) {
      if (account.startsWith('.')) continue
      let orgs: string[] = []
      try {
        orgs = readdirSync(join(this.root, account)).filter((d) => !d.startsWith('.'))
      } catch {
        continue
      }
      for (const org of orgs) {
        const dir = join(this.root, account, org)
        try {
          if (statSync(dir).isDirectory()) folders.push(dir)
        } catch {
          // Gone meanwhile
        }
      }
    }
    return folders
  }

  private recordsIn(dir: string): ClaudeAppRecordFile[] {
    let files: string[] = []
    try {
      files = readdirSync(dir).filter((f) => RECORD_FILE.test(f))
    } catch {
      return []
    }
    return files.map((f) => readRecord(join(dir, f))).filter((r): r is ClaudeAppRecordFile => !!r)
  }

  /** Claude.app's records by transcript id, across all its account folders. */
  indexByCliSession(): Map<string, ClaudeAppRecordFile> {
    const index = new Map<string, ClaudeAppRecordFile>()
    for (const dir of this.accountFolders()) {
      for (const r of this.recordsIn(dir)) {
        if (typeof r.data.cliSessionId === 'string') index.set(r.data.cliSessionId, r)
      }
    }
    return index
  }

  /** The record with this id (`local_…`), or null when it is gone, e.g. deleted in Claude.app. */
  findById(localId: string): ClaudeAppRecordFile | null {
    if (!RECORD_FILE.test(`${localId}.json`)) return null
    for (const dir of this.accountFolders()) {
      const path = join(dir, `${localId}.json`)
      if (existsSync(path)) return readRecord(path)
    }
    return null
  }

  /**
   * The account the user last used in Claude.app: the folder holding the chat opened there most
   * recently. Only Claude.app writes `lastFocusedAt`, so AgentHub's own records don't sway it.
   */
  private activeFolder(): { dir: string; records: ClaudeAppRecordFile[] } | null {
    let best: { dir: string; records: ClaudeAppRecordFile[]; score: number } | null = null
    for (const dir of this.accountFolders()) {
      const records = this.recordsIn(dir)
      if (records.length === 0) continue
      const score = Math.max(
        ...records.map((r) => Number(r.data.lastFocusedAt) || Number(r.data.lastActivityAt) / 1e3 || 0)
      )
      if (!best || score > best.score) best = { dir, records, score }
    }
    return best
  }

  /**
   * Writes Claude.app's record of a chat it doesn't list, with Claude.app's own defaults for
   * everything AgentHub doesn't know. Returns the record's id, or null when Claude.app has no
   * account folder with a chat in it to learn from.
   */
  create(info: ClaudeAppChatInfo): string | null {
    const folder = this.activeFolder()
    if (!folder) return null
    const own = folder.records.filter((r) => typeof r.data.lastFocusedAt === 'number')
    const learnFrom = own.length > 0 ? own : folder.records

    const defaults: Record<string, unknown> = {}
    for (const key of DEFAULT_FIELDS) {
      const v = commonValue(learnFrom, key)
      if (v !== undefined) defaults[key] = v
    }
    // What Claude.app last added to Claude's instructions; it records this for every chat
    const newest = [...learnFrom]
      .filter((r) => r.data.promptAppendSnapshot)
      .sort((a, b) => (Number(b.data.lastActivityAt) || 0) - (Number(a.data.lastActivityAt) || 0))[0]

    let realPath = info.cwd
    try {
      realPath = realpathSync(info.cwd)
    } catch {
      // Keep the path as recorded
    }
    // Git details Claude.app already worked out for the same folder
    const sameFolder = learnFrom.find(
      (r) => r.data.folderPlace?.realPath === realPath && Array.isArray(r.data.gitAnchors)
    )

    const localId = `local_${randomUUID()}`
    const record: Record<string, unknown> = {
      ...defaults,
      sessionId: localId,
      cliSessionId: info.cliSessionId,
      cwd: info.cwd,
      originCwd: info.cwd,
      folderPlace: { cwd: info.cwd, realPath },
      ...(sameFolder
        ? {
            gitAnchors: sameFolder.data.gitAnchors,
            ...(typeof sameFolder.data.gitAnchorsFolderRealpath === 'string'
              ? { gitAnchorsFolderRealpath: sameFolder.data.gitAnchorsFolderRealpath }
              : {})
          }
        : {}),
      createdAt: info.createdAt,
      lastActivityAt: info.lastActivityAt,
      lastTurnEdgeAt: info.lastActivityAt,
      latestUserFrameAt: info.lastPromptAt ?? info.lastActivityAt,
      model: info.model || commonValue(learnFrom, 'model'),
      effort: info.effort || commonValue(learnFrom, 'effort'),
      permissionMode: info.permissionMode
        ? CLAUDE_APP_MODE[info.permissionMode]
        : commonValue(learnFrom, 'permissionMode'),
      isArchived: false,
      title: info.title,
      titleSource: info.titleFromUser ? 'user' : 'auto',
      completedTurns: info.promptCount,
      alwaysAllowedReasons: [],
      sessionPermissionUpdates: [],
      spawnSeed: {},
      ...(newest ? { promptAppendSnapshot: newest.data.promptAppendSnapshot } : {})
    }
    writeJsonAtomic(join(folder.dir, `${localId}.json`), record, {
      keepBackup: false,
      indent: 0,
      mode: 0o600
    })
    return localId
  }

  /** Brings a record AgentHub wrote up to date after another turn in AgentHub. */
  refresh(file: ClaudeAppRecordFile, info: ClaudeAppChatInfo): void {
    const d = file.data
    const lastActivityAt = Math.max(Number(d.lastActivityAt) || 0, info.lastActivityAt)
    const next: Record<string, unknown> = {
      ...d,
      lastActivityAt,
      lastTurnEdgeAt: lastActivityAt,
      latestUserFrameAt: Math.max(Number(d.latestUserFrameAt) || 0, info.lastPromptAt || 0) || lastActivityAt,
      completedTurns: (Number(d.completedTurns) || 0) + 1,
      ...(info.model ? { model: info.model } : {}),
      ...(info.effort ? { effort: info.effort } : {}),
      ...(info.permissionMode ? { permissionMode: CLAUDE_APP_MODE[info.permissionMode] } : {})
    }
    // A name the user gave (in either app) stays; otherwise follow Claude Code's latest title
    if (info.titleFromUser) {
      next.title = info.title
      next.titleSource = 'user'
    } else if (d.titleSource !== 'user' && info.title) {
      next.title = info.title
    }
    let mode = 0o600
    try {
      mode = statSync(file.path).mode & 0o777
    } catch {
      // Keep the default
    }
    writeJsonAtomic(file.path, next, { keepBackup: false, indent: 0, mode })
  }
}
