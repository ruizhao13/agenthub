import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import type { AccountPoolManager } from './accountPool'

/**
 * Embedded macOS kernel PTY host via `/usr/bin/python3` (`pty.openpty` + `TIOCSWINSZ`).
 * Zero C++ native addon compilation friction while supporting full interactive TTY resize,
 * colors, signals, and per-account `CLAUDE_CONFIG_DIR` injection.
 */
const PYTHON_PTY_BRIDGE = `
import os, sys, pty, select, termios, struct, fcntl, json, base64, signal

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, rows, cols):
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

set_winsize(master_fd, 28, 100)

pid = os.fork()
if pid == 0:
    os.setsid()
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    try:
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    except Exception:
        pass
    if slave_fd > 2:
        os.close(slave_fd)
    if master_fd > 2:
        os.close(master_fd)
    shell = os.environ.get("SHELL", "/bin/zsh")
    os.execvp(shell, [shell, "-il"])

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
buf = b""

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [])
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 8192)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_fd in rlist:
            chunk = os.read(stdin_fd, 8192)
            if not chunk:
                break
            buf += chunk
            while b"\\n" in buf:
                line, buf = buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    t = msg.get("t")
                    if t == "d":
                        raw = base64.b64decode(msg["b"])
                        os.write(master_fd, raw)
                    elif t == "r":
                        cols = max(20, int(msg.get("cols", 100)))
                        rows = max(5, int(msg.get("rows", 28)))
                        set_winsize(master_fd, rows, cols)
                except Exception:
                    pass
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
`

interface PtyInstance {
  id: string
  proc: ChildProcessWithoutNullStreams
  cwd: string
  accountId: string
  scrollback: string
}

export class PtyTerminalService {
  private sessions = new Map<string, PtyInstance>()

  constructor(private readonly accountPool: AccountPoolManager) {}

  public openOrAttach(
    ptyId: string,
    cwd: string,
    accountId: string,
    onData: (ptyId: string, chunk: string) => void,
    onExit?: (ptyId: string, code: number | null) => void
  ): { backlog: string } {
    const existing = this.sessions.get(ptyId)
    if (existing) {
      // If account switched on the same tab, export updated CLAUDE_CONFIG_DIR silently or notify
      if (existing.accountId !== accountId) {
        existing.accountId = accountId
        const acct = this.accountPool.getAccountById(accountId)
        if (acct) {
          this.write(
            ptyId,
            `\nexport CLAUDE_CONFIG_DIR="${acct.configDir}"\n`
          )
        }
      }
      return { backlog: existing.scrollback }
    }

    const safeCwd = cwd && existsSync(cwd) ? cwd : homedir()
    const env = {
      ...this.accountPool.buildAccountRuntimeEnv(accountId),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG || 'en_US.UTF-8'
    }

    const proc = spawn('/usr/bin/python3', ['-u', '-c', PYTHON_PTY_BRIDGE], {
      cwd: safeCwd,
      env
    })

    const instance: PtyInstance = {
      id: ptyId,
      proc,
      cwd: safeCwd,
      accountId,
      scrollback: ''
    }

    proc.stdout.on('data', (buf: Buffer) => {
      const str = buf.toString('utf8')
      instance.scrollback = (instance.scrollback + str).slice(-60000)
      onData(ptyId, str)
    })

    proc.on('close', (code) => {
      this.sessions.delete(ptyId)
      if (onExit) onExit(ptyId, code)
    })

    this.sessions.set(ptyId, instance)
    return { backlog: '' }
  }

  public write(ptyId: string, data: string): void {
    const inst = this.sessions.get(ptyId)
    if (!inst) return
    const payload =
      JSON.stringify({
        t: 'd',
        b: Buffer.from(data, 'utf8').toString('base64')
      }) + '\n'
    inst.proc.stdin.write(payload)
  }

  public resize(ptyId: string, cols: number, rows: number): void {
    const inst = this.sessions.get(ptyId)
    if (!inst) return
    const payload = JSON.stringify({ t: 'r', cols, rows }) + '\n'
    inst.proc.stdin.write(payload)
  }

  public kill(ptyId: string): void {
    const inst = this.sessions.get(ptyId)
    if (!inst) return
    inst.proc.kill('SIGTERM')
    this.sessions.delete(ptyId)
  }

  public killAll(): void {
    for (const id of this.sessions.keys()) {
      this.kill(id)
    }
  }
}
