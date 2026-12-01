import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync
} from 'fs'
import { basename, dirname, join } from 'path'

/**
 * Writes JSON so a crash or a second app instance can never leave a half-written file:
 * write a private temp file, flush it to disk, then rename it over the target in one step.
 * The version being replaced is kept as `<file>.bak`.
 */
export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  opts: { keepBackup?: boolean; indent?: number; mode?: number } = {}
): void {
  const { keepBackup = true, indent = 2, mode = 0o600 } = opts
  // Dot-prefixed so programs scanning the folder (e.g. for local_*.json) never pick it up
  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${Date.now().toString(36)}.tmp`
  )
  const fd = openSync(tmpPath, 'w', mode)
  try {
    writeSync(fd, indent > 0 ? JSON.stringify(data, null, indent) : JSON.stringify(data))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (keepBackup && existsSync(filePath)) {
    try {
      copyFileSync(filePath, `${filePath}.bak`)
    } catch {
      // A missing backup only matters if the next write is interrupted
    }
  }
  renameSync(tmpPath, filePath)
}

export interface JsonReadResult<T> {
  value: T | null
  /** Set when the file was unreadable and the previous version was used instead. */
  recoveredFromBackup?: boolean
  /** Where an unreadable file was moved (it is never deleted). */
  corruptCopyPath?: string
}

/**
 * Reads a JSON file written by `writeJsonAtomic`. If it cannot be parsed or fails `isValid`,
 * the file is moved aside for inspection and `<file>.bak` is tried instead.
 */
export function readJsonWithRecovery<T>(
  filePath: string,
  isValid: (value: unknown) => value is T
): JsonReadResult<T> {
  if (!existsSync(filePath)) return { value: null }

  const tryRead = (p: string): T | null => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'))
      return isValid(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  const current = tryRead(filePath)
  if (current) return { value: current }

  const corruptCopyPath = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    renameSync(filePath, corruptCopyPath)
  } catch {
    // Leave it in place; the caller rewrites it from the backup or from scratch
  }
  const backupPath = `${filePath}.bak`
  const backup = existsSync(backupPath) ? tryRead(backupPath) : null
  return {
    value: backup,
    recoveredFromBackup: Boolean(backup),
    corruptCopyPath
  }
}
