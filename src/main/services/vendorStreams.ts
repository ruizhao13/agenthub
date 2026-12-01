import type { ChatContentBlock } from '@shared/types'
import { isRateLimitText, parseResetTime } from './rateLimit'

/**
 * Turns the JSON lines printed by `agy --output-format stream-json` (Gemini) and
 * `codex exec --json` (Codex) into the chat blocks AgentHub already draws for Claude.
 * No Electron here, so recorded output can be replayed in tests.
 */

type ToolBlock = Extract<ChatContentBlock, { type: 'tool_use' }>
type TextBlock = Extract<ChatContentBlock, { type: 'text' }>
type ThinkingBlock = Extract<ChatContentBlock, { type: 'thinking' }>

/** Tool output kept per call, the same cap the Claude runner uses. */
const MAX_RESULT_CHARS = 16000

export interface VendorUsage {
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  thinkingTokens?: number
}

export interface StreamParser {
  /** The agy conversation or Codex thread this turn ran in, once known. */
  nativeId: string | null
  model: string | null
  blocks: ChatContentBlock[]
  /** Set when the CLI reported a failure for the whole turn. */
  error: string | null
  usage: VendorUsage | null
  /** Feeds one line; true when the blocks changed and should be redrawn. */
  feed(line: string): boolean
}

