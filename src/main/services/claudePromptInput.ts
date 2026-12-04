import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

// Recent Claude Code versions add lifecycle events and input acknowledgements to the SDK stream.
// The bundled SDK forwards these fields even when its type declarations predate them.
interface ClaudeLifecycleMessage {
  type: string
  subtype?: string
  state?: string
  tasks?: Array<{ ambient?: boolean; off_host?: boolean }>
  queued_turn_count?: number
  user_message_uuid?: string
  user_message_uuids?: string[]
  origin?: { kind?: string }
  num_turns?: number
}

/**
 * A turn's input to Claude Code: its first message, then any the user sends while it runs. While
 * it is open, Claude Code gives a new message to Claude with the next tool result, or runs it as
 * the next turn right after this one. Closing it lets Claude Code finish what it already has and
 * exit; messages pushed before the close are still delivered.
 */
export class PromptInput {
  private queue: SDKUserMessage[] = []
  private wake: (() => void) | null = null
  private closed = false
  private hasStateEvents = false
  private hasBackgroundTasks = false
  private hasResult = false
  private reportsInputIds = false
  private waitingForResult = false
  private latestInputId?: string

  constructor(first: SDKUserMessage) {
    this.push(first)
  }

  get isOpen(): boolean {
    return !this.closed
  }

  push(msg: SDKUserMessage): boolean {
    if (this.closed) return false
    const uuid = msg.uuid ?? randomUUID()
    this.queue.push({ ...msg, uuid })
    this.latestInputId = uuid
    if (this.reportsInputIds) this.hasResult = false
    this.wake?.()
    return true
  }

  observe(msg: ClaudeLifecycleMessage): void {
    if (msg.user_message_uuid || msg.user_message_uuids?.length) {
      if (!this.reportsInputIds) this.wake?.()
      this.reportsInputIds = true
      if (
        this.latestInputId &&
        (msg.user_message_uuid === this.latestInputId || msg.user_message_uuids?.includes(this.latestInputId))
      ) {
        this.latestInputId = undefined
      }
    }

    if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
      // Watchers and off-host jobs do not need this CLI to stay alive.
      if (Array.isArray(msg.tasks)) {
        this.hasBackgroundTasks = msg.tasks.some((task) => !task.ambient && !task.off_host)
      }
      // The last task can disappear just before its notification starts a new model turn.
      return
    }

    if (msg.type === 'result') {
      const notificationOnly = msg.origin?.kind === 'task-notification' && msg.num_turns === 0
      if (!this.reportsInputIds && !notificationOnly && this.waitingForResult && !this.queue.length) {
        this.latestInputId = undefined
      }
      this.hasResult = (msg.queued_turn_count ?? 0) === 0 && !(notificationOnly && this.latestInputId)
      // Once the CLI advertises session state, even a result with a model error can precede
      // more work. CLIs without state events finish on the result itself.
      if (this.hasStateEvents) return
    } else if (msg.type === 'system' && msg.subtype === 'session_state_changed') {
      this.hasStateEvents = true
      if (msg.state !== 'idle') {
        this.hasResult = false
        return
      }
    } else {
      return
    }

    if (!this.hasResult || this.hasBackgroundTasks) return
    if (this.reportsInputIds && this.latestInputId !== undefined) return

    // Without input IDs, a result is only attributable if we send one prompt at a time.
    // Release the next waiting prompt on the same channel, keeping its tool hooks usable.
    if (!this.reportsInputIds && this.queue.length > 0) {
      this.waitingForResult = false
      this.hasResult = false
      this.wake?.()
      return
    }
    this.close()
  }

  close(): void {
    this.closed = true
    this.wake?.()
  }

  async *stream(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length > 0 && (this.closed || this.reportsInputIds || !this.waitingForResult)) {
        this.waitingForResult = true
        yield this.queue.shift() as SDKUserMessage
      }
      if (this.closed) return
      await new Promise<void>((resolve) => (this.wake = resolve))
      this.wake = null
    }
  }
}
