import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { createHash } from 'crypto'
import { homedir } from 'os'
import { join } from 'path'
import type { DesktopBridgeStatus } from '@shared/types'

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface SyncMeta {
  mtimeMs: number
  atimeMs: number
  size: number
  sha1: string
  score: number
}

function isSyncableFile(name: string): boolean {
  if (name === 'archived-sessions.idx') return true
  return name.startsWith('local_') && name.endsWith('.json')
}

export class DesktopBridgeService {
  private readonly claudeSessionsRoot: string
  private readonly bridgeDir: string
  private readonly canonicalDir: string
  private readonly backupsDir: string
  private readonly statusPath: string

  constructor() {
    const home = homedir()
    this.claudeSessionsRoot = join(
      home,
      'Library/Application Support/Claude/claude-code-sessions'
    )
    this.bridgeDir = join(
      home,
      'Library/Application Support/AgentHub/claude-desktop-bridge'
    )
    this.canonicalDir = join(this.bridgeDir, 'canonical')
    this.backupsDir = join(this.bridgeDir, 'backups')
    this.statusPath = join(this.bridgeDir, 'bridge-status.json')

    mkdirSync(this.canonicalDir, { recursive: true })
    mkdirSync(this.backupsDir, { recursive: true })
  }

  private ensureInitialBackup(): string {
    const marker = join(this.backupsDir, '.initial-backup-done')
    if (existsSync(marker)) {
      const saved = readFileSync(marker, 'utf8').trim()
      if (saved) return saved
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dest = join(this.backupsDir, `initial-${stamp}`)
    if (existsSync(this.claudeSessionsRoot)) {
      mkdirSync(dest, { recursive: true })
      cpSync(this.claudeSessionsRoot, dest, { recursive: true })
    }
    writeFileSync(marker, dest, 'utf8')
    return dest
  }

  private inspectFile(filePath: string): SyncMeta | null {
    try {
      const st = statSync(filePath)
      if (!st.isFile()) return null
      const buf = readFileSync(filePath)
      const parsed = JSON.parse(buf.toString('utf8'))
      const sha1 = createHash('sha1').update(buf).digest('hex')
      const score = Math.max(
        Number(parsed?.lastActivityAt || 0),
        Number(parsed?.lastTurnEdgeAt || 0),
        Number(parsed?.lastFocusedAt || 0),
        st.mtimeMs
      )
      return {
        mtimeMs: st.mtimeMs,
        atimeMs: st.atimeMs || st.mtimeMs,
        size: st.size,
        sha1,
        score
      }
    } catch {
      return null
    }
  }

  private atomicCopy(srcPath: string, dstPath: string, meta: SyncMeta): void {
    const dir = join(dstPath, '..')
    mkdirSync(dir, { recursive: true })
    const tmpPath = join(
      dir,
      `.bridge_tmp_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
    )
    copyFileSync(srcPath, tmpPath)
    try {
      utimesSync(
        tmpPath,
        new Date(meta.atimeMs || meta.mtimeMs),
        new Date(meta.mtimeMs)
      )
    } catch {
      // Ignore
    }
    renameSync(tmpPath, dstPath)
  }

  private discoverTargets(): Array<{
    accountUuid: string
    orgUuid: string
    dirPath: string
  }> {
    const targets: Array<{
      accountUuid: string
      orgUuid: string
      dirPath: string
    }> = []
    if (!existsSync(this.claudeSessionsRoot)) return targets

    for (const accountUuid of readdirSync(this.claudeSessionsRoot)) {
      if (!UUID_RE.test(accountUuid)) continue
      const acctPath = join(this.claudeSessionsRoot, accountUuid)
      try {
        if (!statSync(acctPath).isDirectory()) continue
      } catch {
        continue
      }

      for (const orgUuid of readdirSync(acctPath)) {
        if (!UUID_RE.test(orgUuid)) continue
        const orgPath = join(acctPath, orgUuid)
        try {
          if (statSync(orgPath).isDirectory()) {
            targets.push({ accountUuid, orgUuid, dirPath: orgPath })
          }
        } catch {
          // Ignore
        }
      }
    }
    return targets
  }

  public getStatus(): DesktopBridgeStatus {
    const targets = this.discoverTargets()
    const accountTargets = targets.map((t) => ({
      accountUuid: t.accountUuid,
      orgUuid: t.orgUuid,
      dirPath: t.dirPath,
      sessionCount: existsSync(t.dirPath)
        ? readdirSync(t.dirPath).filter(
            (f) => f.startsWith('local_') && f.endsWith('.json')
          ).length
        : 0
    }))

    const canonicalSessionCount = existsSync(this.canonicalDir)
      ? readdirSync(this.canonicalDir).filter(
          (f) => f.startsWith('local_') && f.endsWith('.json')
        ).length
      : 0

    let lastSyncAt: number | undefined
    let syncCount: number | undefined
    let backupDir: string | undefined

    if (existsSync(this.statusPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.statusPath, 'utf8'))
        lastSyncAt = raw.lastSyncAt
        syncCount = raw.syncCount
        backupDir = raw.backupDir
      } catch {
        // Ignore
      }
    }

    return {
      installed: false,
      running: false,
      enabled: true,
      lastSyncAt,
      syncCount,
      canonicalSessionCount,
      backupDir,
      accountTargets
    }
  }

  /**
   * Pure manual one-click bidirectional merge across all Official Claude.app account folders.
   */
  public syncNow(): DesktopBridgeStatus {
    mkdirSync(this.claudeSessionsRoot, { recursive: true })
    const backupDir = this.ensureInitialBackup()

    let prevSyncCount = 0
    if (existsSync(this.statusPath)) {
      try {
        prevSyncCount =
          Number(JSON.parse(readFileSync(this.statusPath, 'utf8'))?.syncCount) ||
          0
      } catch {
        prevSyncCount = 0
      }
    }

    const targets = this.discoverTargets()
    const allFileNames = new Set<string>()

    for (const f of readdirSync(this.canonicalDir)) {
      if (isSyncableFile(f)) allFileNames.add(f)
    }
    for (const t of targets) {
      for (const f of readdirSync(t.dirPath)) {
        if (isSyncableFile(f)) allFileNames.add(f)
      }
    }

    for (const fileName of allFileNames) {
      let bestPath: string | null = null
      let bestMeta: SyncMeta | null = null

      const canonPath = join(this.canonicalDir, fileName)
      if (existsSync(canonPath)) {
        const meta = this.inspectFile(canonPath)
        if (meta) {
          bestPath = canonPath
          bestMeta = meta
        }
      }

      for (const t of targets) {
        const candidatePath = join(t.dirPath, fileName)
        if (!existsSync(candidatePath)) continue
        const meta = this.inspectFile(candidatePath)
        if (!meta) continue

        if (
          !bestMeta ||
          meta.score > bestMeta.score + 1 ||
          (Math.abs(meta.score - bestMeta.score) <= 1 &&
            meta.mtimeMs > bestMeta.mtimeMs + 1)
        ) {
          bestPath = candidatePath
          bestMeta = meta
        }
      }

      if (!bestPath || !bestMeta) continue

      const curCanon = existsSync(canonPath)
        ? this.inspectFile(canonPath)
        : null
      if (!curCanon || curCanon.sha1 !== bestMeta.sha1) {
        this.atomicCopy(bestPath, canonPath, bestMeta)
      }

      for (const t of targets) {
        const dstPath = join(t.dirPath, fileName)
        const curDst = existsSync(dstPath) ? this.inspectFile(dstPath) : null
        if (!curDst || curDst.sha1 !== bestMeta.sha1) {
          this.atomicCopy(canonPath, dstPath, bestMeta)
        }
      }
    }

    const canonicalSessionCount = readdirSync(this.canonicalDir).filter(
      (f) => f.startsWith('local_') && f.endsWith('.json')
    ).length

    const accountTargets = targets.map((t) => ({
      accountUuid: t.accountUuid,
      orgUuid: t.orgUuid,
      dirPath: t.dirPath,
      sessionCount: readdirSync(t.dirPath).filter(
        (f) => f.startsWith('local_') && f.endsWith('.json')
      ).length
    }))

    const statusPayload = {
      mode: 'manual_button',
      autoStartInstalled: false,
      lastSyncAt: Date.now(),
      syncCount: prevSyncCount + 1,
      canonicalSessionCount,
      backupDir,
      accountTargets
    }
    writeFileSync(this.statusPath, JSON.stringify(statusPayload, null, 2), 'utf8')

    return {
      installed: false,
      running: false,
      enabled: true,
      lastSyncAt: statusPayload.lastSyncAt,
      syncCount: statusPayload.syncCount,
      canonicalSessionCount,
      backupDir,
      accountTargets
    }
  }
}
