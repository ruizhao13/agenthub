import type { RetryReason } from './types'

/**
 * Marks prompts AgentHub sends on the user's behalf (e.g. "continue after switching account"),
 * so history can show them as small notes instead of user messages. Other Claude clients
 * simply show the text, which still reads naturally.
 */
export const AGENTHUB_NOTE_PREFIX = '[AgentHub] '

export function continuationPrompt(reason: RetryReason): string {
  const why =
    reason === 'rate_limit'
      ? '上一轮因为账号额度用完中断了，现在换了一个账号。'
      : '上一轮因为出错中断了。'
  return `${AGENTHUB_NOTE_PREFIX}${why}请从中断的地方继续完成刚才的任务，已经做完的部分不用重做。`
}

export function isAgentHubNote(text: string): boolean {
  return text.startsWith(AGENTHUB_NOTE_PREFIX)
}

export function stripAgentHubNote(text: string): string {
  return isAgentHubNote(text) ? text.slice(AGENTHUB_NOTE_PREFIX.length) : text
}

/** Short label for history: the full note is written for Claude, not for the reader. */
export function agentHubNoteLabel(text: string): string {
  const body = stripAgentHubNote(text).trim()
  if (body.includes('请从中断的地方继续')) {
    return body.includes('额度')
      ? '额度用完，已让 Claude 从中断的地方继续'
      : '出错后重试，已让 Claude 从中断的地方继续'
  }
  return body
}

/** Whitespace-insensitive form used to tell whether a prompt was already recorded. */
export function normalizePromptText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
