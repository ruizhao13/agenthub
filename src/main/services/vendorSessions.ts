import { existsSync, mkdirSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import type { ChatTurnMessage } from '@shared/types'
import { readJsonWithRecovery, writeJsonAtomic } from './jsonStore'

/**
 * AgentHub's own record of a Gemini or Codex chat: what the sidebar lists and what a tab
 * shows when the chat is opened again. The agy conversation / Codex thread it continues is
 * `nativeId`; it can change (e.g. agy lost the conversation) while the chat keeps its id.
 */
export interface VendorSessionRecord {
  sessionId: string
  vendor: 'gemini' | 'codex'
  nativeId: string | null
  cwd: string
  title: string
  model?: string
  accountId?: string
  createdAt: number
  updatedAt: number
  messages: ChatTurnMessage[]
  /**
   * The last user message, if its turn failed before the agent saw it (e.g. the CLI refused
   * the model). A retry then sends it again instead of asking the agent to "continue".
   */
  undeliveredUserId?: string | null
}

const isRecord = (v: unknown): v is VendorSessionRecord =>
  Boolean(v) &&
  typeof v === 'object' &&
  typeof (v as VendorSessionRecord).sessionId === 'string' &&
  ((v as VendorSessionRecord).vendor === 'gemini' || (v as VendorSessionRecord).vendor === 'codex') &&
  Array.isArray((v as VendorSessionRecord).messages)

/** Session ids become file names; keep them to safe characters. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/

export class VendorSessionStore {
  private cache = new Map<string, { mtimeMs: number; record: VendorSessionRecord }>()

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true })
  }

  private pathOf(sessionId: string): string | null {
    return SAFE_ID.test(sessionId) ? join(this.root, `${sessionId}.json`) : null
  }

  has(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false
    const p = this.pathOf(sessionId)
    return Boolean(p && (this.cache.has(sessionId) || existsSync(p)))
  }

  get(sessionId: string | null | undefined): VendorSessionRecord | null {
    if (!sessionId) return null
    const p = this.pathOf(sessionId)
    if (!p || !existsSync(p)) return null
    let mtimeMs = 0
    try {
      mtimeMs = statSync(p).mtimeMs
    } catch {
      return null
    }
    const cached = this.cache.get(sessionId)
    if (cached && cached.mtimeMs === mtimeMs) return cached.record
    const loaded = readJsonWithRecovery(p, isRecord)
    if (!loaded.value) return null
    this.cache.set(sessionId, { mtimeMs, record: loaded.value })
    return loaded.value
  }

  save(record: VendorSessionRecord): void {
    const p = this.pathOf(record.sessionId)
    if (!p) throw new Error(`会话编号不合法：${record.sessionId}`)
    writeJsonAtomic(p, record, { keepBackup: false, indent: 0 })
    let mtimeMs = Date.now()
    try {
      mtimeMs = statSync(p).mtimeMs
    } catch {
      // The next read simply loads it from disk
    }
    this.cache.set(record.sessionId, { mtimeMs, record })
  }

  /** Every saved chat (read from disk only when a file changed). */
  list(): VendorSessionRecord[] {
    let files: string[] = []
    try {
      files = readdirSync(this.root).filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    } catch {
      return []
    }
    const out: VendorSessionRecord[] = []
    const seen = new Set<string>()
    for (const f of files) {
      const id = f.slice(0, -'.json'.length)
      const record = this.get(id)
      if (record) {
        out.push(record)
        seen.add(id)
      }
    }
    for (const id of [...this.cache.keys()]) {
      if (!seen.has(id)) this.cache.delete(id)
    }
    return out
  }
}
