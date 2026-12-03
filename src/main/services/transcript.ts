import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'fs'
import { basename, join, resolve } from 'path'
import type {
  ChatContentBlock,
  ChatTurnMessage,
  FileAttachment,
  FileSnapshotPoint,
  QuoteItem,
  SnapshotTrackedFile
} from '@shared/types'
import { agentHubNoteLabel, isAgentHubNote } from '@shared/relay'
import { parseQuotedPrompt } from '@shared/quotes'
import { splitFileMentions } from '@shared/attachments'

type ToolUseBlock = Extract<ChatContentBlock, { type: 'tool_use' }>

/** Splits AgentHub's `<quoted_context …>` blocks (and the comments on them) off a recorded prompt. */
export function parseQuotedContextFromUserText(rawText: string): {
  cleanText: string
  quotes: QuoteItem[]
} {
  return parseQuotedPrompt(rawText)
}

export interface UserPromptInfo {
  /** Prompt text with attached files' mentions and quoted context removed. */
  text: string
  imageCount: number
  fileCount: number
}

/** A recorded prompt's text without its file mentions and quotes, and how many files it named. */
function promptTextOf(raw: string): { text: string; fileCount: number } {
  const { files, text } = splitFileMentions(raw)
  return { text: parseQuotedContextFromUserText(text).cleanText, fileCount: files.length }
}

// User rows that Claude Code writes on its own: slash commands, reminders, background task
// notifications and interruption markers. None of them is a prompt the user typed.
const NON_PROMPT_PREFIXES = [
  '<local-command-',
  '<command-',
  '<task-notification>',
  '<system-reminder>',
  '[Request interrupted by user'
]

function isNonPromptText(text: string): boolean {
  return NON_PROMPT_PREFIXES.some((p) => text.startsWith(p))
}

/** Returns the prompt carried by a transcript row, or null if the row is not a typed prompt. */
export function extractUserPrompt(obj: any): UserPromptInfo | null {
  if (!obj || obj.type !== 'user' || !obj.message) return null
  if (
    obj.isMeta ||
    obj.isSidechain ||
    obj.isCompactSummary ||
    obj.isVisibleInTranscriptOnly
  ) {
    return null
  }

  const content = obj.message.content
  if (typeof content === 'string') {
    if (isNonPromptText(content)) return null
    return { ...promptTextOf(content), imageCount: 0 }
  }
  if (!Array.isArray(content)) return null

  const texts: string[] = []
  let imageCount = 0
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (!isNonPromptText(part.text)) texts.push(part.text)
    } else if (part?.type === 'image') {
      imageCount++
    }
  }
  const joined = texts.join('\n')
  if (!joined.trim() && imageCount === 0) return null
  return { ...promptTextOf(joined), imageCount }
}

/**
 * Appends one row to a transcript in Claude Code's own format. Starts a new line first if
 * the file does not end with one, so an existing row is never extended.
 */
export function appendTranscriptRow(jsonlPath: string, row: unknown): void {
  let prefix = ''
  const fd = openSync(jsonlPath, 'r')
  try {
    const size = fstatSync(fd).size
    if (size > 0) {
      const last = Buffer.alloc(1)
      readSync(fd, last, 0, 1, size - 1)
      if (last[0] !== 0x0a) prefix = '\n'
    }
  } finally {
    closeSync(fd)
  }
  appendFileSync(jsonlPath, `${prefix}${JSON.stringify(row)}\n`)
}

/** Yields the file's lines from last to first, reading it in chunks from the end. */
function* linesBackward(fd: number, size: number): Generator<string> {
  const CHUNK = 256 * 1024
  let pos = size
  let fragment = Buffer.alloc(0) // start of a line whose beginning lies in an earlier chunk
  while (pos > 0) {
    const start = Math.max(0, pos - CHUNK)
    const buf = Buffer.alloc(pos - start)
    readSync(fd, buf, 0, buf.length, start)
    pos = start
    const data = fragment.length ? Buffer.concat([buf, fragment]) : buf
    let end = data.length
    while (end > 0) {
      const nl = data.lastIndexOf(0x0a, end - 1)
      if (nl === -1) break
      if (end > nl + 1) yield data.subarray(nl + 1, end).toString('utf8')
      end = nl
    }
    fragment = data.subarray(0, end)
  }
  if (fragment.length > 0) yield fragment.toString('utf8')
}

