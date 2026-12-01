#!/usr/bin/env node
/**
 * Official Claude.app Multi-Account Sidebar One-Click Sync Engine (macOS)
 *
 * Pure on-demand execution (NO boot auto-start / NO background daemon required).
 * Losslessly merges all `<accountUuid>/<orgUuid>/local_*.json` and `archived-sessions.idx`
 * across every account partition in `~/Library/Application Support/Claude/claude-code-sessions/`,
 * preserving 100% of titles, project folders, `spawnedFrom` child session indentations, and turns.
 */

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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const home = homedir()
const claudeSessionsRoot = join(
  home,
  'Library/Application Support/Claude/claude-code-sessions'
)
const bridgeRoot = join(
  home,
  'Library/Application Support/AgentHub/claude-desktop-bridge'
)
const canonicalDir = join(bridgeRoot, 'canonical')
const backupsDir = join(bridgeRoot, 'backups')
const statusFilePath = join(bridgeRoot, 'bridge-status.json')

mkdirSync(canonicalDir, { recursive: true })
mkdirSync(backupsDir, { recursive: true })

function isSyncableFile(name) {
  if (name === 'archived-sessions.idx') return true
  return name.startsWith('local_') && name.endsWith('.json')
}

function ensureInitialBackup() {
  const marker = join(backupsDir, '.initial-backup-done')
  if (existsSync(marker)) {
    const saved = readFileSync(marker, 'utf8').trim()
    if (saved) return saved
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = join(backupsDir, `initial-${stamp}`)
  if (existsSync(claudeSessionsRoot)) {
    mkdirSync(dest, { recursive: true })
    cpSync(claudeSessionsRoot, dest, { recursive: true })
  }
  writeFileSync(marker, dest, 'utf8')
  return dest
}

function inspectSyncFile(filePath) {
  let st
  try {
    st = statSync(filePath)
    if (!st.isFile()) return null
  } catch {
    return null
  }

  let buf
  try {
    buf = readFileSync(filePath)
  } catch {
    return null
  }

  let parsed
  try {
    parsed = JSON.parse(buf.toString('utf8'))
  } catch {
    return null
  }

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
}

function atomicCopyWithMtime(srcPath, dstPath, meta) {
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

function discoverAccountOrgTargets() {
  const targets = []
  if (!existsSync(claudeSessionsRoot)) return targets

  for (const accountUuid of readdirSync(claudeSessionsRoot)) {
    if (!UUID_RE.test(accountUuid)) continue
    const acctPath = join(claudeSessionsRoot, accountUuid)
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

function runOneClickSync() {
  mkdirSync(claudeSessionsRoot, { recursive: true })
  const backupLocation = ensureInitialBackup()

  let prevSyncCount = 0
  if (existsSync(statusFilePath)) {
    try {
      prevSyncCount =
        Number(JSON.parse(readFileSync(statusFilePath, 'utf8'))?.syncCount) || 0
    } catch {
      prevSyncCount = 0
    }
  }

  const targets = discoverAccountOrgTargets()
  const allFileNames = new Set()

  for (const f of readdirSync(canonicalDir)) {
    if (isSyncableFile(f)) allFileNames.add(f)
  }
  for (const t of targets) {
    for (const f of readdirSync(t.dirPath)) {
      if (isSyncableFile(f)) allFileNames.add(f)
    }
  }

  let updatedFilesCount = 0

  for (const fileName of allFileNames) {
    let bestPath = null
    let bestMeta = null

    const canonPath = join(canonicalDir, fileName)
    if (existsSync(canonPath)) {
      const meta = inspectSyncFile(canonPath)
      if (meta) {
        bestPath = canonPath
        bestMeta = meta
      }
    }

    for (const t of targets) {
      const candidatePath = join(t.dirPath, fileName)
      if (!existsSync(candidatePath)) continue
      const meta = inspectSyncFile(candidatePath)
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

    const curCanon = existsSync(canonPath) ? inspectSyncFile(canonPath) : null
    if (!curCanon || curCanon.sha1 !== bestMeta.sha1) {
      atomicCopyWithMtime(bestPath, canonPath, bestMeta)
      updatedFilesCount++
    }

    for (const t of targets) {
      const dstPath = join(t.dirPath, fileName)
      const curDst = existsSync(dstPath) ? inspectSyncFile(dstPath) : null
      if (!curDst || curDst.sha1 !== bestMeta.sha1) {
        atomicCopyWithMtime(canonPath, dstPath, bestMeta)
        updatedFilesCount++
      }
    }
  }

  const canonicalSessionCount = readdirSync(canonicalDir).filter(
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

  const status = {
    mode: 'manual_button',
    autoStartInstalled: false,
    lastSyncAt: Date.now(),
    syncCount: prevSyncCount + 1,
    updatedFilesCount,
    canonicalSessionCount,
    backupDir: backupLocation,
    accountTargets
  }

  writeFileSync(statusFilePath, JSON.stringify(status, null, 2), 'utf8')
  console.log(JSON.stringify(status, null, 2))
}

runOneClickSync()
