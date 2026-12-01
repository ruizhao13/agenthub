import { execFile, spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'fs'
import { basename, join } from 'path'
import type { AccountQuota, QuotaWindow } from '@shared/types'
import type { VendorAccountsManager } from './vendorAccounts'

/**
 * Background quota checks for Codex accounts, through `codex app-server`: reading the quota
 * costs none of it, and the same check keeps each login alive. Codex renews a login only
 * when it is used, so an account left alone for long enough would need signing in again;
 * the check asks codex to renew a login that is about to run out.
 *
 * The first codex start in an account's folder indexes the shared history (a minute or more
 * with a big history). Stopping it half-way leaves the index marked unfinished, and every
 * later start then fails after waiting for it. So a check is never stopped while codex
 * starts, a turn waits for its account's check, and an index left unfinished by an earlier
 * stop is moved aside (never deleted) and built again.
 */

/** Ask every account this often while the app runs. */
const CHECK_EVERY_MS = 30 * 60_000
/** The first round waits until the app has settled after starting. */
const FIRST_CHECK_DELAY_MS = 20_000
/** A turn moves its account's numbers: read them again a little after it ends. */
const AFTER_TURN_DELAY_MS = 30_000
/** A login whose access token runs out within this long is renewed by the check. */
const RENEW_WITHIN_MS = 2 * 86_400_000
/** Without an expiry to go by, a login last renewed this long ago is renewed. */
const RENEW_AFTER_MS = 7 * 86_400_000
/** codex answers its first call only once the history is indexed. */
const START_TIMEOUT_MS = 20 * 60_000
const CALL_TIMEOUT_MS = 90_000
/** After the last answer codex is asked to quit; only if it doesn't is it stopped. */
const QUIT_GRACE_MS = 30_000

export const CODEX_PREPARING_NOTE =
  '这个 Codex 号第一次用，codex 要先整理一遍历史对话（大约一分钟），整理完就开始。'

interface IndexState {
  status: 'complete' | 'running' | 'missing' | 'unknown'
  dbPath: string | null
}

interface QueryResult {
  ok: boolean
  windows: QuotaWindow[]
  plan: string | null
  limitReached: boolean
  error?: string
}

const firstExisting = (paths: string[], fallback: string): string =>
  paths.find((p) => existsSync(p)) || fallback

const SQLITE = firstExisting(['/usr/bin/sqlite3'], 'sqlite3')
const LSOF = firstExisting(['/usr/sbin/lsof'], 'lsof')

function runTool(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout || '') })
    })
  })
}

/** codex keeps one state database per folder (`state_5.sqlite` in 0.171); the highest number is the one in use. */
function stateDbPath(home: string): string | null {
  let best: { n: number; name: string } | null = null
  try {
    for (const name of readdirSync(home)) {
      const m = /^state_(\d+)\.sqlite$/.exec(name)
      if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), name }
    }
  } catch {
    return null
  }
  return best ? join(home, best.name) : null
}

async function readIndexState(home: string): Promise<IndexState> {
  const dbPath = stateDbPath(home)
  if (!dbPath) return { status: 'missing', dbPath: null }
  const r = await runTool(SQLITE, ['-readonly', dbPath, 'select status from backfill_state limit 1;'])
  // No sqlite3, or a database this code doesn't know: leave things to codex
  if (!r.ok) return { status: 'unknown', dbPath }
  const status = r.stdout.trim()
  if (status === 'complete' || status === 'running') return { status, dbPath }
  return { status: status ? 'unknown' : 'missing', dbPath }
}

/** Whether a process has the file open (`lsof` prints nothing when none has). */
async function inUse(path: string): Promise<boolean> {
  const r = await runTool(LSOF, ['-t', '--', path])
  return r.stdout.trim().length > 0
}

function localStamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Moves an unfinished index (and its -wal/-shm files) into a folder of its own; codex then builds a new one. */
function moveIndexAside(dbPath: string, root: string, accountId: string): string {
  const dest = join(root, `stuck-state-db-${accountId}-${localStamp()}`)
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  for (const suffix of ['', '-wal', '-shm']) {
    const from = dbPath + suffix
    if (existsSync(from)) renameSync(from, join(dest, basename(from)))
  }
  return dest
}

/** When the login's access token runs out and when codex last renewed it. No token leaves this function. */
function loginTimes(home: string): { expiresAt: number | null; lastRefresh: string | null } {
  try {
    const doc = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
    const access = doc?.tokens?.access_token
    let expiresAt: number | null = null
    if (typeof access === 'string') {
      const claims = JSON.parse(Buffer.from(access.split('.')[1] || '', 'base64url').toString('utf8'))
      if (typeof claims?.exp === 'number') expiresAt = claims.exp * 1000
    }
    return { expiresAt, lastRefresh: typeof doc?.last_refresh === 'string' ? doc.last_refresh : null }
  } catch {
    return { expiresAt: null, lastRefresh: null }
  }
}