/**
 * Finds the most recent prompt the user (or AgentHub on their behalf) sent in a session,
 * scanning the transcript from the end so huge sessions stay cheap.
 */
export function readLastUserPrompt(jsonlPath: string): UserPromptInfo | null {
  let fd: number
  try {
    fd = openSync(jsonlPath, 'r')
  } catch {
    return null
  }
  try {
    const size = fstatSync(fd).size
    for (const line of linesBackward(fd, size)) {
      if (!line.includes('"user"')) continue
      let obj: unknown
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      const prompt = extractUserPrompt(obj)
      if (prompt) return prompt
    }
    return null
  } finally {
    closeSync(fd)
  }
}

/** A message sent mid-turn (a `queued_command` prompt: text, or images and text) as a chat message. */
function queuedPromptMessage(
  prompt: unknown,
  id: string,
  timestamp: number
): ChatTurnMessage | null {
  const blocks: ChatContentBlock[] = []
  const quotes: QuoteItem[] = []
  const files: FileAttachment[] = []
  const addText = (raw: string): void => {
    if (isNonPromptText(raw) || raw.startsWith('<command-message>')) return
    const mentioned = splitFileMentions(raw)
    files.push(...mentioned.files)
    const parsed = parseQuotedContextFromUserText(mentioned.text)
    quotes.push(...parsed.quotes)
    if (parsed.cleanText) blocks.push({ type: 'text', text: parsed.cleanText })
  }
  if (typeof prompt === 'string') {
    addText(prompt)
  } else if (Array.isArray(prompt)) {
    for (const part of prompt) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        addText(part.text)
      } else if (part?.type === 'image' && part.source?.type === 'base64' && part.source?.data) {
        blocks.push({
          type: 'image',
          mediaType: part.source.media_type || 'image/png',
          data: part.source.data
        })
      }
    }
  }
  if (blocks.length === 0 && quotes.length === 0 && files.length === 0) return null
  return {
    id,
    role: 'user',
    timestamp,
    blocks,
    quotes: quotes.length > 0 ? quotes : undefined,
    files: files.length > 0 ? files.map((f, i) => ({ ...f, id: `restored_file_${i}` })) : undefined
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return JSON.stringify(content ?? '')
}

/** A conversation row's place in the session's tree of rows. */
interface ChainRow {
  parent: string | null
  /** Set on a compaction boundary: the row it continues from (its `parent` is null). */
  logicalParent: string | null
  type: string
  /** A prompt that starts a turn (typed by the user or sent by AgentHub for them). */
  isPrompt: boolean
  /** The app that wrote the row, from Claude Code's `entrypoint`: 'Claude.app' or 'AgentHub'. */
  app?: string
}

/** How Claude Code names the program that ran it, for the two apps that share these chats. */
const APP_OF_ENTRYPOINT: Record<string, string> = {
  'claude-desktop': 'Claude.app',
  'sdk-ts': 'AgentHub'
}

/** Two apps continued the chat from the same point: the prompt shown and the other branch's root. */
interface CrossAppFork {
  shownPrompt: string
  hiddenRoot: string
}

/**
 * Turns transcript rows into chat messages and file snapshots. It is fed one line at a
 * time and keeps its state, so a session that grows can be parsed again from where the
 * last read stopped instead of from the start.
 *
 * Rows form a tree through `parentUuid`. Editing or rewinding to an earlier message makes
 * Claude Code continue from that point and leaves the old branch in the file, so only the
 * branch the session continues on (the one holding the newest row) is shown.
 */
