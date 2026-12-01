import type { AccountQuota, QuotaWindow } from '@shared/types'

/** The windows Claude Code reports, by the name it gives them. */
const WINDOW_MINUTES: Record<string, number> = { five_hour: 300, seven_day: 10080 }

const clampPercent = (n: number): number => Math.max(0, Math.min(100, n))

/**
 * An account's quota from Claude Code's `rate_limit_event` (stream-json; newer than the SDK's
 * types), which it sends during a turn whenever what it heard from the API changes. Its
 * `rate_limit_info.unifiedWindows` holds every window (`five_hour`, `seven_day`) with
 * `utilization` as a share (0-1) and `resetsAt` in seconds. A CLI that sends only the window
 * that binds (`rateLimitType`, `utilization`, `resetsAt`) updates just that window. Returns
 * null when the event says nothing about any window.
 */
export function claudeQuotaFrom(
  info: unknown,
  prev: AccountQuota | null | undefined,
  now = Date.now()
): AccountQuota | null {
  if (!info || typeof info !== 'object') return null
  const i = info as Record<string, unknown>
  const byLength = new Map<number, QuotaWindow>()
  for (const w of prev?.windows || []) if (w.windowMinutes) byLength.set(w.windowMinutes, w)

  let heard = false
  const put = (name: string, utilization: unknown, resetsAt: unknown): void => {
    const minutes = WINDOW_MINUTES[name]
    if (!minutes || typeof utilization !== 'number' || !Number.isFinite(utilization)) return
    // A share of 1; a number above that would already be a percent
    const percent = utilization <= 1.5 ? utilization * 100 : utilization
    byLength.set(minutes, {
      usedPercent: clampPercent(percent),
      windowMinutes: minutes,
      resetsAt: typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? resetsAt * 1000 : null
    })
    heard = true
  }

  const windows = i.unifiedWindows
  if (windows && typeof windows === 'object') {
    for (const [name, w] of Object.entries(windows as Record<string, any>)) {
      put(name, w?.utilization, w?.resetsAt)
    }
  } else if (typeof i.rateLimitType === 'string') {
    put(i.rateLimitType, i.utilization, i.resetsAt)
  }
  if (!heard) return null

  return {
    checkedAt: now,
    windows: [...byLength.values()].sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0)),
    limitReached: i.status === 'rejected',
    error: null
  }
}