function shouldRenew(t: { expiresAt: number | null; lastRefresh: string | null }, now = Date.now()): boolean {
  if (t.expiresAt !== null) return t.expiresAt - now < RENEW_WITHIN_MS
  const last = t.lastRefresh ? Date.parse(t.lastRefresh) : NaN
  return Number.isFinite(last) && now - last > RENEW_AFTER_MS
}

function windowsOf(snapshot: any): QuotaWindow[] {
  return [snapshot?.primary, snapshot?.secondary]
    .filter((w) => w && typeof w.usedPercent === 'number')
    .map((w) => ({
      usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
      windowMinutes: typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null,
      resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : null
    }))
    .sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity))
}

/** Newline-delimited JSON-RPC with one `codex app-server`. */
class AppServer {
  private buf = ''
  private stderr = ''
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private exited = false
  private exitWaiters: Array<() => void> = []

  constructor(private readonly child: ChildProcess) {
    child.stdin?.on('error', () => {})
    child.stdout?.on('data', (d: Buffer) => this.onData(String(d)))
    child.stderr?.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + String(d)).slice(-4000)
    })
    const onExit = (why: string): void => {
      if (this.exited) return
      this.exited = true
      for (const p of this.pending.values()) p.reject(new Error(why))
      this.pending.clear()
      for (const w of this.exitWaiters) w()
    }
    child.on('error', (err) => onExit(err.message))
    child.on('close', (code) => onExit(this.lastError() || `codex app-server 退出了（退出码 ${code ?? '无'}）`))
  }

  lastError(): string {
    return this.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n')
  }

  private onData(text: string): void {
    this.buf += text
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      // Notifications and requests from codex carry a method; only answers are waited for
      if (msg?.method || typeof msg?.id !== 'number') continue
      const p = this.pending.get(msg.id)
      if (!p) continue
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else p.resolve(msg.result)
    }
  }

  call(method: string, params: unknown, timeoutMs: number): Promise<any> {
    if (this.exited) return Promise.reject(new Error(this.lastError() || 'codex app-server 已经退出'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`codex 没有回应（${method}）`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        }
      })
      this.child.stdin?.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }

  notify(method: string): void {
    if (!this.exited) this.child.stdin?.write(JSON.stringify({ method }) + '\n')
  }

  /**
   * Asks codex to quit by closing its input. `mayStop`: once it has answered (the history is
   * indexed by then) it is stopped if it doesn't quit; before that it is left to finish on its own.
   */
  quit(mayStop: boolean): Promise<void> {
    this.child.stdin?.end()
    if (this.exited) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (mayStop && !this.exited) this.child.kill('SIGTERM')
        resolve()
      }, QUIT_GRACE_MS)
      timer.unref?.()
      this.exitWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/** One account's plan and quota windows; `renew` asks codex to renew the login first. */