function parseLine(line: string): Record<string, any> | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const value = JSON.parse(trimmed)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function asText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const clip = (text: string): string =>
  text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…` : text

// ---------------------------------------------------------------- Gemini (agy)

/** agy tool names shown with the names Claude's cards already know (icons, summaries). */
const AGY_TOOL_NAMES: Record<string, string> = {
  run_command: 'Bash',
  view_file: 'Read',
  view_file_outline: 'Read',
  write_to_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  list_dir: 'LS',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch'
}

/** agy's parameters are PascalCase (`CommandLine`, `TargetFile`); add the names the cards read. */
function normalizeAgyParams(params: unknown): Record<string, unknown> {
  const input: Record<string, unknown> =
    params && typeof params === 'object' && !Array.isArray(params)
      ? { ...(params as Record<string, unknown>) }
      : params == null
        ? {}
        : { value: params }
  const pick = (...keys: string[]): unknown => {
    for (const k of keys) if (typeof input[k] === 'string' && input[k]) return input[k]
    return undefined
  }
  const command = pick('CommandLine', 'Command', 'command')
  const filePath = pick('TargetFile', 'AbsolutePath', 'FilePath', 'File', 'file_path')
  const path = pick('DirectoryPath', 'SearchPath', 'SearchDirectory', 'Path', 'path')
  const query = pick('Query', 'SearchQuery', 'query')
  const pattern = pick('Pattern', 'pattern')
  const url = pick('Url', 'URL', 'url')
  if (command) input.command = command
  if (filePath) input.file_path = filePath
  if (path && !filePath) input.path = path
  if (query) input.query = query
  if (pattern) input.pattern = pattern
  if (url) input.url = url
  return input
}

export class GeminiStreamParser implements StreamParser {
  nativeId: string | null = null
  model: string | null = null
  blocks: ChatContentBlock[] = []
  error: string | null = null
  usage: VendorUsage | null = null
  /** The final answer agy reported, used when no text arrived as deltas. */
  finalResponse: string | null = null
  private textByStep = new Map<number, TextBlock>()
  private thinkingByStep = new Map<number, ThinkingBlock>()
  private thinkingStartedAt = new Map<number, number>()
  private toolByStep = new Map<number, ToolBlock>()

  constructor(private readonly toolIdPrefix: string) {}

  feed(line: string): boolean {
    const evt = parseLine(line)
    if (!evt) return false

    if (evt.event === 'init') {
      if (typeof evt.conversation_id === 'string') this.nativeId = evt.conversation_id
      if (typeof evt.init?.model === 'string') this.model = evt.init.model
      return false
    }

    if (evt.event === 'result') {
      const r = evt.result || {}
      if (typeof r.conversation_id === 'string') this.nativeId = r.conversation_id
      if (r.usage) {
        this.usage = {
          inputTokens: r.usage.input_tokens,
          outputTokens: r.usage.output_tokens,
          cachedTokens: r.usage.cache_read_tokens,
          thinkingTokens: r.usage.thinking_tokens
        }
      }
      if (typeof r.response === 'string' && r.response.trim()) this.finalResponse = r.response
      if (r.status && r.status !== 'SUCCESS') {
        this.error = (typeof r.error === 'string' && r.error) || `Gemini 返回 ${r.status}`
      }
      // No streamed text (older agy, or a reply sent in one piece): show the final answer
      if (!this.error && this.finalResponse && this.textByStep.size === 0) {
        const block: TextBlock = { type: 'text', text: this.finalResponse.trimEnd() }
        this.blocks.push(block)
        this.textByStep.set(-1, block)
        return true
      }
      return false
    }

    const step = evt.step_update
    if (!step || typeof step !== 'object') return false
    const index = typeof step.step_index === 'number' ? step.step_index : -2
    const kind = String(step.step_type || '')
    const done = step.state === 'DONE'

    if (kind === 'user_input') return false

    const toolName: string | undefined =
      step.tool_name || step.tool_info?.name || (kind === 'tool' || kind === 'tool_call' ? kind : undefined)
    if (toolName) {
      const info = step.tool_info || {}
      let block = this.toolByStep.get(index)
      if (!block) {
        block = {
          type: 'tool_use',
          id: `${this.toolIdPrefix}_${index}`,
          name: AGY_TOOL_NAMES[toolName] || toolName,
          input: normalizeAgyParams(info.parameters ?? step.args),
          status: 'running'
        }
        this.toolByStep.set(index, block)
        this.blocks.push(block)
      } else if (info.parameters ?? step.args) {
        block.input = normalizeAgyParams(info.parameters ?? step.args)
      }
      const output = info.output ?? step.output
      const error = info.error ?? step.error
      if (error) {
        block.resultText = clip(asText(error))
        block.isError = true
        block.status = 'error'
      } else if (output != null) {
        block.resultText = clip(asText(output))
      }
      if (done && block.status === 'running') block.status = 'done'
      return true
    }

    if (kind === 'error_message') {
      const text = asText(step.text ?? step.error ?? '')
      if (text) this.error = text
      return false
    }

    let changed = false
    if (typeof step.thinking_delta === 'string' && step.thinking_delta) {
      let thinking = this.thinkingByStep.get(index)
      if (!thinking) {
        thinking = { type: 'thinking', thinking: '' }
        this.thinkingByStep.set(index, thinking)
        this.thinkingStartedAt.set(index, Date.now())
        // Thinking goes before this step's text if the text already started
        const text = this.textByStep.get(index)
        const at = text ? this.blocks.indexOf(text) : -1
        if (at >= 0) this.blocks.splice(at, 0, thinking)
        else this.blocks.push(thinking)
      }
      thinking.thinking += step.thinking_delta
      const started = this.thinkingStartedAt.get(index)
      if (started) thinking.durationMs = Date.now() - started
      changed = true
    }
    if (typeof step.text_delta === 'string' && step.text_delta) {
      let text = this.textByStep.get(index)
      if (!text) {
        text = { type: 'text', text: '' }
        this.textByStep.set(index, text)
        this.blocks.push(text)
      }
      text.text += step.text_delta
      changed = true
    }
    if (done) {
      const text = this.textByStep.get(index)
      if (text && text.text !== text.text.trimEnd()) {
        text.text = text.text.trimEnd()
        changed = true
      }
    }
    return changed
  }
}

// ---------------------------------------------------------------- Codex

export class CodexStreamParser implements StreamParser {
  nativeId: string | null = null
  model: string | null = null
  blocks: ChatContentBlock[] = []
  error: string | null = null
  usage: VendorUsage | null = null
  private byItem = new Map<string, ChatContentBlock>()

  feed(line: string): boolean {
    const evt = parseLine(line)
    if (!evt) return false
    switch (evt.type) {
      case 'thread.started':
        if (typeof evt.thread_id === 'string') this.nativeId = evt.thread_id
        return false
      case 'turn.completed':
        if (evt.usage) {
          this.usage = {
            inputTokens: evt.usage.input_tokens,
            outputTokens: evt.usage.output_tokens,
            cachedTokens: evt.usage.cached_input_tokens,
            thinkingTokens: evt.usage.reasoning_output_tokens
          }
        }
        return false
      case 'turn.failed':
        this.error = asText(evt.error?.message ?? evt.error) || 'Codex 这一轮失败了'
        return false
      case 'error':
        this.error = asText(evt.message ?? evt.error) || 'Codex 报错'
        return false
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        return this.applyItem(evt.item, evt.type === 'item.completed')
      default:
        return false
    }
  }

  private applyItem(item: any, completed: boolean): boolean {
    if (!item || typeof item !== 'object') return false
    const id = String(item.id ?? `item_${this.byItem.size}`)
    const existing = this.byItem.get(id)
    const remember = (block: ChatContentBlock): void => {
      this.byItem.set(id, block)
      this.blocks.push(block)
    }

    switch (item.type) {
      case 'agent_message': {
        const text = asText(item.text)
        if (existing?.type === 'text') existing.text = text
        else remember({ type: 'text', text })
        return true
      }
      case 'reasoning': {
        const text = asText(item.text)
        if (!text.trim()) return false
        if (existing?.type === 'thinking') existing.thinking = text
        else remember({ type: 'thinking', thinking: text })
        return true
      }
      case 'error': {
        // A non-fatal problem inside the turn: show it where it happened
        const text = asText(item.message ?? item.text)
        if (!text) return false
        if (existing?.type === 'text') existing.text = `⚠️ ${text}`
        else remember({ type: 'text', text: `⚠️ ${text}` })
        return true
      }
      default:
        return this.applyToolItem(id, item, existing, completed)
    }
  }

  private applyToolItem(
    id: string,
    item: any,
    existing: ChatContentBlock | undefined,
    completed: boolean
  ): boolean {
    let name: string
    let input: Record<string, unknown>
    let result = ''
    let failed = false

    switch (item.type) {
      case 'command_execution':
        name = 'Bash'
        input = { command: asText(item.command) }
        result = asText(item.aggregated_output)
        failed =
          item.status === 'failed' ||
          item.status === 'declined' ||
          (typeof item.exit_code === 'number' && item.exit_code !== 0)
        if (item.status === 'declined') result = result || '这条命令被拒绝执行'
        break
      case 'file_change': {
        const changes: any[] = Array.isArray(item.changes) ? item.changes : []
        name = 'Edit'
        input = {
          ...(changes[0]?.path ? { file_path: String(changes[0].path) } : {}),
          changes
        }
        result = changes.map((c) => `${c?.kind || 'update'} ${c?.path || ''}`.trim()).join('\n')
        failed = item.status === 'failed'
        break
      }
      case 'mcp_tool_call':
        name = [item.server, item.tool].filter(Boolean).join('.') || 'MCP'
        input =
          item.arguments && typeof item.arguments === 'object'
            ? { ...item.arguments }
            : { arguments: item.arguments }
        if (item.error) {
          result = asText(item.error?.message ?? item.error)
          failed = true
        } else if (item.result != null) {
          const content = item.result?.content
          result = Array.isArray(content)
            ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : asText(c))).join('\n')
            : asText(item.result)
        }
        failed = failed || item.status === 'failed'
        break
      case 'web_search':
        name = 'WebSearch'
        input = { query: asText(item.query) }
        break
      case 'todo_list': {
        const items: any[] = Array.isArray(item.items) ? item.items : []
        name = 'TodoWrite'
        input = { todos: items }
        result = items.map((t) => `${t?.completed ? '☑' : '☐'} ${t?.text ?? ''}`).join('\n')
        break
      }
      default: {
        // A kind this version does not know yet: still show that something happened
        const { id: _id, type, status: _status, ...rest } = item
        name = String(type || 'tool')
        input = rest
        break
      }
    }

    const status: ToolBlock['status'] = failed
      ? 'error'
      : completed || item.status === 'completed'
        ? 'done'
        : 'running'
    if (existing?.type === 'tool_use') {
      existing.input = input
      if (result) existing.resultText = clip(result)
      existing.status = status
      existing.isError = failed || undefined
    } else {
      const block: ToolBlock = {
        type: 'tool_use',
        id: `codex_${id}`,
        name,
        input,
        status,
        ...(result ? { resultText: clip(result) } : {}),
        ...(failed ? { isError: true } : {})
      }
      this.byItem.set(id, block)
      this.blocks.push(block)
    }
    return true
  }
}

// ---------------------------------------------------------------- quota

export interface QuotaInfo {
  isLimit: boolean
  resetAt: number | null
}

/** "Resets in 76h14m44s" -> milliseconds; null when there is no such duration. */
function parseCompactDuration(text: string): number | null {
  const m = text.match(/resets?\s+in\s+((?:\d+\s*d)?\s*(?:\d+\s*h)?\s*(?:\d+\s*m(?!s))?\s*(?:\d+\s*s)?)/i)
  if (!m || !m[1].trim()) return null
  let ms = 0
  for (const [, n, unit] of m[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    const k = unit.toLowerCase()
    ms += Number(n) * (k === 'd' ? 86400000 : k === 'h' ? 3600000 : k === 'm' ? 60000 : 1000)
  }
  return ms > 0 ? ms : null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** "try again at Dec 3rd, 2026 11:22 AM" (local time) -> epoch ms. */
function parseTryAgainAt(text: string, now: number): number | null {
  const m = text.match(
    /try again (?:at|after|on)\s+([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?,?\s*(?:at\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?/i
  )
  if (!m) return null
  const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase())
  if (month < 0) return null
  let hour = Number(m[4])
  const ampm = m[6]?.toLowerCase()
  if (ampm === 'pm' && hour < 12) hour += 12
  if (ampm === 'am' && hour === 12) hour = 0
  const year = m[3] ? Number(m[3]) : new Date(now).getFullYear()
  const at = new Date(year, month, Number(m[2]), hour, Number(m[5])).getTime()
  return Number.isFinite(at) ? at : null
}

/** Whether a failed Gemini turn ran out of quota, and when it comes back. */
export function geminiQuotaInfo(text: string, now = Date.now()): QuotaInfo {
  const isLimit =
    /RESOURCE_EXHAUSTED|quota (?:reached|exceeded|exhausted)|\b429\b/i.test(text) ||
    isRateLimitText(text)
  if (!isLimit) return { isLimit: false, resetAt: null }
  const duration = parseCompactDuration(text)
  return { isLimit: true, resetAt: duration ? now + duration : parseResetTime(text, now) }
}

/** Whether a failed Codex turn hit its usage limit, and when it comes back. */
export function codexQuotaInfo(text: string, now = Date.now()): QuotaInfo {
  const isLimit = /usage limit|\b429\b/i.test(text) || isRateLimitText(text)
  if (!isLimit) return { isLimit: false, resetAt: null }
  return {
    isLimit: true,
    resetAt: parseTryAgainAt(text, now) ?? parseCompactDuration(text) ?? parseResetTime(text, now)
  }
}

/** The useful part of agy's stderr: its `AGY_ERROR: {...}` line, if any. */
export function agyErrorFromStderr(stderr: string): string | null {
  const m = stderr.match(/AGY_ERROR:\s*(\{.*\})/)
  if (!m) return null
  try {
    const parsed = JSON.parse(m[1])
    return typeof parsed.short_error === 'string' ? parsed.short_error : m[1]
  } catch {
    return m[1]
  }
}
