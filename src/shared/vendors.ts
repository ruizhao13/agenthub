import type {
  AgentVendor,
  EffortLevel,
  VendorModelCatalog,
  VendorModelOption
} from './types'

export const VENDOR_LABEL: Record<AgentVendor, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  codex: 'Codex'
}

/** The order vendors appear in wherever accounts are grouped. */
export const ALL_VENDORS: readonly AgentVendor[] = ['claude', 'gemini', 'codex']

/** Accounts and sessions made before Gemini/Codex support carry no vendor: they are Claude. */
export function vendorOf(item?: { vendor?: AgentVendor } | null): AgentVendor {
  return item?.vendor || 'claude'
}

/**
 * An account's name without its vendor in front, for lists already grouped by vendor:
 * "Gemini · alice" → "alice", "Codex（本机登录）" → "本机登录". Claude names are
 * kept as they are, and so is a name that is only the vendor.
 */
export function labelWithinVendor(acct: { label: string; vendor?: AgentVendor }): string {
  const vendor = vendorOf(acct)
  const label = acct.label.trim()
  if (vendor === 'claude') return label
  const name = VENDOR_LABEL[vendor]
  if (!label.startsWith(name)) return label
  const rest = label.slice(name.length).trim()
  const m = rest.match(/^[·:：]\s*(.+)$/) || rest.match(/^[（(]\s*(.+?)\s*[）)]$/)
  return m ? m[1].trim() : label
}

/** Every effort level, lowest first, including Codex's `ultra`. */
export const ALL_EFFORTS: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
]

const effortRank = (e: EffortLevel): number => ALL_EFFORTS.indexOf(e)

/**
 * The supported level closest to the one asked for: the highest one not above it, or the
 * lowest one when every supported level is above it. Null when the model has no levels.
 */
export function clampEffort(
  wanted: EffortLevel,
  supported: readonly EffortLevel[]
): EffortLevel | null {
  if (supported.length === 0) return null
  const sorted = [...supported].sort((a, b) => effortRank(a) - effortRank(b))
  let pick = sorted[0]
  for (const level of sorted) {
    if (effortRank(level) <= effortRank(wanted)) pick = level
  }
  return pick
}

const EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/

/** `gemini-4-neon-xhigh` -> model `gemini-4-neon`, effort `xhigh`. */
export function splitGeminiModelId(id: string): {
  base: string
  effort: EffortLevel | null
} {
  const m = id.match(EFFORT_SUFFIX)
  return m ? { base: m[1], effort: m[2] as EffortLevel } : { base: id, effort: null }
}

/** The id agy expects: the model plus the supported effort closest to the one asked for. */
export function geminiModelId(
  base: string,
  effort: EffortLevel,
  supported: readonly EffortLevel[]
): string {
  const level = clampEffort(effort, supported)
  return level ? `${base}-${level}` : base
}

/**
 * Turns `agy models` output (`<id>\t<label>` per line, one line per model and effort) into
 * one option per model, keeping agy's order.
 */
export function parseAgyModelList(text: string): VendorModelOption[] {
  const byBase = new Map<string, VendorModelOption>()
  for (const raw of text.split('\n')) {
    const [id, label] = raw.split('\t').map((s) => s?.trim())
    if (!id || !/^[a-z0-9][a-z0-9.\-]*$/i.test(id)) continue
    const { base, effort } = splitGeminiModelId(id)
    let option = byBase.get(base)
    if (!option) {
      const viaGemini = !base.startsWith('gemini')
      option = {
        value: base,
        label: (label || base).replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, ''),
        efforts: [],
        ...(viaGemini ? { viaGemini: true, desc: '用 Gemini 订阅的额度' } : {})
      }
      byBase.set(base, option)
    }
    if (effort && !option.efforts.includes(effort)) option.efforts.push(effort)
  }
  for (const option of byBase.values()) {
    option.efforts.sort((a, b) => effortRank(a) - effortRank(b))
  }
  return [...byBase.values()]
}

/** The models `agy models` lists on the top Gemini plan; used until agy answers for an account. */
export const GEMINI_FALLBACK_MODELS: VendorModelOption[] = parseAgyModelList(
  [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
    'gemini-4-argon-high\tGemini 4 Argon (High)',
    'gemini-4-argon-low\tGemini 4 Argon (Low)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
    'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
    'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)'
  ].join('\n')
)

export const GEMINI_DEFAULT_MODEL = 'gemini-4-neon'

type ExternalVendor = Exclude<AgentVendor, 'claude'>

