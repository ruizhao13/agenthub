/**
 * Recognizes "out of quota" failures in error text and works out when the limit resets.
 * Only error text is passed in (failed results, flagged assistant messages, CLI stderr),
 * but the patterns stay specific so an unrelated error is never taken for a rate limit.
 */

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate[ _-]?limit/i, // "rate limit", "rate_limit_error"
  /usage limit/i,
  /hit your (?:\w+ )?limit/i, // "You've hit your limit", "hit your usage limit"
  /limit (?:has been )?reached/i, // "5-hour limit reached", "weekly limit reached"
  /quota (?:exceeded|exhausted)/i,
  /exceeded your (?:current )?(?:quota|usage|rate)/i,
  /too many requests/i,
  /(?:额度|用量|配额).{0,8}(?:用完|用尽|耗尽|上限|不足)/,
  /限流/
]

export function isRateLimitText(text: string): boolean {
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text))
}

export function detectRateLimitText(
  text: string,
  now = Date.now()
): { isRateLimit: boolean; resetAt: number | null } {
  if (!isRateLimitText(text)) return { isRateLimit: false, resetAt: null }
  return { isRateLimit: true, resetAt: parseResetTime(text, now) }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

interface WallClock {
  year: number
  month: number // 1-12
  day: number
  hour: number
  minute: number
  weekday: number // 0 = Sunday
}

/** Wall-clock time at `epoch` in `timeZone` (or the computer's own zone). */
function wallClockAt(epoch: number, timeZone?: string): WallClock {
  if (!timeZone) {
    const d = new Date(epoch)
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      weekday: d.getDay()
    }
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short'
  }).formatToParts(new Date(epoch))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value || '0'
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    weekday: WEEKDAYS.indexOf(get('weekday').slice(0, 3).toLowerCase())
  }
}

/** Epoch for a wall-clock time in `timeZone` (or the computer's own zone). */
function epochFromWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone?: string
): number {
  if (!timeZone) return new Date(year, month - 1, day, hour, minute).getTime()
  // Start from the same digits read as UTC, then correct by the zone's offset (twice, for DST edges)
  const asUtc = Date.UTC(year, month - 1, day, hour, minute)
  let guess = asUtc
  for (let i = 0; i < 2; i++) {
    const w = wallClockAt(guess, timeZone)
    const shownAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute)
    guess += asUtc - shownAsUtc
  }
  return guess
}

function validTimeZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return undefined
  }
}

function to24h(hourText: string, minuteText: string | undefined, ampm: string | undefined): {
  hour: number
  minute: number
} | null {
  let hour = Number(hourText)
  const minute = minuteText ? Number(minuteText) : 0
  if (!Number.isFinite(hour) || hour > 23 || minute > 59) return null
  const mer = ampm?.toLowerCase()
  if (mer === 'pm' && hour < 12) hour += 12
  if (mer === 'am' && hour === 12) hour = 0
  return { hour, minute }
}

/**
 * When the limit resets, if the text says. Understands Claude Code's formats such as
 * "resets 3pm", "resets 3:30pm (America/New_York)", "resets Mon 9am", "resets Oct 12, 10am",
 * "|1736006400" (epoch seconds), and relative forms like "in 45 minutes" / "2 小时后".
 */
export function parseResetTime(text: string, now = Date.now()): number | null {
  // Older Claude Code: "Claude AI usage limit reached|1736006400"
  const epoch = text.match(/\|(\d{10})\b/)
  if (epoch) return Number(epoch[1]) * 1000

  const relative =
    text.match(/\bin\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i) ||
    text.match(/(\d+)\s*(秒|分钟|小时|天)后/)
  if (relative) {
    const n = Number(relative[1])
    const unit = relative[2].toLowerCase()
    const ms =
      /^(秒|s)/.test(unit)
        ? 1000
        : /^(分钟|m)/.test(unit)
          ? 60 * 1000
          : /^(小时|h)/.test(unit)
            ? 3600 * 1000
            : 86400 * 1000
    return now + n * ms
  }

  // "resets [at|on] [Mon|Oct 12,] 3[:30]pm [(Area/City)]"
  const resets = text.match(
    /resets?\s+(?:at\s+|on\s+)?(?:([a-z]{3,9})\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i
  )
  if (!resets) return null
  const [, word, dayText, hourText, minuteText, ampm, tzText] = resets
  if (!ampm && !minuteText) return null // a bare number is not a time
  const time = to24h(hourText, minuteText, ampm)
  if (!time) return null
  const tz = validTimeZone(tzText?.trim())
  const today = wallClockAt(now, tz)

  const lowerWord = word?.toLowerCase().slice(0, 3)
  const monthIndex = lowerWord ? MONTHS.indexOf(lowerWord) : -1
  const weekdayIndex = lowerWord ? WEEKDAYS.indexOf(lowerWord) : -1

  if (monthIndex >= 0 && dayText) {
    let at = epochFromWallClock(today.year, monthIndex + 1, Number(dayText), time.hour, time.minute, tz)
    if (at < now - 86400 * 1000) {
      at = epochFromWallClock(today.year + 1, monthIndex + 1, Number(dayText), time.hour, time.minute, tz)
    }
    return at
  }

  let addDays = 0
  if (weekdayIndex >= 0) {
    addDays = (weekdayIndex - today.weekday + 7) % 7
  }
  let at = epochFromWallClock(today.year, today.month, today.day + addDays, time.hour, time.minute, tz)
  if (at <= now) {
    at = epochFromWallClock(
      today.year,
      today.month,
      today.day + addDays + (weekdayIndex >= 0 ? 7 : 1),
      time.hour,
      time.minute,
      tz
    )
  }
  return at
}
