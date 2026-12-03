/** Compact relative time for list rows: 刚刚 / 5分钟 / 3小时 / 2天 / 11/3. */
export function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}分钟`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}小时`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay}天`
  const d = new Date(ts)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return sameYear
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

export function formatMonthDay(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/** Month/day plus time, used to tell apart sessions that share a title. */
export function formatShortDateTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

/** Maps CLI aliases and full model ids (e.g. from session history) to a readable name. */
export function modelDisplayName(model: string | undefined): string {
  const m = (model || '').toLowerCase()
  if (!m) return 'Opus 5.5'
  if (m.includes('fable')) return 'Fable 5.2'
  if (m.includes('opus')) return 'Opus 5.5'
  if (m.includes('sonnet')) return 'Sonnet'
  if (m.includes('haiku')) return 'Haiku'
  return model as string
}

/** Time under a chat message: 刚刚 / 3 分钟前 / 2 小时前 / 4 天前 / 11月3日 / 2025年11月3日. */
export function formatMessageTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay} 天前`
  const d = new Date(ts)
  return d.getFullYear() === new Date(now).getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

/** Full local date and time for tooltips: 2026/11/30 14:05:09. */
export function formatFullDateTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** A quota window by its length: 5 小时 / 本周 / 30 天. */
export function quotaWindowLabel(minutes: number | null): string {
  if (!minutes) return '额度'
  if (minutes === 10080) return '本周'
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

/** When a quota window starts over: 40 分钟后 / 3 小时后 / 今天 22:24 / 明天 09:00 / 12/6 22:24. */
export function formatResetTime(ts: number, now = Date.now()): string {
  const minutes = Math.round((ts - now) / 60_000)
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟后`
  if (minutes < 6 * 60) return `${Math.round(minutes / 60)} 小时后`
  const d = new Date(ts)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (d.toDateString() === new Date(now).toDateString()) return `今天 ${hm}`
  if (d.toDateString() === new Date(now + 86_400_000).toDateString()) return `明天 ${hm}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** A plan as people know it: pro → Pro, prolite → Pro Lite. */
export function planLabel(plan: string): string {
  const known: Record<string, string> = { prolite: 'Pro Lite', promax: 'Pro Max', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro' }
  return known[plan] || plan.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** The fullest current quota window, for one-line places such as the account menu: 本周 12%. */
export function quotaSummary(
  quota:
    | { windows: Array<{ usedPercent: number; windowMinutes: number | null; resetsAt: number | null }> }
    | null
    | undefined,
  now = Date.now()
): { text: string; label: string; usedPercent: number } | null {
  // A window that has started over since it was read says nothing about now
  const current = (quota?.windows || []).filter((w) => !w.resetsAt || w.resetsAt > now)
  if (current.length === 0) return null
  const fullest = current.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
  const pct = Math.round(fullest.usedPercent)
  const label = quotaWindowLabel(fullest.windowMinutes)
  return { text: `${label} ${pct}%`, label, usedPercent: pct }
}

/** What an attached file is, for its chip: 文件夹, or its extension (PDF, DOCX…). */
export function fileKindLabel(f: { name: string; isDirectory?: boolean }): string {
  if (f.isDirectory) return '文件夹'
  const dot = f.name.lastIndexOf('.')
  const ext = dot > 0 ? f.name.slice(dot + 1) : ''
  return ext && ext.length <= 8 ? ext.toUpperCase() : '文件'
}