export class TranscriptParser {
  readonly messages: ChatTurnMessage[] = []
  readonly snapshots: FileSnapshotPoint[] = []
  private readonly toolUseLookup = new Map<string, ToolUseBlock>()
  private readonly snapshotsByMessageId = new Map<string, FileSnapshotPoint>()
  private readonly snapshotIndexById = new Map<string, number>()
  private rollingTracked = new Map<string, SnapshotTrackedFile>()
  private readonly chain = new Map<string, ChainRow>()
  /** Child row uuids by parent uuid ('' for rows that start the conversation), in file order. */
  private readonly childrenOf = new Map<string, string[]>()
  private lastChainUuid: string | null = null
  /** The rows each message was built from, to drop messages that only exist on an old branch. */
  private readonly sourceRows = new Map<ChatTurnMessage, string[]>()

  constructor(
    private readonly sessionId: string,
    private readonly cwd: string
  ) {}

  private resolveAbsFile(relPath: string, realParentDir?: string): string {
    if (relPath.startsWith('/')) return relPath
    if (realParentDir) return join(realParentDir, basename(relPath))
    return resolve(this.cwd, relPath)
  }

  private trackedFile(relPath: string, info: any): SnapshotTrackedFile {
    return {
      relPath,
      absPath: this.resolveAbsFile(relPath, info?.realParentDir),
      backupFileName: info?.backupFileName ?? null,
      version: Number(info?.version || 1),
      backupTime: info?.backupTime
    }
  }

  private noteChainRow(obj: Record<string, any>): void {
    const uuid = String(obj.uuid)
    this.lastChainUuid = uuid
    if (this.chain.has(uuid)) return
    const parent = typeof obj.parentUuid === 'string' ? obj.parentUuid : null
    const logicalParent =
      typeof obj.logicalParentUuid === 'string' ? obj.logicalParentUuid : null
    const isPrompt =
      obj.type === 'user' &&
      (extractUserPrompt(obj) !== null ||
        (typeof obj.message?.content === 'string' && isAgentHubNote(obj.message.content)))
    const app = typeof obj.entrypoint === 'string' ? APP_OF_ENTRYPOINT[obj.entrypoint] : undefined
    this.chain.set(uuid, { parent, logicalParent, type: String(obj.type), isPrompt, app })
    // A compaction boundary restarts the chain but is not a second start of the conversation
    if (parent === null && logicalParent) return
    const key = parent ?? ''
    const kids = this.childrenOf.get(key)
    if (kids) kids.push(uuid)
    else this.childrenOf.set(key, [uuid])
  }

  private addSource(msg: ChatTurnMessage, rowUuid: unknown): void {
    if (typeof rowUuid !== 'string') return
    const rows = this.sourceRows.get(msg)
    if (rows) rows.push(rowUuid)
    else this.sourceRows.set(msg, [rowUuid])
  }

  /**
   * Rows on branches the session no longer continues on. Walking back from the newest row
   * gives the current branch; where a prompt on it has siblings, the session went back to
   * that point (edit or rewind), so those siblings and everything under them are the old
   * branch. Other siblings, such as parallel tool results, are left alone.
   *
   * A sibling prompt written by the other app is not an edit: Claude.app and AgentHub each
   * continued the chat from there, one without having seen the other's turns. Those are
   * reported as forks so the user sees the branch that is not shown.
   */
  private branches(): { dead: Set<string>; forks: CrossAppFork[] } {
    const dead = new Set<string>()
    const forks: CrossAppFork[] = []
    const current = new Set<string>()
    for (let cur = this.lastChainUuid; cur && !current.has(cur); ) {
      current.add(cur)
      const row = this.chain.get(cur)
      if (!row) break
      cur = row.parent ?? row.logicalParent
    }
    const stack: string[] = []
    for (const uuid of current) {
      const row = this.chain.get(uuid)
      if (!row?.isPrompt) continue
      for (const sibling of this.childrenOf.get(row.parent ?? '') || []) {
        if (current.has(sibling)) continue
        stack.push(sibling)
        const other = this.chain.get(sibling)
        if (other?.isPrompt && row.app && other.app && other.app !== row.app) {
          forks.push({ shownPrompt: uuid, hiddenRoot: sibling })
        }
      }
    }
    while (stack.length > 0) {
      const uuid = stack.pop() as string
      if (dead.has(uuid) || current.has(uuid)) continue
      dead.add(uuid)
      stack.push(...(this.childrenOf.get(uuid) || []))
    }
    return { dead, forks }
  }

