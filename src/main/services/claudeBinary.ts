import { existsSync, readdirSync, statSync } from 'fs'
import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { join } from 'path'
import type { ClaudeBinaryStatus } from '@shared/types'

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a)
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath)
    return st.isFile() && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** Seconds before a failed `--version` probe is tried again. */
const FAILED_VERSION_RETRY_MS = 60 * 1000
const versionCache = new Map<
  string,
  { mtimeMs: number; version: string | null; checkedAt: number }
>()

/**
 * `claude --version` blocks the main process (up to 4 s), and resolving the binary happens on
 * every prompt, so the answer is cached until the binary file changes (e.g. an update).
 */
function readBinaryVersion(binaryPath: string): string | null {
  let mtimeMs: number
  try {
    mtimeMs = statSync(binaryPath).mtimeMs
  } catch {
    return null
  }
  const cached = versionCache.get(binaryPath)
  if (
    cached &&
    cached.mtimeMs === mtimeMs &&
    (cached.version !== null || Date.now() - cached.checkedAt < FAILED_VERSION_RETRY_MS)
  ) {
    return cached.version
  }

  let version: string | null = null
  try {
    const out = execFileSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 4000,
      env: {
        ...process.env,
        PATH: buildEnhancedPath()
      }
    }).trim()
    version = out.split('\n')[0]?.trim() || null
  } catch {
    version = null
  }
  versionCache.set(binaryPath, { mtimeMs, version, checkedAt: Date.now() })
  return version
}

export function buildEnhancedPath(): string {
  const home = homedir()
  const extraDirs = [
    join(home, '.local/opt/node/bin'),
    join(home, '.local/bin'),
    join(home, '.claude/local'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ]
  const current = (process.env.PATH || '').split(':').filter(Boolean)
  const merged = [...new Set([...extraDirs, ...current])]
  return merged.join(':')
}

export function resolveClaudeBinary(customPath?: string | null): ClaudeBinaryStatus {
  const home = homedir()
  const checkedCandidates: string[] = []

  // 1. User custom path override
  if (customPath && customPath.trim()) {
    const clean = customPath.trim()
    checkedCandidates.push(clean)
    if (isExecutableFile(clean)) {
      return {
        found: true,
        binaryPath: clean,
        version: readBinaryVersion(clean),
        source: 'custom',
        checkedCandidates
      }
    }
  }

  // 2. Standard CLI locations
  const cliCandidates = [
    join(home, '.local/bin/claude'),
    join(home, '.claude/local/claude'),
    join(home, '.claude/local/node_modules/.bin/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    join(home, '.local/opt/node/bin/claude'),
    join(home, '.npm-global/bin/claude')
  ]

  for (const candidate of cliCandidates) {
    checkedCandidates.push(candidate)
    if (isExecutableFile(candidate)) {
      return {
        found: true,
        binaryPath: candidate,
        version: readBinaryVersion(candidate),
        source: 'cli_path',
        checkedCandidates
      }
    }
  }

  // 3. Official Claude Desktop managed bundle directory:
  // ~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude
  const desktopManagedRoot = join(
    home,
    'Library/Application Support/Claude/claude-code'
  )
  checkedCandidates.push(desktopManagedRoot)
  if (existsSync(desktopManagedRoot)) {
    try {
      const versions = readdirSync(desktopManagedRoot)
        .filter((entry) => !entry.startsWith('.'))
        .sort(compareSemverDesc)

      for (const ver of versions) {
        const verDir = join(desktopManagedRoot, ver)
        // Direct binary or hash subdirs
        const directCandidate = join(verDir, 'claude')
        if (isExecutableFile(directCandidate)) {
          return {
            found: true,
            binaryPath: directCandidate,
            version: readBinaryVersion(directCandidate) || ver,
            source: 'desktop_bundle',
            checkedCandidates
          }
        }

        let subEntries: string[] = []
        try {
          subEntries = readdirSync(verDir).filter((e) => !e.startsWith('.'))
        } catch {
          continue
        }

        for (const sub of subEntries) {
          const appBundleBin = join(
            verDir,
            sub,
            'claude.app/Contents/MacOS/claude'
          )
          checkedCandidates.push(appBundleBin)
          if (isExecutableFile(appBundleBin)) {
            return {
              found: true,
              binaryPath: appBundleBin,
              version: readBinaryVersion(appBundleBin) || ver,
              source: 'desktop_bundle',
              checkedCandidates
            }
          }

          const flatBin = join(verDir, sub, 'claude')
          if (isExecutableFile(flatBin)) {
            return {
              found: true,
              binaryPath: flatBin,
              version: readBinaryVersion(flatBin) || ver,
              source: 'desktop_bundle',
              checkedCandidates
            }
          }
        }
      }
    } catch {
      // Ignore permission/read errors
    }
  }

  return {
    found: false,
    binaryPath: null,
    version: null,
    source: 'missing',
    checkedCandidates
  }
}