export async function queryCodexQuota(o: {
  binary: string
  env: Record<string, string>
  extraArgs: string[]
  renew: boolean
}): Promise<QueryResult> {
  const child = spawn(o.binary, ['app-server', ...o.extraArgs], {
    env: o.env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const server = new AppServer(child)
  let started = false
  try {
    await server.call(
      'initialize',
      { clientInfo: { name: 'agenthub', title: 'AgentHub', version: '1' }, capabilities: null },
      START_TIMEOUT_MS
    )
    started = true
    server.notify('initialized')
    const read = await server.call('account/read', { refreshToken: o.renew }, CALL_TIMEOUT_MS)
    if (!read?.account) {
      return { ok: false, windows: [], plan: null, limitReached: false, error: '这个号没有登录，请重新登录' }
    }
    const res = await server.call(
      'account/rateLimits/read',
      { excludeResetCreditDetails: true },
      CALL_TIMEOUT_MS
    )
    const snapshot = res?.rateLimits
    return {
      ok: true,
      windows: windowsOf(snapshot),
      plan: snapshot?.planType || read.account.planType || null,
      limitReached: Boolean(snapshot?.rateLimitReachedType) || res?.ordinaryUsageAllowed === false
    }
  } catch (err) {
    return {
      ok: false,
      windows: [],
      plan: null,
      limitReached: false,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    await server.quit(started)
  }
}

export class CodexQuotaService {
  private queue: Array<{ id: string; evenIfBusy: boolean }> = []
  private waiters = new Map<string, Array<() => void>>()
  private checking: string | null = null
  private pumping = false
  private afterTurnTimers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly accounts: VendorAccountsManager,
    /** A turn is running on this account: its check waits for the next round. */
    private readonly isBusy: (accountId: string) => boolean,
    private readonly onChanged: () => void,
    /** Where an unfinished history index is moved to. */
    private readonly setAsideDir: string
  ) {}

  start(): void {
    setTimeout(() => this.checkAll(), FIRST_CHECK_DELAY_MS).unref?.()
    setInterval(() => this.checkAll(), CHECK_EVERY_MS).unref?.()
  }

  checkAll(): void {
    for (const t of this.accounts.codexQuotaTargets()) void this.check(t.id)
  }

  /** Queues a check of one account; resolves once it has run (or was skipped for a running turn). */
  check(id: string, opts: { first?: boolean; evenIfBusy?: boolean } = {}): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.waiters.set(id, [...(this.waiters.get(id) || []), resolve])
    })
    const queued = this.queue.find((q) => q.id === id)
    if (queued) {
      queued.evenIfBusy ||= Boolean(opts.evenIfBusy)
      if (opts.first) this.queue = [queued, ...this.queue.filter((q) => q !== queued)]
    } else {
      const item = { id, evenIfBusy: Boolean(opts.evenIfBusy) }
      if (opts.first) this.queue.unshift(item)
      else this.queue.push(item)
    }
    void this.pump()
    return done
  }

  afterTurn(id: string): void {
    const old = this.afterTurnTimers.get(id)
    if (old) clearTimeout(old)
    const timer = setTimeout(() => {
      this.afterTurnTimers.delete(id)
      void this.check(id)
    }, AFTER_TURN_DELAY_MS)
    timer.unref?.()
    this.afterTurnTimers.set(id, timer)
  }

  /**
   * Before a Codex turn: waits for a check running on this account, and when the account's
   * history was never indexed, indexes it first in a check (which is never stopped half-way)
   * rather than in the turn, which the user may stop. `onWait` gets a note to show meanwhile.
   */
  async prepareForTurn(id: string, onWait: (note: string) => void): Promise<void> {
    const target = this.accounts.codexQuotaTargets().find((t) => t.id === id)
    if (!target) return
    if (this.checking === id) {
      if (this.accounts.getQuota(id)?.preparing) onWait(CODEX_PREPARING_NOTE)
      await new Promise<void>((resolve) => {
        this.waiters.set(id, [...(this.waiters.get(id) || []), resolve])
      })
      return
    }
    const state = await readIndexState(target.homeDir)
    if (state.status === 'complete' || state.status === 'unknown') return
    onWait(CODEX_PREPARING_NOTE)
    await this.check(id, { first: true, evenIfBusy: true })
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length > 0) {
        const { id, evenIfBusy } = this.queue.shift()!
        if (evenIfBusy || !this.isBusy(id)) {
          this.checking = id
          try {
            await this.checkOne(id)
          } catch (err) {
            console.warn('[codex-quota] check failed', id, err)
          } finally {
            this.checking = null
          }
        }
        const waiting = this.waiters.get(id) || []
        this.waiters.delete(id)
        for (const resolve of waiting) resolve()
      }
    } finally {
      this.pumping = false
    }
  }

  private async checkOne(id: string): Promise<void> {
    const target = this.accounts.codexQuotaTargets().find((t) => t.id === id)
    const rt = this.accounts.runtime(id)
    if (!target || !rt.ok || rt.vendor !== 'codex') return
    const prev = this.accounts.getQuota(id)
    const base: AccountQuota = prev || { checkedAt: 0, windows: [] }
    const save = (q: AccountQuota): void => {
      this.accounts.setQuota(id, q)
      this.onChanged()
    }

    let state = await readIndexState(target.homeDir)
    if (state.status === 'running' && state.dbPath) {
      // Another codex is indexing right now: leave it be
      if (await inUse(state.dbPath)) return
      if (target.isDefaultHome) {
        // The user's own folder, which other apps use too: say what's wrong, touch nothing
        save({
          ...base,
          preparing: false,
          error: '~/.codex 的历史索引上次没建完，codex 在这里会启动失败。退出所有 Codex 后，把 ~/.codex 里的 state_*.sqlite 挪到别处再试。',
          failedAt: Date.now()
        })
        return
      }
      try {
        const movedTo = moveIndexAside(state.dbPath, this.setAsideDir, id)
        console.log(`[codex-quota] ${id}: unfinished history index moved to ${movedTo}`)
      } catch (err) {
        save({
          ...base,
          preparing: false,
          error: `历史索引上次没建完，挪开它时出错：${err instanceof Error ? err.message : String(err)}`,
          failedAt: Date.now()
        })
        return
      }
      state = { status: 'missing', dbPath: null }
    }
    if (state.status !== 'complete' && state.status !== 'unknown') {
      save({ ...base, preparing: true })
    }

    const before = loginTimes(target.homeDir)
    const res = await queryCodexQuota({
      binary: rt.binary,
      env: rt.env,
      extraArgs: rt.extraArgs,
      renew: shouldRenew(before)
    })
    const after = loginTimes(target.homeDir)
    const renewedAt =
      after.lastRefresh && after.lastRefresh !== before.lastRefresh ? Date.now() : base.renewedAt ?? null
    if (renewedAt !== (base.renewedAt ?? null)) console.log(`[codex-quota] ${id}: login renewed`)

    if (!res.ok) {
      save({ ...base, preparing: false, renewedAt, error: res.error || '查询失败', failedAt: Date.now() })
      return
    }
    save({
      checkedAt: Date.now(),
      windows: res.windows,
      plan: res.plan,
      limitReached: res.limitReached,
      renewedAt,
      error: null,
      failedAt: null,
      preparing: false
    })
  }
}
