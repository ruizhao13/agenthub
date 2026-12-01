import React, { useEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ClipboardPaste,
  ExternalLink,
  FolderOpen,
  FolderSymlink,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import type {
  AccountProfile,
  AgentVendor,
  DesktopBridgeStatus
} from '@shared/types'
import { maskSecret, parseTokenText } from '@shared/tokenText'
import { ALL_VENDORS, labelWithinVendor, VENDOR_LABEL, vendorOf } from '@shared/vendors'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'
import { ClaudeQuotaPanel, CodexQuotaPanel } from './QuotaPanels'
import {
  useVendorLoginNotes,
  VendorAddForm,
  vendorKindLabel,
  vendorLimitedFamilies,
  VendorLoginButton
} from './VendorAccountForm'

const API_PRESETS = [
  {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    model: 'deepseek-chat'
  },
  {
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    model: 'glm-4.7'
  },
  {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    model: 'anthropic/claude-sonnet-4'
  },
  {
    name: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/anthropic',
    model: 'kimi-k2-0711-preview'
  },
  {
    name: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    model: 'MiniMax-M1'
  }
]

type View =
  | 'list'
  | 'bridge'
  | 'add_sub'
  | 'add_api'
  | 'add_token'
  | 'add_gemini'
  | 'add_codex'

const BTN_PRIMARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-claude-accent px-3.5 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-claude-accentHover disabled:opacity-50'
const BTN_SECONDARY =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-claude-border bg-claude-surface px-3 py-1.5 text-xs font-medium text-claude-text transition hover:bg-claude-elevated disabled:opacity-50'
const BTN_INVERTED =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-claude-text px-3 py-1.5 text-xs font-medium text-claude-bg shadow-sm transition hover:opacity-90 disabled:opacity-60'
const INPUT =
  'mt-1.5 w-full rounded-lg border border-claude-border bg-claude-bg px-3 py-2 text-sm text-claude-text outline-none transition focus:border-claude-accent'
const LABEL = 'block text-xs font-medium text-claude-text'
const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-claude-text hover:bg-claude-elevated'
const ADD_MENU =
  'absolute right-0 z-10 w-64 rounded-xl border border-claude-border bg-claude-surface p-1.5 shadow-xl'

type AddView = Extract<View, `add_${string}`>

/** What can be added for each vendor, used by the header's 添加 menu and each group's own. */
const ADD_OPTIONS: Record<
  AgentVendor,
  Array<{ view: AddView; label: string; icon: React.ReactNode }>
> = {
  claude: [
    {
      view: 'add_sub',
      label: 'Claude 订阅号',
      icon: <ShieldCheck className="h-3.5 w-3.5 text-claude-muted" />
    },
    {
      view: 'add_api',
      label: '兼容 API（DeepSeek、GLM 等）',
      icon: <KeyRound className="h-3.5 w-3.5 text-claude-muted" />
    },
    {
      view: 'add_token',
      label: '导入令牌（setup-token 或 .env）',
      icon: <ClipboardPaste className="h-3.5 w-3.5 text-claude-muted" />
    }
  ],
  gemini: [
    {
      view: 'add_gemini',
      label: 'Gemini 账号（Google 登录）',
      icon: <span className="h-2.5 w-2.5 rounded-full bg-[#4C8DF6]" />
    }
  ],
  codex: [
    {
      view: 'add_codex',
      label: 'Codex 账号（ChatGPT 登录）',
      icon: <span className="h-2.5 w-2.5 rounded-full bg-[#10A37F]" />
    }
  ]
}

/** A vendor group's own 添加: straight to the form when there is one way to add, else a menu. */
const GroupAddButton: React.FC<{
  vendor: AgentVendor
  onPick: (view: AddView) => void
}> = ({ vendor, onPick }) => {
  const options = ADD_OPTIONS[vendor]
  const single = options.length === 1
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => (single ? onPick(options[0].view) : setOpen((v) => !v))}
        aria-haspopup={single ? undefined : 'menu'}
        aria-expanded={single ? undefined : open}
        title={single ? `添加 ${options[0].label}` : `添加 ${VENDOR_LABEL[vendor]} 账号`}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-2xs font-medium text-claude-muted transition hover:bg-claude-elevated hover:text-claude-text"
      >
        <Plus className="h-3 w-3" />
        添加
        {!single && <ChevronDown className="h-3 w-3" />}
      </button>
      {open && (
        <div role="menu" className={`${ADD_MENU} top-7`}>
          {options.map((o) => (
            <button
              key={o.view}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onPick(o.view)
              }}
              className={MENU_ITEM}
            >
              {o.icon}
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function kindLabel(acct: AccountProfile): string {
  const vendorLabel = vendorKindLabel(acct)
  if (vendorLabel) return vendorLabel
  if (acct.kind === 'subscription') {
    return acct.subscriptionType
      ? `Claude ${acct.subscriptionType.toUpperCase()}`
      : 'Claude 订阅'
  }
  if (acct.kind === 'oauth_token') {
    return acct.tokenMode === 'api_key' ? '导入的 API Key' : '导入的令牌'
  }
  return '兼容 API'
}

export const AccountManagerModal: React.FC = () => {
  const open = useWorkbenchStore((s) => s.accountModalOpen)
  const setOpen = useWorkbenchStore((s) => s.setAccountModalOpen)
  const accounts = useWorkbenchStore((s) => s.accounts)
  const setAccounts = useWorkbenchStore((s) => s.setAccounts)
  const envOverview = useWorkbenchStore((s) => s.envOverview)

  const [view, setView] = useState<View>('list')
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement | null>(null)

  const [subLabel, setSubLabel] = useState('')
  const [subEmail, setSubEmail] = useState('')

  const [apiLabel, setApiLabel] = useState('')
  const [apiBaseUrl, setApiBaseUrl] = useState(
    'https://api.deepseek.com/anthropic'
  )
  const [apiToken, setApiToken] = useState('')
  const [apiModel, setApiModel] = useState('deepseek-chat')

  const [tokenLabel, setTokenLabel] = useState('')
  const [tokenText, setTokenText] = useState('')
  const [tokenBusy, setTokenBusy] = useState(false)
  const [tokenError, setTokenError] = useState<string | null>(null)

  const [bridgeStatus, setBridgeStatus] = useState<DesktopBridgeStatus | null>(
    null
  )
  const [busyId, setBusyId] = useState<string | null>(null)
  const [statusNote, setStatusNote] = useState<string | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  useVendorLoginNotes(accounts, setStatusNote)

  useEffect(() => {
    if (!open) return
    window.agentHub
      .getDesktopBridgeStatus()
      .then(setBridgeStatus)
      .catch(() => {})
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, setOpen])

  // Don't keep a pasted token around once the import form is left or the dialog closes.
  useEffect(() => {
    if (open && view === 'add_token') return
    setTokenText('')
    setTokenError(null)
  }, [open, view])

  useEffect(() => {
    if (!addMenuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (!addMenuRef.current?.contains(e.target as Node)) setAddMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [addMenuOpen])

  if (!open) return null

  const handleRefreshAll = async (): Promise<void> => {
    setBusyId('refresh_all')
    try {
      const updated = await window.agentHub.refreshAllAccounts()
      setAccounts(updated)
      setStatusNote('已刷新所有账号的登录状态')
    } finally {
      setBusyId(null)
    }
  }

  const handleBridgeSync = async (): Promise<void> => {
    setBusyId('bridge_sync')
    try {
      const next = await window.agentHub.runDesktopBridgeAction('sync')
      setBridgeStatus(next)
      setStatusNote(
        `同步完成：${next.canonicalSessionCount} 条会话已合并到 ${next.accountTargets.length} 个 Claude.app 账号。在 Claude.app 里按 Cmd+R 刷新即可看到。`
      )
    } catch (err: any) {
      setStatusNote(`同步失败：${err?.message || String(err)}`)
    } finally {
      setBusyId(null)
    }
  }

  const handleCreateSub = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!subLabel.trim()) return
    const created = await window.agentHub.createSubscriptionAccount({
      label: subLabel.trim(),
      emailHint: subEmail.trim() || undefined
    })
    setSubLabel('')
    setSubEmail('')
    setView('list')
    setStatusNote(`已创建「${created.label}」，正在打开浏览器登录…`)
    await window.agentHub.loginSubscriptionAccount(created.id)
  }

  const handleSaveApi = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!apiLabel.trim() || !apiBaseUrl.trim() || !apiToken.trim()) return
    await window.agentHub.saveApiEndpointAccount({
      label: apiLabel.trim(),
      baseUrl: apiBaseUrl.trim(),
      apiToken: apiToken.trim(),
      defaultModel: apiModel.trim() || undefined
    })
    setApiLabel('')
    setApiToken('')
    setView('list')
    setStatusNote('已保存 API 账号')
  }

  const parsedTokens = parseTokenText(tokenText)

  const handleImportTokens = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const label = tokenLabel.trim()
    if (!label || parsedTokens.length === 0) return
    setTokenBusy(true)
    setTokenError(null)
    try {
      const { imported, skipped } = await window.agentHub.importTokenAccounts([
        { label, token: tokenText }
      ])
      const reasons = Array.from(new Set(skipped.map((s) => s.reason))).join('；')
      if (imported.length === 0) {
        setTokenError(reasons || '没有导入任何令牌')
        return
      }
      setTokenLabel('')
      setTokenText('')
      setView('list')
      setStatusNote(
        `已导入${imported.map((a) => `「${a.label}」`).join('')}${
          skipped.length > 0 ? `，跳过 ${skipped.length} 个（${reasons}）` : ''
        }。在输入框下方的账号菜单里选${imported.length > 1 ? '它们' : '它'}就能用。`
      )
    } catch (err: any) {
      setTokenError(`导入失败：${err?.message || String(err)}`)
    } finally {
      setTokenBusy(false)
    }
  }

  const handleLogin = async (accountId: string): Promise<void> => {
    setBusyId(accountId)
    const res = await window.agentHub.loginSubscriptionAccount(accountId)
    setBusyId(null)
    setStatusNote(
      res.started
        ? '已在浏览器打开 Claude 登录页。登录完成后，这个账号会一直保持登录。'
        : res.error || '没能打开登录页'
    )
  }

  const handleRemove = async (accountId: string): Promise<void> => {
    setConfirmRemoveId(null)
    await window.agentHub.removeAccount(accountId)
  }

  const handleClearRateLimit = async (accountId: string): Promise<void> => {
    await window.agentHub.clearAccountRateLimit(accountId)
    setStatusNote('已解除限流标记')
  }

  const navTab = (id: View, label: React.ReactNode): React.ReactElement => (
    <button
      type="button"
      role="tab"
      aria-selected={view === id}
      onClick={() => setView(id)}
      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
        view === id
          ? 'bg-claude-surface text-claude-text shadow-sm ring-1 ring-claude-border'
          : 'text-claude-muted hover:text-claude-text'
      }`}
    >
      {label}
    </button>
  )

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false)
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-modal-title"
        className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-claude-border bg-claude-surface shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-claude-border px-6 py-4">
          <div>
            <h2
              id="account-modal-title"
              className="text-base font-semibold text-claude-text"
            >
              账号管理
            </h2>
            <p className="mt-0.5 text-xs text-claude-muted">
              Claude 订阅号、兼容 API，以及 Gemini 和 Codex 账号都在这里管理。同一家的账号共用会话历史。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="关闭"
            className="rounded-lg p-1.5 text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 border-b border-claude-border bg-claude-bg/60 px-6 py-2.5">
          <div role="tablist" className="flex items-center gap-1">
            {navTab('list', `账号 (${accounts.length})`)}
            {navTab(
              'bridge',
              <>
                <Layers className="h-3.5 w-3.5" />
                同步到 Claude.app
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {view === 'list' && (
              <button
                type="button"
                onClick={handleRefreshAll}
                disabled={busyId === 'refresh_all'}
                title="刷新登录状态"
                aria-label="刷新登录状态"
                className="rounded-lg p-1.5 text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${busyId === 'refresh_all' ? 'animate-spin' : ''}`}
                />
              </button>
            )}
            <div ref={addMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setAddMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                className={`${BTN_SECONDARY} ${
                  view.startsWith('add_') ? 'ring-1 ring-claude-borderStrong' : ''
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
                添加
                <ChevronDown className="h-3 w-3 text-claude-muted" />
              </button>
              {addMenuOpen && (
                <div role="menu" className={`${ADD_MENU} top-9`}>
                  {ALL_VENDORS.map((vendor) => (
                    <React.Fragment key={vendor}>
                      {/* Claude's ways to add, then the other vendors */}
                      {vendor === 'gemini' && <div className="my-1 border-t border-claude-border" />}
                      {ADD_OPTIONS[vendor].map((o) => (
                        <button
                          key={o.view}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setView(o.view)
                            setAddMenuOpen(false)
                          }}
                          className={MENU_ITEM}
                        >
                          {o.icon}
                          {o.label}
                        </button>
                      ))}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {statusNote && (
          <div
            role="status"
            className="flex items-start justify-between gap-3 border-b border-claude-border bg-claude-elevated/60 px-6 py-2 text-xs text-claude-text"
          >
            <span>{statusNote}</span>
            <button
              type="button"
              onClick={() => setStatusNote(null)}
              aria-label="关闭提示"
              className="shrink-0 rounded p-0.5 text-claude-muted hover:text-claude-text"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {view === 'bridge' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-claude-border bg-claude-bg/50 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="text-sm font-semibold text-claude-text">
                      把所有账号的会话同步到 Claude.app 侧边栏
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-claude-muted">
                      在 Claude.app 里换账号登录后，侧边栏只会显示当前账号的会话。同步会把所有账号的会话合并到每个账号里，项目分组和子会话层级都会保留。只在你点按钮时运行，不会开机自启。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleBridgeSync}
                    disabled={busyId === 'bridge_sync'}
                    className={`${BTN_PRIMARY} shrink-0 py-2`}
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${busyId === 'bridge_sync' ? 'animate-spin' : ''}`}
                    />
                    立即同步
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-claude-text">
                  <span>
                    已识别的 Claude.app 账号（{bridgeStatus?.accountTargets.length || 0}）
                  </span>
                  <span className="font-normal text-claude-muted">
                    合并后共 {bridgeStatus?.canonicalSessionCount || 0} 条会话
                  </span>
                </div>

                {(bridgeStatus?.accountTargets || []).map((target, idx) => (
                  <div
                    key={`${target.accountUuid}_${target.orgUuid}`}
                    className="flex items-center justify-between gap-3 rounded-lg border border-claude-border bg-claude-bg/45 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-claude-text">
                        账号 {idx + 1}
                        <span className="ml-2 font-mono text-2xs font-normal text-claude-muted">
                          {target.accountUuid.slice(0, 8)} / {target.orgUuid.slice(0, 8)}
                        </span>
                      </div>
                      <div className="truncate font-mono text-2xs text-claude-muted">
                        {target.dirPath}
                      </div>
                    </div>
                    <span className="shrink-0 rounded-full bg-claude-elevated px-2.5 py-0.5 text-2xs font-medium text-claude-text">
                      {target.sessionCount} 条会话
                    </span>
                  </div>
                ))}
              </div>

              {bridgeStatus?.backupDir && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-claude-border bg-claude-bg/30 px-3.5 py-2 text-2xs text-claude-muted">
                  <span className="truncate">
                    第一次同步前的完整备份：{bridgeStatus.backupDir}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      window.agentHub.openPathInFinder(bridgeStatus.backupDir!)
                    }
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-claude-text hover:underline"
                  >
                    <FolderOpen className="h-3 w-3" />
                    在 Finder 中打开
                  </button>
                </div>
              )}
            </div>
          )}

          {view === 'list' && (
            <div className="space-y-6">
              {ALL_VENDORS.map((vendor) => {
                const group = accounts.filter((a) => vendorOf(a) === vendor)
                return (
                  <section
                    key={vendor}
                    aria-label={`${VENDOR_LABEL[vendor]} 账号`}
                    className="space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="flex items-baseline gap-1.5 text-xs font-semibold text-claude-text">
                        {VENDOR_LABEL[vendor]}
                        <span className="font-normal text-claude-muted">{group.length}</span>
                      </h3>
                      <GroupAddButton vendor={vendor} onPick={setView} />
                    </div>
                    {group.length === 0 && (
                      <p className="rounded-xl border border-dashed border-claude-border px-3.5 py-3 text-xs text-claude-muted">
                        还没有 {VENDOR_LABEL[vendor]} 账号
                      </p>
                    )}
                    {group.map((acct) => {
                      // Gemini/Codex: only some model families may be out of quota
                      const limitedFamilies = vendorLimitedFamilies(acct)
                      const isLimited =
                        Boolean(acct.rateLimitedUntil && acct.rateLimitedUntil > Date.now()) ||
                        limitedFamilies.length > 0
                      return (
                        <div
                          key={acct.id}
                          className="flex items-center justify-between gap-3 rounded-xl border border-claude-border bg-claude-bg/40 p-3.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: acct.color }}
                              />
                              <span className="truncate text-sm font-medium text-claude-text">
                                {labelWithinVendor(acct)}
                              </span>
                              {/* Gemini/Codex tags would only repeat the group's name */}
                              {!vendorKindLabel(acct) && (
                                <span
                                  title={acct.maskedToken ? `Key：${acct.maskedToken}` : undefined}
                                  className="rounded-full bg-claude-elevated px-2 py-0.5 text-2xs font-medium text-claude-muted"
                                >
                                  {kindLabel(acct)}
                                </span>
                              )}
                              {acct.loggedIn ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-2xs font-medium text-emerald-700 dark:text-emerald-400">
                                  <CheckCircle2 className="h-3 w-3" />
                                  已登录
                                </span>
                              ) : (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-2xs font-medium text-amber-700 dark:text-amber-400">
                                  未登录
                                </span>
                              )}
                              {isLimited && (
                                <span
                                  title={limitedFamilies.map((f) => f.text).join('\n') || undefined}
                                  className="rounded-full bg-rose-500/15 px-2 py-0.5 text-2xs font-medium text-rose-600 dark:text-rose-400"
                                >
                                  {limitedFamilies.length > 0
                                    ? `${limitedFamilies.map((f) => f.label).join('、')}限流中`
                                    : '限流中'}
                                </span>
                              )}
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-claude-muted empty:hidden">
                              {acct.email &&
                                <span>{acct.email}</span>}
                              {acct.baseUrl &&
                                <span>接口：{acct.baseUrl}</span>}
                              {acct.defaultModel && (
                                <span>默认模型：{acct.defaultModel}</span>
                              )}
                              {!acct.symlinksHealthy && (
                                <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                                  <FolderSymlink className="h-3 w-3" />
                                  会话历史链接需要修复
                                </span>
                              )}
                            </div>
                            {acct.kind === 'codex_home' && acct.loggedIn && (
                              <CodexQuotaPanel acct={acct} />
                            )}
                            {/* Claude: a login of its own (a subscription, an imported OAuth token) */}
                            {acct.loggedIn &&
                              (acct.kind === 'subscription' ||
                                (acct.kind === 'oauth_token' && acct.tokenMode !== 'api_key')) && (
                                <ClaudeQuotaPanel acct={acct} />
                              )}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {isLimited && (
                              <button
                                type="button"
                                onClick={() => handleClearRateLimit(acct.id)}
                                className={BTN_SECONDARY}
                              >
                                解除限流
                              </button>
                            )}
                            {(acct.kind === 'gemini_home' || acct.kind === 'codex_home') && (
                              <VendorLoginButton acct={acct} onNote={setStatusNote} />
                            )}
                            {acct.kind === 'subscription' && (
                              <button
                                type="button"
                                onClick={() => handleLogin(acct.id)}
                                disabled={busyId === acct.id}
                                className={acct.loggedIn ? BTN_SECONDARY : BTN_PRIMARY}
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                {acct.loggedIn ? '重新登录' : '在浏览器登录'}
                              </button>
                            )}
                            {!acct.isDefaultHome &&
                              (confirmRemoveId === acct.id ? (
                                <button
                                  type="button"
                                  onClick={() => handleRemove(acct.id)}
                                  onBlur={() => setConfirmRemoveId(null)}
                                  autoFocus
                                  className="inline-flex items-center rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-rose-700"
                                >
                                  确认移除
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmRemoveId(acct.id)}
                                  title="移除这个账号（会话历史不会被删除）"
                                  aria-label={`移除「${acct.label}」`}
                                  className="rounded-lg p-1.5 text-claude-muted hover:bg-rose-500/10 hover:text-rose-600"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              ))}
                          </div>
                        </div>
                      )
                    })}
                  </section>
                )
              })}
            </div>
          )}

          {(view === 'add_gemini' || view === 'add_codex') && (
            <VendorAddForm
              vendor={view === 'add_gemini' ? 'gemini' : 'codex'}
              onDone={(note) => {
                setStatusNote(note)
                setView('list')
              }}
            />
          )}

          {view === 'add_sub' && (
            <form onSubmit={handleCreateSub} className="space-y-4">
              <div className="flex gap-2.5 rounded-lg border border-claude-border bg-claude-bg/50 p-3.5 text-xs leading-relaxed text-claude-muted">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-claude-muted" />
                <p>
                  每个订阅号有自己的登录凭证，保存在 macOS 钥匙串里。只要在浏览器登录一次，之后切换账号不用再登录。所有账号共用同一份会话历史。
                </p>
              </div>

              <div>
                <label htmlFor="sub-label" className={LABEL}>
                  名称
                </label>
                <input
                  id="sub-label"
                  type="text"
                  required
                  autoFocus
                  value={subLabel}
                  onChange={(e) => setSubLabel(e.target.value)}
                  placeholder="例如：Max 主号"
                  className={INPUT}
                />
              </div>

              <div>
                <label htmlFor="sub-email" className={LABEL}>
                  登录邮箱（可选，会自动填进登录页）
                </label>
                <input
                  id="sub-email"
                  type="email"
                  value={subEmail}
                  onChange={(e) => setSubEmail(e.target.value)}
                  placeholder="name@example.com"
                  className={INPUT}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setView('list')}
                  className={BTN_SECONDARY}
                >
                  取消
                </button>
                <button type="submit" className={BTN_PRIMARY}>
                  创建并在浏览器登录
                </button>
              </div>
            </form>
          )}

          {view === 'add_api' && (
            <form onSubmit={handleSaveApi} className="space-y-4">
              <div>
                <div className={LABEL}>快速填入</div>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {API_PRESETS.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      onClick={() => {
                        setApiLabel(p.name)
                        setApiBaseUrl(p.baseUrl)
                        setApiModel(p.model)
                      }}
                      className="rounded-lg border border-claude-border bg-claude-bg px-2.5 py-1 text-xs text-claude-text/80 transition hover:border-claude-borderStrong hover:text-claude-text"
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="api-label" className={LABEL}>
                    名称
                  </label>
                  <input
                    id="api-label"
                    type="text"
                    required
                    value={apiLabel}
                    onChange={(e) => setApiLabel(e.target.value)}
                    placeholder="例如：DeepSeek"
                    className={INPUT}
                  />
                </div>
                <div>
                  <label htmlFor="api-model" className={LABEL}>
                    默认模型
                  </label>
                  <input
                    id="api-model"
                    type="text"
                    value={apiModel}
                    onChange={(e) => setApiModel(e.target.value)}
                    placeholder="deepseek-chat"
                    className={INPUT}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="api-base" className={LABEL}>
                  接口地址（ANTHROPIC_BASE_URL）
                </label>
                <input
                  id="api-base"
                  type="url"
                  required
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  placeholder="https://api.deepseek.com/anthropic"
                  className={`${INPUT} font-mono text-xs`}
                />
              </div>

              <div>
                <label htmlFor="api-key" className={LABEL}>
                  API Key
                </label>
                <input
                  id="api-key"
                  type="password"
                  required
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  placeholder="sk-..."
                  className={`${INPUT} font-mono text-xs`}
                />
                <p className="mt-1 text-2xs text-claude-muted">
                  加密保存在这台电脑上（macOS safeStorage）
                </p>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setView('list')}
                  className={BTN_SECONDARY}
                >
                  取消
                </button>
                <button type="submit" className={BTN_PRIMARY}>
                  保存
                </button>
              </div>
            </form>
          )}

          {view === 'add_token' && (
            <form onSubmit={handleImportTokens} className="space-y-4">
              <div className="flex gap-2.5 rounded-lg border border-claude-border bg-claude-bg/50 p-3.5 text-xs leading-relaxed text-claude-muted">
                <ClipboardPaste className="mt-0.5 h-4 w-4 shrink-0 text-claude-muted" />
                <p>
                  粘贴 <code className="font-mono text-claude-text">claude setup-token</code>{' '}
                  生成的令牌，或者 .env 文件里{' '}
                  <code className="font-mono text-claude-text">CLAUDE_CODE_OAUTH_TOKEN=…</code>{' '}
                  这样的行，一次可以贴好几个。每个令牌会变成一个单独的账号，直接用令牌运行，不用再登录。
                </p>
              </div>

              <div>
                <label htmlFor="token-label" className={LABEL}>
                  名称
                </label>
                <input
                  id="token-label"
                  type="text"
                  required
                  autoFocus
                  value={tokenLabel}
                  onChange={(e) => setTokenLabel(e.target.value)}
                  placeholder="例如：Max 副号"
                  className={INPUT}
                />
              </div>

              <div>
                <label htmlFor="token-text" className={LABEL}>
                  令牌
                </label>
                <textarea
                  id="token-text"
                  required
                  rows={4}
                  value={tokenText}
                  onChange={(e) => {
                    setTokenText(e.target.value)
                    setTokenError(null)
                  }}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={'sk-ant-oat01-…\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…'}
                  className={`${INPUT} resize-none font-mono text-xs [-webkit-text-security:disc]`}
                />
                {tokenText.trim() !== '' &&
                  (parsedTokens.length > 0 ? (
                    <ul className="mt-2 space-y-1" aria-label="认出的令牌">
                      {parsedTokens.map((t, i) => (
                        <li
                          key={`${i}_${t.token.slice(-4)}`}
                          className="flex items-center gap-2 text-2xs text-claude-muted"
                        >
                          <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          <span className="font-mono text-claude-text">
                            {maskSecret(t.token)}
                          </span>
                          <span>{t.mode === 'api_key' ? 'API Key' : 'Claude 登录令牌'}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-2xs text-amber-700 dark:text-amber-400">
                      没有认出令牌。令牌一般以 sk-ant- 开头。
                    </p>
                  ))}
                <p className="mt-1.5 text-2xs text-claude-muted">
                  加密保存在这台电脑上（macOS safeStorage）
                </p>
              </div>

              {tokenError && (
                <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                  {tokenError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setView('list')}
                  className={BTN_SECONDARY}
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={tokenBusy || !tokenLabel.trim() || parsedTokens.length === 0}
                  className={BTN_PRIMARY}
                >
                  {parsedTokens.length > 1 ? `导入 ${parsedTokens.length} 个` : '导入'}
                </button>
              </div>
            </form>
          )}
        </div>

        <div className="border-t border-claude-border bg-claude-bg/60 px-6 py-2.5 text-2xs text-claude-muted">
          {envOverview?.claude.found
            ? `Claude Code ${(envOverview.claude.version || '').replace(/\s*\(Claude Code\)\s*$/i, '')}${
                envOverview.claude.source === 'desktop_bundle'
                  ? '（使用 Claude.app 自带的）'
                  : ''
              }`
            : '没有找到 claude 命令，请先安装 Claude Code'}
        </div>
      </div>
    </div>
  )
}
