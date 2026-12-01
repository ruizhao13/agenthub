import React, { useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import type { AccountProfile, AccountQuota } from '@shared/types'
import {
  formatMessageTime,
  formatMonthDay,
  formatResetTime,
  planLabel,
  quotaWindowLabel
} from '@renderer/lib/format'

/** Green while there is room, amber when it is getting tight, red when almost used up. */
export function quotaTone(usedPercent: number): { bar: string; text: string } {
  if (usedPercent >= 90) return { bar: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' }
  if (usedPercent >= 70) return { bar: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-400' }
  return { bar: 'bg-emerald-500', text: 'text-claude-text' }
}

/** "2 小时后重置", "12/6 22:24 重置". */
function resetText(ts: number): string {
  const when = formatResetTime(ts)
  return when.endsWith('后') ? `${when}重置` : `${when} 重置`
}

/**
 * One line per window the plan has: its name, a bar of what is used, and when it starts over.
 * A window that has started over since it was read shows no number: its use since is unknown.
 */
export const QuotaBars: React.FC<{ quota: AccountQuota }> = ({ quota }) => (
  <div className="space-y-1">
    {quota.windows.map((w, i) => {
      const label = quotaWindowLabel(w.windowMinutes)
      if (w.resetsAt && w.resetsAt <= Date.now()) {
        return (
          <div key={i} className="flex items-center gap-2 text-2xs text-claude-muted">
            <span className="w-9 shrink-0">{label}</span>
            <div className="h-1.5 w-28 shrink-0 rounded-full bg-claude-text/[0.08]" />
            <span className="w-8 shrink-0 text-right">—</span>
            <span className="truncate">已重置，用量要等下次查到</span>
          </div>
        )
      }
      const pct = Math.round(w.usedPercent)
      const tone = quotaTone(pct)
      return (
        <div key={i} className="flex items-center gap-2 text-2xs text-claude-muted">
          <span className="w-9 shrink-0">{label}</span>
          <div
            role="progressbar"
            aria-label={`${label}已用`}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-claude-text/[0.08]"
          >
            <div
              className={`h-full rounded-full ${tone.bar}`}
              style={{ width: `${pct > 0 ? Math.max(pct, 3) : 0}%` }}
            />
          </div>
          <span className={`w-8 shrink-0 text-right font-medium tabular-nums ${tone.text}`}>
            {pct}%
          </span>
          {w.resetsAt && (
            <span className="truncate" title={new Date(w.resetsAt).toLocaleString()}>
              {resetText(w.resetsAt)}
            </span>
          )}
        </div>
      )
    })}
  </div>
)

/**
 * A Codex card's quota: read in the background (it costs no quota), which also renews the
 * login before it runs out, so the account never needs signing in again just from disuse.
 */
export const CodexQuotaPanel: React.FC<{ acct: AccountProfile }> = ({ acct }) => {
  const q = acct.quota
  const [asked, setAsked] = useState(false)
  // A new result (or failure) ends the spinning
  useEffect(() => setAsked(false), [q?.checkedAt, q?.failedAt, q?.preparing])

  const refresh = (): void => {
    setAsked(true)
    void window.agentHub.refreshVendorQuota(acct.id)
  }

  if (q?.preparing) {
    return (
      <p className="mt-2 flex items-center gap-1.5 text-2xs text-claude-muted">
        <Loader2 className="h-3 w-3 animate-spin" />
        第一次使用：codex 正在整理历史对话，大约一分钟，整理完就能查额度
      </p>
    )
  }

  return (
    <div className="mt-2.5 space-y-1.5">
      {q && q.windows.length > 0 && <QuotaBars quota={q} />}
      {q?.error && (
        <p className="line-clamp-2 text-2xs text-rose-600 dark:text-rose-400" title={q.error}>
          {q.windows.length > 0 ? '最近一次查询失败，上面是之前的数：' : '查询额度失败：'}
          {q.error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-claude-faint">
        {q?.plan && (
          <span className="rounded bg-claude-text/[0.06] px-1.5 py-px font-medium text-claude-muted">
            {planLabel(q.plan)}
          </span>
        )}
        {q?.limitReached && (
          <span className="font-medium text-rose-600 dark:text-rose-400">现在用不了</span>
        )}
        <span>
          {q?.checkedAt
            ? `${formatMessageTime(q.checkedAt)}查的`
            : q?.error
              ? '还没查到过额度'
              : '还没查过额度'}
        </span>
        {q?.renewedAt && (
          <span title={new Date(q.renewedAt).toLocaleString()}>
            · 登录已于 {formatMonthDay(q.renewedAt)} 自动续期
          </span>
        )}
        <button
          type="button"
          onClick={refresh}
          disabled={asked}
          title="重新查询额度（不花额度）"
          aria-label="重新查询额度"
          className="rounded p-0.5 text-claude-muted transition hover:bg-claude-text/[0.06] hover:text-claude-text disabled:opacity-60"
        >
          <RefreshCw className={`h-3 w-3 ${asked ? 'animate-spin' : ''}`} />
        </button>
      </div>
    </div>
  )
}

/**
 * A Claude card's quota, as Claude Code last reported it during a turn on this account (it
 * reports whenever the numbers change). Use in other apps counts too, but shows up here only
 * after the next turn in AgentHub.
 */
export const ClaudeQuotaPanel: React.FC<{ acct: AccountProfile }> = ({ acct }) => {
  const q = acct.quota
  if (!q || q.windows.length === 0) {
    return (
      <p className="mt-2 text-2xs text-claude-faint">
        用这个号聊一轮后，这里会显示 5 小时和本周的用量
      </p>
    )
  }
  return (
    <div className="mt-2.5 space-y-1.5">
      <QuotaBars quota={q} />
      <p
        className="text-2xs text-claude-faint"
        title="Claude Code 在对话时报告的用量。在别的 App 里用掉的，要等下次在这里对话才会更新。"
      >
        {formatMessageTime(q.checkedAt)}对话时查到
      </p>
    </div>
  )
}
