import React, { useEffect, useState } from 'react'
import { ExternalLink, Info, LogIn, RefreshCw } from 'lucide-react'
import type { AccountProfile, VendorLoginResult } from '@shared/types'
import { modelFamilyLabel } from '@shared/vendors'

const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-claude-accent px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-claude-accentHover disabled:opacity-50'
const BTN_SECONDARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-claude-border bg-claude-surface px-3 py-1.5 text-xs font-medium text-claude-text transition hover:bg-claude-elevated disabled:opacity-50'
const INPUT =
  'mt-1.5 w-full rounded-lg border border-claude-border bg-claude-bg px-3 py-2 text-sm text-claude-text outline-none transition focus:border-claude-accent'

type ExternalVendor = 'gemini' | 'codex'

const COPY: Record<ExternalVendor, { title: string; how: string; placeholder: string }> = {
  gemini: {
    title: '添加 Gemini 账号',
    how: '会打开一个终端窗口运行 Gemini 自带的登录（agy）：在终端里按一下回车（选「Google OAuth」），浏览器会自动打开 Google 登录页；登录并允许后，页面会显示一串授权码，复制它回到终端粘贴、回车。登录成功后终端会自己结束。每个账号的登录单独存一份，不进钥匙串；对话记录所有 Gemini 账号共用，额度用完可以换号接着聊。',
    placeholder: '例如：Gemini 主号'
  },
  codex: {
    title: '添加 Codex 账号',
    how: '会在浏览器里打开 ChatGPT 登录（codex login）。登录完成后这里会自动显示。你本机 Codex 已登录的那个账号已经自动加进来了，这里用来再加别的 ChatGPT 账号。',
    placeholder: '例如：Codex 备用号'
  }
}

/** Model families of a Gemini/Codex account that are out of quota now, for its card. */
export function vendorLimitedFamilies(
  acct: AccountProfile
): Array<{ label: string; text: string }> {
  const now = Date.now()
  return Object.entries(acct.rateLimitedFamilies || {})
    .filter(([, until]) => until > now)
    .map(([family, until]) => {
      const label = modelFamilyLabel(family)
      const at = new Date(until)
      const pad = (n: number): string => String(n).padStart(2, '0')
      return {
        label,
        text: `${label}额度用完，${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())} 恢复`
      }
    })
}

/** Kind badge text for Gemini/Codex accounts in the account list. */
export function vendorKindLabel(acct: AccountProfile): string | null {
  if (acct.kind === 'gemini_home') return 'Gemini'
  if (acct.kind === 'codex_home') return acct.isDefaultHome ? 'Codex · 本机' : 'Codex'
  return null
}

/** Shows sign-in progress for Gemini/Codex accounts as one-line notes. */
export function useVendorLoginNotes(
  accounts: AccountProfile[],
  setNote: (note: string | null) => void
): void {
  useEffect(() => {
    return window.agentHub.onVendorLoginResult((r: VendorLoginResult) => {
      const label = accounts.find((a) => a.id === r.accountId)?.label || '账号'
      if (r.pending && r.url) {
        setNote(`浏览器应该已经打开了「${label}」的登录页；没打开的话，复制这个链接到浏览器：${r.url}`)
      } else if (r.ok) {
        setNote(`「${label}」已登录${r.email ? `：${r.email}` : ''}`)
      } else if (r.error) {
        setNote(`「${label}」没有登录成功：${r.error}`)
      }
    })
  }, [accounts, setNote])
}

/** Sign-in (or sign-in again) button for a Gemini/Codex account card. */
export const VendorLoginButton: React.FC<{
  acct: AccountProfile
  onNote: (note: string | null) => void
}> = ({ acct, onNote }) => {
  const [busy, setBusy] = useState(false)
  const start = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.agentHub.loginVendorAccount(acct.id)
      onNote(
        res.started
          ? acct.kind === 'gemini_home'
            ? `已打开终端：按回车，在浏览器里登录「${acct.label}」，再把页面上的授权码粘贴回终端。完成后这里会自动更新`
            : `正在打开浏览器登录「${acct.label}」…`
          : res.error || '没能开始登录'
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      type="button"
      onClick={start}
      disabled={busy}
      className={acct.loggedIn ? BTN_SECONDARY : BTN_PRIMARY}
    >
      {acct.kind === 'gemini_home' ? (
        <LogIn className="h-3.5 w-3.5" />
      ) : (
        <ExternalLink className="h-3.5 w-3.5" />
      )}
      {acct.loggedIn ? '重新登录' : '登录'}
    </button>
  )
}

/** Name the account, then sign in; the list view shows it as soon as it exists. */
export const VendorAddForm: React.FC<{
  vendor: ExternalVendor
  onDone: (note: string) => void
}> = ({ vendor, onDone }) => {
  const copy = COPY[vendor]
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const created = await window.agentHub.createVendorAccount(vendor, label.trim())
      const res = await window.agentHub.loginVendorAccount(created.id)
      if (!res.started) {
        setError(res.error || '没能开始登录')
        return
      }
      onDone(
        vendor === 'gemini'
          ? `已打开终端：按回车，在浏览器里登录「${created.label}」，再把页面上的授权码粘贴回终端。完成后列表会自动更新`
          : `正在打开浏览器登录「${created.label}」…`
      )
    } catch (err: any) {
      setError(err?.message || String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="flex gap-2.5 rounded-lg border border-claude-border bg-claude-bg/50 p-3.5 text-xs leading-relaxed text-claude-muted">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-claude-muted" />
        <p>{copy.how}</p>
      </div>
      <div>
        <label htmlFor={`vendor-label-${vendor}`} className="block text-xs font-medium text-claude-text">
          名称
        </label>
        <input
          id={`vendor-label-${vendor}`}
          type="text"
          autoFocus
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={copy.placeholder}
          className={INPUT}
        />
      </div>
      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}
      <div className="flex justify-end">
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>
          {busy ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />}
          添加并登录
        </button>
      </div>
    </form>
  )
}