  /** A row and everything under it. */
  private subtree(root: string): Set<string> {
    const rows = new Set<string>()
    const stack = [root]
    while (stack.length > 0) {
      const uuid = stack.pop() as string
      if (rows.has(uuid)) continue
      rows.add(uuid)
      stack.push(...(this.childrenOf.get(uuid) || []))
    }
    return rows
  }

  /** Puts a note where each cross-app fork starts, carrying the branch that is not shown. */
  private withForkNotes(shown: ChatTurnMessage[], forks: CrossAppFork[]): ChatTurnMessage[] {
    const out = [...shown]
    for (const fork of forks) {
      const hidden = this.subtree(fork.hiddenRoot)
      const hiddenMessages = this.messages.filter((m) => {
        const rows = this.sourceRows.get(m)
        return !!rows && rows.every((u) => hidden.has(u))
      })
      // Where Claude Code can pick that branch up again: its last user or assistant row
      let resumeAtUuid = ''
      for (const [uuid, row] of this.chain) {
        if (hidden.has(uuid) && (row.type === 'user' || row.type === 'assistant')) {
          resumeAtUuid = uuid
        }
      }
      const at = out.findIndex((m) => this.sourceRows.get(m)?.includes(fork.shownPrompt))
      if (hiddenMessages.length === 0 || !resumeAtUuid || at < 0) continue
      const hiddenBy = this.chain.get(fork.hiddenRoot)?.app || ''
      const shownBy = this.chain.get(fork.shownPrompt)?.app || ''
      const turns = hiddenMessages.filter((m) => m.role === 'user').length || 1
      out.splice(at, 0, {
        id: `fork_${fork.hiddenRoot}`,
        role: 'system',
        timestamp: out[at].timestamp,
        blocks: [
          {
            type: 'text',
            text: `这里分叉了：${hiddenBy} 从这里往后聊的 ${turns} 轮不在当前这一支上，${shownBy} 接着聊的时候没看到它们。`
          }
        ],
        fork: { hiddenBy, shownBy, hiddenMessages, resumeAtUuid }
      })
    }
    return out
  }

  /**
   * Where Claude Code should resume to continue the session from just before one of its user
   * messages: the nearest earlier user or assistant row (the CLI rejects other rows there).
   * `resumeAt` is null when nothing comes before it; the result is null if the message is
   * not in this transcript.
   */
  resumePointBefore(userUuid: string): { resumeAt: string | null } | null {
    const row = this.chain.get(userUuid)
    if (!row || row.type !== 'user') return null
    let cur = row.parent
    while (cur) {
      const r = this.chain.get(cur)
      if (!r) return null
      if (r.type === 'user' || r.type === 'assistant') return { resumeAt: cur }
      // The chain restarts at a compaction boundary; the CLI keeps the boundary itself
      if (r.parent === null && r.logicalParent) return { resumeAt: cur }
      cur = r.parent
    }
    return { resumeAt: null }
  }

  private putSnapshot(point: FileSnapshotPoint): void {
    this.snapshotsByMessageId.set(point.messageId, point)
    const idx = this.snapshotIndexById.get(point.messageId)
    if (idx === undefined) {
      this.snapshotIndexById.set(point.messageId, this.snapshots.length)
      this.snapshots.push(point)
    } else {
      this.snapshots[idx] = point
    }
  }

