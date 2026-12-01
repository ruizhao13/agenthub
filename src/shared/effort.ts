import type { EffortLevel } from './types'

/** Every level the Claude Code CLI accepts for `--effort`, lowest first. */
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * What every new tab starts with. Claude Code's own default is medium; AgentHub starts at max.
 * Changing a tab's effort affects only that tab.
 */
export const DEFAULT_EFFORT: EffortLevel = 'max'

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)
}
