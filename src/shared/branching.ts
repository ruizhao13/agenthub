import type { SendPromptPayload } from './types'

/**
 * Continue a Claude Code session from just before one of its user messages instead of from
 * its end: editing a message, rewinding the conversation to it, or forking it there.
 */
export interface BranchPoint {
  /** Transcript uuid of the user message to go back to; it and everything after it are left out. */
  beforeUserUuid: string
  /** The session that message belongs to. */
  fromSessionId: string
  /** Copy the conversation into a new session and leave the original untouched. */
  fork?: boolean
  /**
   * Instead of going back before `beforeUserUuid` (then unused): continue right after this
   * message, e.g. the end of a branch the chat left (after a fork between two apps), or, with
   * `fork`, a reply the user forked from.
   */
  resumeAtUuid?: string
}

/** A send request that may carry a branch point (the runner reads it from the same payload). */
export type BranchingPromptPayload = SendPromptPayload & { branchFrom?: BranchPoint }