  feedLine(line: string): void {
    if (!line) return
    let obj: Record<string, any>
    try {
      obj = JSON.parse(line)
    } catch {
      return
    }
    const messages = this.messages
    if (
      typeof obj.uuid === 'string' &&
      !obj.isSidechain &&
      ('parentUuid' in obj || 'logicalParentUuid' in obj)
    ) {
      this.noteChainRow(obj)
    }

    // Replay file-history-snapshot & file-history-delta state across messageIds
    if (obj.type === 'file-history-snapshot' && obj.snapshot) {
      const msgId = String(obj.messageId || obj.snapshot.messageId || '')
      const backups = obj.snapshot.trackedFileBackups || {}
      this.rollingTracked = new Map<string, SnapshotTrackedFile>()
      for (const [relPath, info] of Object.entries<any>(backups)) {
        this.rollingTracked.set(relPath, this.trackedFile(relPath, info))
      }
      if (msgId && this.rollingTracked.size > 0) {
        this.putSnapshot({
          messageId: msgId,
          sessionId: this.sessionId,
          timestamp: obj.snapshot.timestamp ? Date.parse(obj.snapshot.timestamp) : Date.now(),
          files: [...this.rollingTracked.values()]
        })
      }
      return
    }

    if (obj.type === 'file-history-delta' && obj.trackingPath && obj.backup) {
      const msgId = String(obj.snapshotMessageId || obj.messageId || '')
      const relPath = String(obj.trackingPath)
      this.rollingTracked.set(relPath, this.trackedFile(relPath, obj.backup))
      if (msgId) {
        this.putSnapshot({
          messageId: msgId,
          sessionId: this.sessionId,
          timestamp: obj.timestamp ? Date.parse(obj.timestamp) : Date.now(),
          files: [...this.rollingTracked.values()]
        })
      }
      return
    }

    // Context compaction: one quiet marker instead of the long summary Claude Code inserts
    if (
      (obj.type === 'system' && obj.subtype === 'compact_boundary') ||
      (obj.type === 'user' && (obj.isCompactSummary || obj.isVisibleInTranscriptOnly))
    ) {
      const prev = messages[messages.length - 1]
      if (!(prev?.role === 'system' && prev.id.startsWith('compact_'))) {
        const manual = obj.compactMetadata?.trigger === 'manual'
        const marker: ChatTurnMessage = {
          id: `compact_${obj.uuid || messages.length}`,
          role: 'system',
          timestamp: obj.timestamp ? Date.parse(obj.timestamp) : Date.now(),
          blocks: [
            {
              type: 'text',
              text: manual
                ? '之前的对话已压缩成摘要（/compact）'
                : '对话太长，之前的内容已自动压缩成摘要'
            }
          ]
        }
        messages.push(marker)
        this.addSource(marker, obj.uuid)
      } else {
        this.addSource(prev, obj.uuid)
      }
      return
    }

    if (obj.isMeta) return

    const timestamp = obj.timestamp ? Date.parse(obj.timestamp) : Date.now()
    const uuid = String(obj.uuid || `msg_${messages.length}`)

    // A message the user sent while Claude was working: Claude Code handed it over with the
    // next tool result and recorded it as an attachment. It has no prompt row of its own, so
    // edit, rewind and fork (which go back to a prompt row) are not offered on it: no `uuid`.
    if (obj.type === 'attachment' && obj.attachment?.type === 'queued_command') {
      const mode = obj.attachment.commandMode
      if (mode && mode !== 'prompt') return
      const sent = queuedPromptMessage(obj.attachment.prompt, uuid, timestamp)
      if (sent) {
        messages.push(sent)
        this.addSource(sent, obj.uuid)
      }
      return
    }

    if (obj.type === 'user' && obj.message) {
      const rawContent = obj.message.content
      const blocks: ChatContentBlock[] = []
      let parsedQuotes: QuoteItem[] = []
      // Files attached by path: the `@"…"` mentions in front of the prompt (AgentHub and Claude.app)
      const files: FileAttachment[] = []
      const peelFiles = (raw: string): string => {
        const mentioned = splitFileMentions(raw)
        files.push(...mentioned.files)
        return mentioned.text
      }

      if (typeof rawContent === 'string') {
        if (rawContent.startsWith('<local-command-')) return
        // Prompts AgentHub sent for the user (e.g. "continue after switching account") show as notes
        if (isAgentHubNote(rawContent)) {
          const note: ChatTurnMessage = {
            id: uuid,
            uuid,
            role: 'system',
            timestamp,
            blocks: [{ type: 'text', text: agentHubNoteLabel(rawContent) }]
          }
          messages.push(note)
          this.addSource(note, obj.uuid)
          return
        }
        const { cleanText, quotes } = parseQuotedContextFromUserText(peelFiles(rawContent))
        parsedQuotes = quotes
        if (cleanText) blocks.push({ type: 'text', text: cleanText })
      } else if (Array.isArray(rawContent)) {
        let onlyToolResults = true
        for (const part of rawContent) {
          if (part?.type === 'tool_result' && part.tool_use_id) {
            const targetTool = this.toolUseLookup.get(part.tool_use_id)
            if (targetTool) {
              targetTool.resultText = toolResultText(part.content).slice(0, 16000)
              targetTool.isError = Boolean(part.is_error)
              targetTool.status = part.is_error ? 'error' : 'done'
            }
          } else if (part?.type === 'text' && typeof part.text === 'string') {
            if (
              part.text.startsWith('<command-message>') ||
              part.text.startsWith('<system-reminder>')
            ) {
              continue
            }
            onlyToolResults = false
            const { cleanText, quotes } = parseQuotedContextFromUserText(peelFiles(part.text))
            if (quotes.length > 0) parsedQuotes.push(...quotes)
            if (cleanText) blocks.push({ type: 'text', text: cleanText })
          } else if (
            part?.type === 'image' &&
            part.source?.type === 'base64' &&
            part.source?.data
          ) {
            onlyToolResults = false
            blocks.push({
              type: 'image',
              mediaType: part.source.media_type || 'image/png',
              data: part.source.data
            })
          }
        }
        if (onlyToolResults && blocks.length === 0 && parsedQuotes.length === 0 && files.length === 0) {
          return
        }
      }

      if (blocks.length > 0 || parsedQuotes.length > 0 || files.length > 0) {
        const userMsg: ChatTurnMessage = {
          id: uuid,
          uuid,
          role: 'user',
          timestamp,
          blocks,
          quotes: parsedQuotes.length > 0 ? parsedQuotes : undefined,
          files: files.length > 0 ? files.map((f, i) => ({ ...f, id: `restored_file_${i}` })) : undefined
        }
        messages.push(userMsg)
        this.addSource(userMsg, obj.uuid)
      }
      return
    }

    if (obj.type === 'assistant' && obj.message) {
      const rawContent = obj.message.content
      if (!Array.isArray(rawContent)) return

      const blocks: ChatContentBlock[] = []
      for (const part of rawContent) {
        if (part?.type === 'thinking' && typeof part.thinking === 'string') {
          if (part.thinking.trim()) blocks.push({ type: 'thinking', thinking: part.thinking })
        } else if (part?.type === 'text' && typeof part.text === 'string') {
          if (part.text.trim()) blocks.push({ type: 'text', text: part.text })
        } else if (part?.type === 'tool_use' && part.id && part.name) {
          const toolBlock: ToolUseBlock = {
            type: 'tool_use',
            id: String(part.id),
            name: String(part.name),
            input: part.input && typeof part.input === 'object' ? part.input : {},
            status: 'done',
            parentToolUseId: obj.parent_tool_use_id || null
          }
          this.toolUseLookup.set(toolBlock.id, toolBlock)
          blocks.push(toolBlock)
        }
      }
      if (blocks.length === 0) return

      // Merge consecutive assistant chunks belonging to the same message.id if split across rows
      const apiMessageId = obj.message.id
      const prevMsg = messages[messages.length - 1]
      if (apiMessageId && prevMsg && prevMsg.role === 'assistant' && prevMsg.id === apiMessageId) {
        prevMsg.blocks.push(...blocks)
        prevMsg.timestamp = timestamp
        prevMsg.lastUuid = uuid
        this.addSource(prevMsg, obj.uuid)
      } else {
        const assistantMsg: ChatTurnMessage = {
          id: apiMessageId || uuid,
          uuid,
          lastUuid: uuid,
          role: 'assistant',
          timestamp,
          model: obj.message.model !== '<synthetic>' ? obj.message.model : undefined,
          blocks,
          // Claude Code records API/auth failures as synthetic assistant messages
          isError: obj.isApiErrorMessage === true || undefined
        }
        messages.push(assistantMsg)
        this.addSource(assistantMsg, obj.uuid)
      }
    }
  }