/** A model id without the effort part agy puts in Gemini ids. */
export function modelBase(vendor: ExternalVendor, model: string): string {
  return vendor === 'gemini' ? splitGeminiModelId(model || '').base : model || ''
}

/**
 * What this account can use. Accounts differ (one Gemini account may lack Gemini 4 Neon), so
 * an account's own list wins; the vendor-wide list is only a stand-in until it is known.
 */
export function vendorModelOptions(
  vendor: ExternalVendor,
  catalog: VendorModelCatalog | null,
  accountId?: string | null
): VendorModelOption[] {
  const own = accountId ? catalog?.byAccount?.[accountId] : undefined
  if (own && own.length > 0) return own
  if (vendor === 'gemini') return GEMINI_FALLBACK_MODELS
  return catalog?.codex || []
}

/** The model a new chat on this account starts with: one the account actually has. */
export function defaultVendorModel(
  vendor: ExternalVendor,
  catalog: VendorModelCatalog | null,
  accountId?: string | null
): string {
  const list = vendorModelOptions(vendor, catalog, accountId)
  const preferred = vendor === 'gemini' ? GEMINI_DEFAULT_MODEL : catalog?.codexDefaultModel
  return (
    list.find((m) => m.value === preferred)?.value ||
    list[0]?.value ||
    (vendor === 'gemini' ? GEMINI_DEFAULT_MODEL : catalog?.codexDefaultModel || '')
  )
}

/** A readable name for a Gemini or Codex model id (with or without its effort suffix). */
export function vendorModelLabel(
  vendor: ExternalVendor,
  model: string,
  catalog: VendorModelCatalog | null,
  accountId?: string | null
): string {
  const base = modelBase(vendor, model)
  const lists = [
    vendorModelOptions(vendor, catalog, accountId),
    ...Object.values(catalog?.byAccount || {}),
    vendor === 'gemini' ? GEMINI_FALLBACK_MODELS : catalog?.codex || []
  ]
  for (const list of lists) {
    const hit = list.find((m) => m.value === base)
    if (hit) return hit.label
  }
  return model || VENDOR_LABEL[vendor]
}

/**
 * The quota pool a model draws from within one account. agy counts Gemini, Claude and other
 * makers' models separately (one can be used up while another still works); Codex has one.
 */
export function modelFamily(vendor: ExternalVendor, model: string): string {
  if (vendor === 'codex') return 'codex'
  return modelBase(vendor, model).split('-')[0] || 'gemini'
}

export function modelFamilyLabel(family: string): string {
  if (family === 'gemini') return 'Gemini 模型'
  if (family === 'claude') return 'Claude 模型'
  if (family === 'gpt') return 'GPT 模型'
  if (family === 'codex') return 'Codex'
  return `${family} 模型`
}

/** When this model's quota on this account comes back, if it is used up now. */
export function familyLimitedUntil(
  account: { rateLimitedFamilies?: Record<string, number> } | null | undefined,
  vendor: ExternalVendor,
  model: string,
  now = Date.now()
): number | null {
  const until = account?.rateLimitedFamilies?.[modelFamily(vendor, model)]
  return until && until > now ? until : null
}

/** Words that tell models apart, without version numbers: `claude-opus-5-5` -> claude, opus. */
function modelWords(base: string): string[] {
  return base
    .toLowerCase()
    .split('-')
    .filter((w) => w && !/^\d/.test(w))
}

/**
 * The model in `options` most like `wanted`, for when an account does not have it: the same
 * model, else the same maker and line (e.g. another Claude Opus), else the same maker (the
 * account's default first), else the account's default.
 */
export function closestModel(
  vendor: ExternalVendor,
  wanted: string,
  options: VendorModelOption[],
  preferred?: string
): VendorModelOption | null {
  if (options.length === 0) return null
  const base = modelBase(vendor, wanted)
  const exact = options.find((m) => m.value === base)
  if (exact) return exact
  const words = modelWords(base)
  const maker = words[0]
  let best: VendorModelOption | null = null
  let bestScore = -Infinity
  for (const option of options) {
    const other = modelWords(option.value)
    let score = 0
    if (maker && other[0] === maker) {
      score += 10
      score += 3 * other.slice(1).filter((w) => words.includes(w)).length
      score -= 0.1 * other.slice(1).filter((w) => !words.includes(w)).length
    }
    if (option.value === preferred) score += 1
    if (score > bestScore) {
      best = option
      bestScore = score
    }
  }
  if (bestScore < 10) {
    // Nothing from the same maker: the account's default
    return options.find((m) => m.value === preferred) || options[0]
  }
  return best
}
