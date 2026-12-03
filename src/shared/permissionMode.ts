import type { UiPermissionMode } from './types'

export const PERMISSION_MODES: readonly UiPermissionMode[] = ['plan', 'ask', 'auto', 'bypass']

/** Short names, the same ones Claude.app uses. */
export const PERMISSION_MODE_LABELS: Record<UiPermissionMode, string> = {
  plan: 'Plan',
  ask: 'Ask',
  auto: 'Auto',
  bypass: 'Bypass'
}

/**
 * What a session starts with before the user has chosen anything. After that, new sessions
 * use the last mode the user picked, and every session keeps its own.
 */
export const FALLBACK_PERMISSION_MODE: UiPermissionMode = 'ask'

export function isUiPermissionMode(value: unknown): value is UiPermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}

/**
 * A mode under AgentHub's names or the ones Claude Code and Claude.app use (`default`,
 * `acceptEdits`, `bypassPermissions`…); null when it is none of them.
 */
export function toUiPermissionMode(value: unknown): UiPermissionMode | null {
  switch (typeof value === 'string' ? value.trim() : '') {
    case 'ask':
    case 'default':
    case 'acceptEdits':
      return 'ask'
    case 'auto':
      return 'auto'
    case 'plan':
      return 'plan'
    case 'bypass':
    case 'bypassPermissions':
      return 'bypass'
    default:
      return null
  }
}

/**
 * Plan is chosen for one task at a time, so it never becomes the mode new sessions start in.
 */
export function canBeDefaultMode(mode: UiPermissionMode): boolean {
  return mode !== 'plan'
}

/** `Bash(npm test *)` → `npm test *`; a rule without a pattern is the tool name itself. */
export function describeAllowRule(rule: string): string {
  const m = rule.match(/^[^(]+\((.*)\)$/s)
  return m ? m[1] : rule
}