  /**
   * Current messages with snapshot points attached: first to the turn that created them,
   * then any leftover to the nearest message in time, so no snapshot is hidden.
   */
  result(): { messages: ChatTurnMessage[]; snapshots: FileSnapshotPoint[] } {
    for (const m of this.messages) {
      if (m.snapshot) delete m.snapshot
    }
    // Only the branch the session continues on (see branches)
    const { dead, forks } = this.branches()
    const shown =
      dead.size === 0
        ? this.messages
        : this.messages.filter((m) => {
            const rows = this.sourceRows.get(m)
            return !rows || rows.some((u) => !dead.has(u))
          })
    const messages = forks.length > 0 ? this.withForkNotes(shown, forks) : shown
    const snapshots =
      dead.size === 0
        ? this.snapshots
        : this.snapshots.filter((s) => !dead.has(s.messageId))
    if (snapshots.length > 0 && messages.length > 0) {
      const attached = new Set<string>()
      for (const msg of messages) {
        if (attached.size >= snapshots.length) break
        const direct = msg.uuid ? this.snapshotsByMessageId.get(msg.uuid) : undefined
        if (direct) {
          msg.snapshot = direct
          attached.add(direct.messageId)
        }
      }
      // Notes without their own snapshot cannot show a rollback button, so skip them here
      const candidates = messages.filter((m) => m.role !== 'system')
      for (const snap of snapshots) {
        if (attached.has(snap.messageId) || candidates.length === 0) continue
        let bestMsg = candidates[candidates.length - 1]
        let bestDiff = Infinity
        for (const m of candidates) {
          const d = Math.abs(m.timestamp - snap.timestamp)
          if (d < bestDiff) {
            bestDiff = d
            bestMsg = m
          }
        }
        if (!bestMsg.snapshot) {
          bestMsg.snapshot = snap
          attached.add(snap.messageId)
        }
      }
    }
    return { messages, snapshots }
  }
}

