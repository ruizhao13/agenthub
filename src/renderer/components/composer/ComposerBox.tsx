import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  Folder,
  Gauge,
  Paperclip,
  Plus,
  Quote,
  Shield,
  ShieldCheck,
  ShieldOff,
  Square,
  X
} from 'lucide-react'
import type {
  AccountProfile,
  AgentVendor,
  EffortLevel,
  ImageAttachment,
  UiPermissionMode
} from '@shared/types'
import { DEFAULT_EFFORT } from '@shared/effort'
import { PERMISSION_MODE_LABELS } from '@shared/permissionMode'
import {
  INLINE_IMAGE_TYPES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_SAVED_FILE_BYTES
} from '@shared/attachments'
import {
  ALL_VENDORS,
  clampEffort,
  familyLimitedUntil,
  labelWithinVendor,
  modelFamily,
  modelFamilyLabel,
  splitGeminiModelId,
  VENDOR_LABEL,
  vendorModelLabel,
  vendorModelOptions,
  vendorOf
} from '@shared/vendors'

/** "12-03 02:03" for when a quota comes back. */
function resetLabel(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
import {
  useWorkbenchStore,
  type WorkbenchTab
} from '@renderer/store/useWorkbenchStore'
import { fileKindLabel, modelDisplayName, quotaSummary } from '@renderer/lib/format'
import { quotaTone } from '@renderer/components/accounts/QuotaPanels'

const MODEL_OPTIONS = [
  { value: 'fable', label: 'Fable 5.2', desc: '最强，适合最难、最长的任务' },
  { value: 'opus', label: 'Opus 5.5', desc: '日常主力' },
  { value: 'sonnet', label: 'Sonnet', desc: '更快，额度更省' },
  { value: 'haiku', label: 'Haiku', desc: '最快最省' }
]

function isSameModel(a: string | undefined, b: string): boolean {
  return modelDisplayName(a) === modelDisplayName(b)
}

const EFFORT_OPTIONS: Array<{ value: EffortLevel; label: string; desc: string }> = [
  { value: 'low', label: 'Low', desc: '最快最省额度，适合简单问答和小改动' },
  { value: 'medium', label: 'Medium', desc: '速度和质量平衡，Claude Code 自己的默认' },
  { value: 'high', label: 'High', desc: '想得更深，适合复杂任务' },
  { value: 'xhigh', label: 'Extra high', desc: '难题用，更慢、更费额度' },
  { value: 'max', label: 'Max', desc: '想得最深，最慢、最费额度' }
]

/** Codex's level above Max. */
const ULTRA_OPTION = {
  value: 'ultra' as EffortLevel,
  label: 'Ultra',
  desc: 'Codex 想得最深，还会自动分派子任务'
}

function effortLabel(effort: EffortLevel): string {
  if (effort === 'ultra') return ULTRA_OPTION.label
  return EFFORT_OPTIONS.find((o) => o.value === effort)?.label || effort
}

/** Gemini runs every tool without asking for now; Codex can also run read-only. */
function permissionOptionsFor(vendor: AgentVendor): typeof PERMISSION_OPTIONS {
  if (vendor === 'gemini') {
    return [
      {
        value: 'auto',
        label: 'Auto',
        desc: 'Gemini 会直接改文件、跑命令，不会先问你，也没有沙箱。只在你信任的项目里用。'
      }
    ]
  }
  if (vendor === 'codex') {
    return [
      { value: 'plan', label: 'Plan', desc: '只读：能看文件、跑只读命令，不改文件' },
      { value: 'auto', label: 'Auto', desc: '在项目目录里自动改文件、跑命令（可以联网）' }
    ]
  }
  return PERMISSION_OPTIONS
}

const PERMISSION_OPTIONS: Array<{
  value: UiPermissionMode
  label: string
  desc: string
}> = [
  { value: 'plan', label: 'Plan', desc: '只读分析和出方案，不改文件' },
  { value: 'ask', label: 'Ask', desc: '改文件、执行命令前都先问你' },
  {
    value: 'auto',
    label: 'Auto',
    desc: '和 Claude.app 的 Auto 一样：常规操作直接做，有风险的由安全检查拦下'
  },
  { value: 'bypass', label: 'Bypass', desc: '全部放行：不检查也不拦截，危险操作也直接执行' }
]

const MODE_PILL =
  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition'
/** Ask stops for every change, so it stands out; Bypass checks nothing, so it warns. */
const MODE_PILL_TONE: Record<UiPermissionMode, string> = {
  ask: 'border-amber-500/50 bg-amber-500/10 text-amber-700 hover:border-amber-500/80 dark:text-amber-300',
  auto: 'border-claude-border bg-claude-bg/80 text-claude-text/80 hover:border-claude-borderStrong hover:text-claude-text',
  plan: 'border-sky-500/50 bg-sky-500/10 text-sky-700 hover:border-sky-500/80 dark:text-sky-300',
  bypass: 'border-rose-500/50 bg-rose-500/10 text-rose-700 hover:border-rose-500/80 dark:text-rose-300'
}
const MODE_ICON: Record<UiPermissionMode, typeof Shield> = {
  ask: Shield,
  auto: ShieldCheck,
  plan: Shield,
  bypass: ShieldOff
}

/** A Codex account's fullest quota window, read in the background: 本周 12%. */
function quotaHint(a: AccountProfile): React.ReactNode {
  const summary = quotaSummary(a.quota)
  if (!summary) return null
  return (
    <span
      title="后台查到的额度用量（查询不花额度）"
      className={`text-2xs tabular-nums ${
        summary.usedPercent >= 70 ? quotaTone(summary.usedPercent).text : 'text-claude-muted'
      }`}
    >
      {summary.text}
    </span>
  )
}

function accountSubtitle(a: AccountProfile): string {
  if (a.kind === 'gemini_home' || a.kind === 'codex_home') {
    if (!a.loggedIn) return '未登录，去账号管理登录'
    return a.email || (a.kind === 'gemini_home' ? 'Google 账号' : 'ChatGPT 账号')
  }
  if (a.kind === 'api_endpoint') return `API · ${a.defaultModel || '自定义模型'}`
  if (a.kind === 'oauth_token') return a.tokenMode === 'api_key' ? '导入的 API Key' : '导入的令牌'
  if (a.email) return a.email
  return a.loggedIn ? '已登录' : '未登录，去账号管理登录'
}

/** A picture Claude takes inline (PNG, JPEG, GIF, WebP), read for sending; null for anything else. */
function readFileAsImageAttachment(file: File): Promise<ImageAttachment | null> {
  return new Promise((resolve) => {
    if (!INLINE_IMAGE_TYPES.includes(file.type as ImageAttachment['mediaType'])) {
      resolve(null)
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      const comma = result.indexOf(',')
      if (comma === -1) {
        resolve(null)
        return
      }
      resolve({
        id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || 'clipboard.png',
        mediaType: file.type as ImageAttachment['mediaType'],
        dataBase64: result.slice(comma + 1)
      })
    }
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

const PILL =
  'inline-flex items-center gap-1.5 rounded-full border border-claude-border bg-claude-bg/80 px-2.5 py-1 text-xs font-medium transition hover:border-claude-borderStrong'
const MENU =
  'absolute bottom-9 left-0 z-40 rounded-xl border border-claude-border bg-claude-surface p-1.5 shadow-xl'

export const ComposerBox: React.FC<{ tab: WorkbenchTab }> = ({ tab }) => {
  const accounts = useWorkbenchStore((s) => s.accounts)
  const vendorModels = useWorkbenchStore((s) => s.vendorModels)
  const updateTabDraft = useWorkbenchStore((s) => s.updateTabDraft)
  const switchTabAccount = useWorkbenchStore((s) => s.switchTabAccount)
  const setTabModel = useWorkbenchStore((s) => s.setTabModel)
  const setTabEffort = useWorkbenchStore((s) => s.setTabEffort)
  const setTabPermissionMode = useWorkbenchStore((s) => s.setTabPermissionMode)
  const removeQuoteFromTab = useWorkbenchStore((s) => s.removeQuoteFromTab)
  const setQuoteComment = useWorkbenchStore((s) => s.setQuoteComment)
  const addImageToTab = useWorkbenchStore((s) => s.addImageToTab)
  const removeImageFromTab = useWorkbenchStore((s) => s.removeImageFromTab)
  const addFilesToTab = useWorkbenchStore((s) => s.addFilesToTab)
  const removeFileFromTab = useWorkbenchStore((s) => s.removeFileFromTab)
  const sendTabPrompt = useWorkbenchStore((s) => s.sendTabPrompt)
  const interruptTabRun = useWorkbenchStore((s) => s.interruptTabRun)
  const setAccountModalOpen = useWorkbenchStore((s) => s.setAccountModalOpen)
  const autoRelay = useWorkbenchStore((s) => s.autoRelay)
  const setAutoRelay = useWorkbenchStore((s) => s.setAutoRelay)
  const setFocusedPaneTab = useWorkbenchStore((s) => s.setFocusedPaneTab)

  const [openMenu, setOpenMenu] = useState<
    'account' | 'model' | 'effort' | 'permission' | null
  >(null)
  const [isDragOver, setIsDragOver] = useState(false)
  const [attachNotice, setAttachNotice] = useState<string | null>(null)
  const attachNoticeTimer = useRef<number | null>(null)
  const controlsRef = useRef<HTMLDivElement | null>(null)

  useEffect(
    () => () => {
      if (attachNoticeTimer.current) window.clearTimeout(attachNoticeTimer.current)
    },
    []
  )
  const showAttachNotice = (text: string): void => {
    setAttachNotice(text)
    if (attachNoticeTimer.current) window.clearTimeout(attachNoticeTimer.current)
    attachNoticeTimer.current = window.setTimeout(() => setAttachNotice(null), 6000)
  }

  // Close an open menu when clicking anywhere else or pressing Escape.
  useEffect(() => {
    if (!openMenu) return
    const onDown = (e: MouseEvent): void => {
      if (!controlsRef.current?.contains(e.target as Node)) setOpenMenu(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpenMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [openMenu])

  const toggleMenu = (menu: 'account' | 'model' | 'effort' | 'permission'): void =>
    setOpenMenu((cur) => (cur === menu ? null : menu))

  const currentAccount =
    accounts.find((a) => a.id === tab.accountId) || accounts[0]
  const currentQuota = quotaSummary(currentAccount?.quota)
  const vendor = tab.vendor || 'claude'
  const vendorLabel = VENDOR_LABEL[vendor]
  // A chat stays with its vendor; only a new, empty chat may still pick another one
  const canChangeVendor = !tab.sessionId && tab.messages.length === 0
  const menuAccounts = canChangeVendor
    ? accounts
    : accounts.filter((a) => vendorOf(a) === vendor)
  const showVendorHeaders =
    canChangeVendor && new Set(accounts.map((a) => vendorOf(a))).size > 1

  const vendorModelList =
    vendor === 'claude' ? [] : vendorModelOptions(vendor, vendorModels, tab.accountId)
  /** For Gemini/Codex an account is out of quota only for one model family at a time. */
  const limitedUntil = (a: AccountProfile): number | null =>
    vendorOf(a) === 'claude'
      ? a.rateLimitedUntil && a.rateLimitedUntil > Date.now()
        ? a.rateLimitedUntil
        : null
      : familyLimitedUntil(a, vendorOf(a) as 'gemini' | 'codex', vendorOf(a) === vendor ? tab.model : '')
  const currentVendorModel =
    vendor === 'claude'
      ? null
      : vendorModelList.find(
          (m) =>
            m.value === (vendor === 'gemini' ? splitGeminiModelId(tab.model).base : tab.model)
        ) || null
  const modelLabel =
    vendor === 'claude'
      ? modelDisplayName(tab.model)
      : vendorModelLabel(vendor, tab.model, vendorModels, tab.accountId)
  // Gemini/Codex models accept only some levels; show what will actually be used
  const effortChoices =
    vendor === 'claude'
      ? EFFORT_OPTIONS
      : [...EFFORT_OPTIONS, ULTRA_OPTION].filter((o) =>
          (currentVendorModel?.efforts || []).includes(o.value)
        )
  const effectiveEffort =
    vendor === 'claude'
      ? tab.effort
      : clampEffort(tab.effort, currentVendorModel?.efforts || []) || tab.effort
  const showEffort = vendor === 'claude' || effortChoices.length > 0
  const permissionChoices = permissionOptionsFor(vendor)
  const effectivePermission = permissionChoices.some((p) => p.value === tab.permissionMode)
    ? tab.permissionMode
    : permissionChoices[permissionChoices.length - 1].value
  const ModeIcon = MODE_ICON[effectivePermission] || Shield
  // Gemini runs every tool without asking and without a sandbox, so it wears Bypass's red
  const modePillTone =
    vendor === 'gemini' ? MODE_PILL_TONE.bypass : MODE_PILL_TONE[effectivePermission]
  const isRunning =
    tab.status === 'running' ||
    tab.status === 'waiting_permission' ||
    tab.status === 'waiting_question'
  const canSend =
    tab.draftText.trim().length > 0 ||
    tab.quotes.length > 0 ||
    tab.images.length > 0 ||
    tab.files.length > 0

  /**
   * Dropped or pasted files, taken as Claude.app takes them: PNG/JPEG/GIF/WebP pictures inline,
   * any other file or folder by its path. Data with no file of its own (e.g. dragged from a web
   * page) is saved first and then attached by that path.
   */
  const attachFiles = async (list: File[]): Promise<void> => {
    const byPath: string[] = []
    for (const file of list) {
      const path = window.agentHub.getPathForFile(file)
      // Past 50 MB a picture on disk goes by its path, like any other file
      if (!path || file.size <= MAX_INLINE_IMAGE_BYTES) {
        const img = await readFileAsImageAttachment(file)
        if (img) {
          addImageToTab(tab.id, img)
          continue
        }
      }
      if (path) {
        byPath.push(path)
        continue
      }
      const label = file.name || '粘贴的内容'
      if (file.size > MAX_SAVED_FILE_BYTES) {
        showAttachNotice(`「${label}」超过 50 MB，没有附上`)
        continue
      }
      let data: Uint8Array
      try {
        data = new Uint8Array(await file.arrayBuffer())
      } catch {
        showAttachNotice(`读不到「${label}」，没有附上`)
        continue
      }
      const saved = await window.agentHub.savePastedFile(data, file.type, file.name)
      if (saved.file) addFilesToTab(tab.id, [saved.file])
      else showAttachNotice(saved.error || `「${label}」没能附上`)
    }
    if (byPath.length > 0) {
      const found = await window.agentHub.describePaths(byPath)
      if (found.length > 0) addFilesToTab(tab.id, found)
      if (found.length < byPath.length) showAttachNotice('有的文件已经不在原处，没有附上')
    }
  }

  const pickAttachments = async (): Promise<void> => {
    const picked = await window.agentHub.pickAttachments().catch(() => [])
    for (const p of picked) if (p.kind === 'image') addImageToTab(tab.id, p.image)
    const files = picked.flatMap((p) => (p.kind === 'file' ? [p.file] : []))
    if (files.length > 0) addFilesToTab(tab.id, files)
  }

  const handlePaste = async (
    e: React.ClipboardEvent<HTMLTextAreaElement>
  ): Promise<void> => {
    // Copied files (Finder) or pictures (screenshots); plain text pastes as usual
    const files = Array.from(e.clipboardData.files || [])
    if (files.length === 0) return
    e.preventDefault()
    await attachFiles(files)
  }

  const handleDrop = async (
    e: React.DragEvent<HTMLDivElement>
  ): Promise<void> => {
    setIsDragOver(false)
    const files = Array.from(e.dataTransfer.files || [])
    // Dragged text still lands in the message
    if (files.length === 0) return
    e.preventDefault()
    await attachFiles(files)
  }

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>
  ): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // While Claude works this goes to the running turn instead of stopping it
      sendTabPrompt(tab.id)
    } else if (e.key === 'Escape' && isRunning) {
      e.preventDefault()
      interruptTabRun(tab.id)
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-4 pt-1">
      <div
        onFocus={() => setFocusedPaneTab(tab.id)}
        onDragOver={(e) => {
          e.preventDefault()
          setIsDragOver(true)
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
        className={`relative rounded-2xl border bg-claude-surface shadow-sm transition ${
          isDragOver
            ? 'border-claude-accent ring-2 ring-claude-accent/25'
            : 'border-claude-border focus-within:border-claude-borderStrong'
        }`}
      >
        {/* Quoted snippets, each with its own comment (sent right after it) */}
        {tab.quotes.length > 0 && (
          <div className="flex flex-col gap-1.5 border-b border-claude-border/70 px-3.5 py-2">
            {tab.quotes.map((q) => (
              <div
                key={q.id}
                className="rounded-lg border border-claude-accent/30 bg-claude-accent/[0.08] px-2.5 py-1.5 text-xs text-claude-text"
              >
                <div className="flex items-center gap-1.5" title={q.text}>
                  <Quote className="h-3 w-3 shrink-0 text-claude-accent" />
                  <span className="max-w-[160px] shrink-0 truncate font-medium">
                    {q.sourceLabel}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-claude-muted">
                    {q.text.replace(/\s+/g, ' ')}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeQuoteFromTab(tab.id, q.id)}
                    aria-label="移除引用"
                    className="ml-0.5 shrink-0 rounded p-0.5 text-claude-muted hover:bg-claude-text/10 hover:text-claude-text"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
                <textarea
                  data-quote-comment={q.id}
                  rows={1}
                  value={q.comment || ''}
                  onChange={(e) => setQuoteComment(tab.id, q.id, e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="对这段说点什么（可选）"
                  aria-label={`对「${q.sourceLabel}」这段的留言`}
                  className="mt-1 block max-h-40 w-full resize-none bg-transparent pl-[18px] text-[13px] leading-relaxed text-claude-text [field-sizing:content] placeholder:text-claude-faint focus:outline-none"
                />
              </div>
            ))}
          </div>
        )}

        {/* Attachments: pictures go inline, files and folders by their path */}
        {(tab.images.length > 0 || tab.files.length > 0 || attachNotice) && (
          <div className="flex flex-wrap items-center gap-2 border-b border-claude-border/70 px-3.5 py-2.5">
            {tab.images.map((img) => (
              <div
                key={img.id}
                className="group relative h-14 w-14 overflow-hidden rounded-lg border border-claude-border bg-claude-elevated"
              >
                <img
                  src={`data:${img.mediaType};base64,${img.dataBase64}`}
                  alt={img.name}
                  className="h-full w-full object-cover"
                />
                <button
                  type="button"
                  onClick={() => removeImageFromTab(tab.id, img.id)}
                  aria-label="移除图片"
                  className="absolute right-1 top-1 rounded-full bg-black/70 p-0.5 text-white opacity-0 transition focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            {tab.files.map((f) => (
              <div
                key={f.id}
                title={f.path}
                className="group relative flex h-14 max-w-[240px] items-center gap-2.5 rounded-lg border border-claude-border bg-claude-elevated py-2 pl-2 pr-7"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-claude-surface text-claude-muted ring-1 ring-claude-border">
                  {f.isDirectory ? <Folder className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-claude-text">{f.name}</div>
                  <div className="truncate text-2xs text-claude-muted">{fileKindLabel(f)}</div>
                </div>
                <button
                  type="button"
                  onClick={() => removeFileFromTab(tab.id, f.id)}
                  aria-label={`移除「${f.name}」`}
                  className="absolute right-1 top-1 rounded-full bg-black/70 p-0.5 text-white opacity-0 transition focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            {attachNotice && (
              <span role="status" className="text-xs text-red-600 dark:text-red-400">
                {attachNotice}
              </span>
            )}
          </div>
        )}

        <textarea
          data-composer-tab={tab.id}
          rows={Math.min(7, Math.max(2, tab.draftText.split('\n').length))}
          value={tab.draftText}
          onChange={(e) => updateTabDraft(tab.id, e.target.value)}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          placeholder={
            isRunning
              ? `${vendorLabel} 还在干活，现在发的消息它下一步就能看到…`
              : tab.sessionId
                ? `回复 ${vendorLabel}…`
                : `想让 ${vendorLabel} 做什么？`
          }
          aria-label="消息"
          className="w-full resize-none bg-transparent px-4 pb-2 pt-3.5 text-[15px] leading-relaxed text-claude-text placeholder:text-claude-faint focus:outline-none"
        />

        {/* Account / model / effort / permission controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
          <div ref={controlsRef} className="flex flex-wrap items-center gap-1.5">
            {/* Account */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleMenu('account')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'account'}
                title={
                  currentQuota
                    ? `切换账号（这个号${currentQuota.label}已用 ${currentQuota.usedPercent}%）`
                    : '切换账号'
                }
                className={`${PILL} text-claude-text`}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{
                    backgroundColor: currentAccount?.color || 'rgb(var(--accent))'
                  }}
                />
                <span className="max-w-[130px] truncate">
                  {currentAccount?.label || '选择账号'}
                </span>
                {/* The current account's fullest window, as last read */}
                {currentQuota && (
                  <span
                    className={`text-2xs tabular-nums ${
                      currentQuota.usedPercent >= 70
                        ? quotaTone(currentQuota.usedPercent).text
                        : 'text-claude-muted'
                    }`}
                  >
                    {currentQuota.text}
                  </span>
                )}
                <ChevronDown className="h-3 w-3 text-claude-muted" />
              </button>

              {openMenu === 'account' && (
                <div role="menu" className={`${MENU} w-72`}>
                  <div className="px-2.5 pb-1 pt-1">
                    <div className="text-xs font-medium text-claude-text">
                      切换账号
                    </div>
                    <div className="text-2xs text-claude-muted">
                      {canChangeVendor
                        ? '新对话可以选 Claude、Gemini 或 Codex；发出第一条消息后就固定了'
                        : `这个会话会换成另一个 ${vendorLabel} 账号接着运行`}
                    </div>
                  </div>
                  <div className="max-h-64 overflow-y-auto">
                    {ALL_VENDORS.map((v) => {
                      // Grouped by vendor in a fixed order, whatever order the accounts came in
                      const group = menuAccounts.filter((a) => vendorOf(a) === v)
                      if (group.length === 0) return null
                      return (
                        <React.Fragment key={v}>
                          {showVendorHeaders && (
                            <div className="px-2.5 pb-0.5 pt-2 text-2xs font-semibold uppercase tracking-wide text-claude-faint">
                              {VENDOR_LABEL[v]}
                            </div>
                          )}
                          {group.map((a) => {
                            const active = a.id === tab.accountId
                            const limited = Boolean(limitedUntil(a))
                            return (
                              <button
                                key={a.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={active}
                                onClick={() => {
                                  switchTabAccount(tab.id, a.id)
                                  setOpenMenu(null)
                                }}
                                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition ${
                                  active ? 'bg-claude-accent/10' : 'hover:bg-claude-elevated'
                                }`}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: a.color }}
                                  />
                                  <div className="min-w-0">
                                    <div className="truncate font-medium text-claude-text">
                                      {/* The group header, or the chat's own vendor, already names it */}
                                      {labelWithinVendor(a)}
                                    </div>
                                    <div className="truncate text-2xs text-claude-muted">
                                      {accountSubtitle(a)}
                                    </div>
                                  </div>
                                </div>
                                <div className="ml-2 flex shrink-0 items-center gap-1">
                                  {!limited && quotaHint(a)}
                                  {limited && (
                                    <span className="rounded-md bg-rose-500/15 px-1.5 py-0.5 text-2xs text-rose-600 dark:text-rose-400">
                                      限流中
                                    </span>
                                  )}
                                  {active && <Check className="h-3.5 w-3.5 text-claude-accent" />}
                                </div>
                              </button>
                            )
                          })}
                        </React.Fragment>
                      )
                    })}
                    {menuAccounts.length === 0 && (
                      <div className="px-2.5 py-2 text-2xs text-claude-muted">
                        还没有 {vendorLabel} 账号，去「管理账号」里添加
                      </div>
                    )}
                  </div>
                  <div className="mt-1 border-t border-claude-border pt-1">
                    <label className="flex w-full cursor-pointer items-start justify-between gap-3 rounded-lg px-2.5 py-1.5 text-xs text-claude-text hover:bg-claude-elevated">
                      <span>
                        额度用完时自动换号继续
                        <span className="block text-2xs text-claude-muted">
                          不会自动换到按量计费的 API
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        checked={autoRelay}
                        onChange={(e) => setAutoRelay(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-claude-accent"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null)
                        setAccountModalOpen(true)
                      }}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-claude-text hover:bg-claude-elevated"
                    >
                      <Plus className="h-3.5 w-3.5 text-claude-muted" />
                      管理账号
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Model */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleMenu('model')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'model'}
                title="选择模型"
                className={`${PILL} text-claude-text/80 hover:text-claude-text`}
              >
                <span className="max-w-[160px] truncate">{modelLabel}</span>
                <ChevronDown className="h-3 w-3 text-claude-muted" />
              </button>

              {openMenu === 'model' && vendor !== 'claude' && (
                <div role="menu" className={`${MENU} max-h-80 w-72 overflow-y-auto`}>
                  {vendorModelList.length === 0 && (
                    <div className="px-2.5 py-2 text-2xs text-claude-muted">
                      还没读到 {vendorLabel} 的模型列表，先登录一个 {vendorLabel} 账号
                    </div>
                  )}
                  {vendorModelList.map((m) => {
                    const active = currentVendorModel?.value === m.value
                    // Out of quota on this account (per model family); still selectable
                    const usedUpUntil = familyLimitedUntil(currentAccount, vendor, m.value)
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          setTabModel(tab.id, m.value)
                          setOpenMenu(null)
                        }}
                        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-claude-elevated ${
                          usedUpUntil ? 'text-claude-muted' : 'text-claude-text'
                        }`}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="font-medium">{m.label}</span>
                          {usedUpUntil ? (
                            <span className="text-2xs text-rose-600 dark:text-rose-400">
                              这个账号的{modelFamilyLabel(modelFamily(vendor, m.value))}额度用完了，
                              {resetLabel(usedUpUntil)} 恢复
                            </span>
                          ) : (
                            m.desc && (
                              <span className="line-clamp-2 text-2xs text-claude-muted">
                                {m.desc}
                              </span>
                            )
                          )}
                        </span>
                        {active && (
                          <Check className="ml-2 h-3.5 w-3.5 shrink-0 text-claude-accent" />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {openMenu === 'model' && vendor === 'claude' && (
                <div role="menu" className={`${MENU} w-60`}>
                  {MODEL_OPTIONS.map((m) => {
                    const active = isSameModel(tab.model, m.value)
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          setTabModel(tab.id, m.value)
                          setOpenMenu(null)
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-claude-text hover:bg-claude-elevated"
                      >
                        <span className="flex flex-col">
                          <span className="font-medium">{m.label}</span>
                          <span className="text-2xs text-claude-muted">
                            {m.desc}
                          </span>
                        </span>
                        {active && (
                          <Check className="h-3.5 w-3.5 text-claude-accent" />
                        )}
                      </button>
                    )
                  })}
                  {currentAccount?.defaultModel &&
                    !MODEL_OPTIONS.some(
                      (m) => m.value === currentAccount.defaultModel
                    ) && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={tab.model === currentAccount.defaultModel}
                        onClick={() => {
                          setTabModel(tab.id, currentAccount.defaultModel!)
                          setOpenMenu(null)
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-claude-text hover:bg-claude-elevated"
                      >
                        <span className="flex flex-col">
                          <span className="font-medium">
                            {currentAccount.defaultModel}
                          </span>
                          <span className="text-2xs text-claude-muted">
                            这个 API 账号的默认模型
                          </span>
                        </span>
                        {tab.model === currentAccount.defaultModel && (
                          <Check className="h-3.5 w-3.5 text-claude-accent" />
                        )}
                      </button>
                    )}
                </div>
              )}
            </div>

            {/* Effort */}
            {showEffort && (
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleMenu('effort')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'effort'}
                title="思考强度（effort）"
                className={`${PILL} text-claude-text/80 hover:text-claude-text`}
              >
                <Gauge className="h-3 w-3 text-claude-muted" />
                <span>{effortLabel(effectiveEffort)}</span>
                <ChevronDown className="h-3 w-3 text-claude-muted" />
              </button>

              {openMenu === 'effort' && (
                <div role="menu" className={`${MENU} w-64`}>
                  <div className="px-2.5 pb-1 pt-1">
                    <div className="text-xs font-medium text-claude-text">
                      思考强度（effort）
                    </div>
                    <div className="text-2xs text-claude-muted">
                      越高想得越深，也越慢、越费额度。从下一条消息开始生效
                    </div>
                  </div>
                  {effortChoices.map((o) => {
                    const active = effectiveEffort === o.value
                    return (
                      <button
                        key={o.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          setTabEffort(tab.id, o.value)
                          setOpenMenu(null)
                        }}
                        className="flex w-full items-start justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-claude-elevated"
                      >
                        <div>
                          <div className="text-xs font-medium text-claude-text">
                            {o.label}
                            {vendor === 'claude' && o.value === DEFAULT_EFFORT && (
                              <span className="ml-1.5 text-2xs font-normal text-claude-muted">
                                默认
                              </span>
                            )}
                          </div>
                          <div className="text-2xs text-claude-muted">{o.desc}</div>
                        </div>
                        {active && (
                          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-claude-accent" />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            )}

            {/* Permission mode */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleMenu('permission')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'permission'}
                title={`权限模式：${
                  permissionChoices.find((p) => p.value === effectivePermission)?.desc || ''
                }`}
                className={`${MODE_PILL} ${modePillTone}`}
              >
                <ModeIcon className="h-3 w-3 opacity-80" />
                <span>{PERMISSION_MODE_LABELS[effectivePermission]}</span>
                {vendor === 'gemini' && <span className="text-2xs font-normal">无沙箱</span>}
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>

              {openMenu === 'permission' && (
                <div role="menu" className={`${MENU} w-72`}>
                  {permissionChoices.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={effectivePermission === p.value}
                      onClick={() => {
                        setTabPermissionMode(tab.id, p.value)
                        setOpenMenu(null)
                      }}
                      className="flex w-full items-start justify-between rounded-lg px-2.5 py-2 text-left hover:bg-claude-elevated"
                    >
                      <div>
                        <div className="text-xs font-semibold text-claude-text">
                          {p.label}
                        </div>
                        <div className="text-2xs text-claude-muted">{p.desc}</div>
                      </div>
                      {effectivePermission === p.value && (
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-claude-accent" />
                      )}
                    </button>
                  ))}
                  {vendor === 'claude' && (
                    <p className="mt-1 border-t border-claude-border px-2.5 pb-1 pt-2 text-2xs text-claude-muted">
                      每个会话记住自己的模式；新会话沿用你最后选的（Plan 除外）。
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Attach files, folders or pictures (they can also be dropped or pasted) */}
            <button
              type="button"
              onClick={pickAttachments}
              title="添加文件、文件夹或图片（也可以直接拖进来或粘贴）"
              aria-label="添加附件"
              className="rounded-full p-1.5 text-claude-muted transition hover:bg-claude-elevated hover:text-claude-text"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Send / stop: while Claude works, stop stays and a typed message can still be sent */}
          <div className="flex items-center gap-1.5">
            {isRunning && (
              <button
                type="button"
                onClick={() => interruptTabRun(tab.id)}
                title="停止（Esc）"
                aria-label="停止"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-claude-text text-claude-bg transition hover:opacity-85"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            )}
            {(!isRunning || canSend) && (
              <button
                type="button"
                onClick={() => sendTabPrompt(tab.id)}
                disabled={!canSend}
                title={isRunning ? `发送（Enter）：${vendorLabel} 下一步就能看到，不会打断它` : '发送（Enter）'}
                aria-label="发送"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-claude-accent text-white shadow-sm transition hover:bg-claude-accentHover disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