/** What the sidebar needs from a transcript, read from its first and last few rows. */
export interface TranscriptSample {
  cwd: string
  isWorktree: boolean
  gitBranch: string
  model: string
  customTitle: string
  firstUserPrompt: string
}

export function sampleTranscriptLines(lines: string[]): TranscriptSample {
  const sample: TranscriptSample = {
    cwd: '',
    isWorktree: false,
    gitBranch: '',
    model: '',
    customTitle: '',
    firstUserPrompt: ''
  }
  for (const line of lines) {
    let obj: any
    try {
      obj = JSON.parse(line)
    } catch {
      continue // Skip partial/truncated lines
    }
    if (
      !sample.cwd &&
      obj.attachment?.type === 'environment' &&
      typeof obj.attachment?.snapshot?.workingDirectory === 'string'
    ) {
      sample.cwd = obj.attachment.snapshot.workingDirectory
      if (obj.attachment.snapshot.isWorktree) sample.isWorktree = true
    }
    if (!sample.cwd && typeof obj.cwd === 'string') sample.cwd = obj.cwd
    if (!sample.gitBranch && typeof obj.gitBranch === 'string') sample.gitBranch = obj.gitBranch
    if (obj.attachment?.type === 'model' && obj.attachment?.identity?.modelId) {
      sample.model = obj.attachment.identity.modelId
    }
    if (
      obj.type === 'assistant' &&
      typeof obj.message?.model === 'string' &&
      obj.message.model !== '<synthetic>'
    ) {
      sample.model = obj.message.model
    }
    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      sample.customTitle = obj.customTitle
    }
    if (!sample.firstUserPrompt) {
      // Skips compaction summaries, slash commands, reminders and sub-agent prompts
      const prompt = extractUserPrompt(obj)
      if (prompt) {
        sample.firstUserPrompt =
          prompt.text ||
          (prompt.imageCount > 0 ? '[图片会话]' : prompt.fileCount > 0 ? '[附件会话]' : '')
      }
    }
  }
  return sample
}
