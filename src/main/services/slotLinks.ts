import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  type Stats
} from 'fs'
import { join } from 'path'

/**
 * Folders under ~/.claude that every account slot sees through a symlink, so switching
 * account mid-session keeps history, plans, todo lists, custom agents and commands.
 */
export const SHARED_SUBDIRS = [
  'projects',
  'file-history',
  'skills',
  'plugins',
  'teams',
  'tasks',
  'agents',
  'commands',
  'output-styles',
  'plans',
  'todos'
] as const

/** Files under ~/.claude shared the same way, so every account runs with the same settings. */
export const SHARED_FILES = ['settings.json', 'CLAUDE.md'] as const

export interface SlotLinkContext {
  /** Where anything moved out of the way is kept. */
  backupRoot: string
  /** Used to name backup folders. */
  slotName: string
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/**
 * Moves everything in `fromDir` into `toDir`, merging sub-folders. Entries that already
 * exist in `toDir` are moved to `backupDir` instead. Nothing is deleted.
 */
function mergeInto(fromDir: string, toDir: string, backupDir: string): void {
  for (const entry of readdirSync(fromDir)) {
    const from = join(fromDir, entry)
    const to = join(toDir, entry)
    const toStat = lstatOrNull(to)
    if (!toStat) {
      renameSync(from, to)
      continue
    }
    const fromStat = lstatSync(from)
    if (fromStat.isDirectory() && toStat.isDirectory()) {
      mergeInto(from, to, join(backupDir, entry))
      rmdirSync(from)
    } else {
      mkdirSync(backupDir, { recursive: true })
      renameSync(from, join(backupDir, entry))
    }
  }
}

/**
 * Makes `<slot>/<name>` a symlink to `<home>/<name>`. If the slot has a real folder there,
 * its content is merged into the shared folder first (clashes go to a backup).
 */
export function linkSharedDir(
  home: string,
  slotDir: string,
  name: string,
  ctx: SlotLinkContext
): boolean {
  const target = join(home, name)
  const linkPath = join(slotDir, name)
  const st = lstatOrNull(linkPath)
  if (st?.isSymbolicLink()) {
    if (readlinkSync(linkPath) === target) return true
    rmSync(linkPath, { force: true }) // removes the link itself, not what it points to
  } else if (st) {
    const backupDir = join(ctx.backupRoot, `${ctx.slotName}-${name}-${stamp()}`)
    try {
      if (st.isDirectory()) {
        mergeInto(linkPath, target, backupDir)
        rmdirSync(linkPath)
      } else {
        mkdirSync(backupDir, { recursive: true })
        renameSync(linkPath, join(backupDir, name))
      }
    } catch {
      // Could not move everything: keep the slot's own folder rather than lose anything
      return false
    }
  }
  try {
    symlinkSync(target, linkPath, 'dir')
    return true
  } catch {
    return false
  }
}

/**
 * Makes `<slot>/<name>` a symlink to the shared file. If the slot has its own different
 * copy, the newer of the two becomes the shared one and the other is backed up.
 */
export function linkSharedFile(
  home: string,
  slotDir: string,
  name: string,
  ctx: SlotLinkContext
): boolean {
  const target = join(home, name)
  const linkPath = join(slotDir, name)
  let st = lstatOrNull(linkPath)
  if (st?.isSymbolicLink()) {
    if (readlinkSync(linkPath) === target) return true
    rmSync(linkPath, { force: true })
    st = null
  }
  // Nothing to share (e.g. no ~/.claude/CLAUDE.md): leave any copy in the slot alone
  if (!existsSync(target)) return true

  if (st) {
    if (!st.isFile()) return false
    try {
      if (!readFileSync(linkPath).equals(readFileSync(target))) {
        const backupDir = join(ctx.backupRoot, `${ctx.slotName}-${name}-${stamp()}`)
        mkdirSync(backupDir, { recursive: true })
        if (st.mtimeMs > statSync(target).mtimeMs) {
          // Changed while working under this account (e.g. a setting Claude Code saved): keep it for all
          copyFileSync(target, join(backupDir, `${name}.shared-before`))
          copyFileSync(linkPath, target)
        } else {
          copyFileSync(linkPath, join(backupDir, name))
        }
      }
      rmSync(linkPath, { force: true })
    } catch {
      return false
    }
  }
  try {
    symlinkSync(target, linkPath, 'file')
    return true
  } catch {
    return false
  }
}

/** True when every shared folder, and every shared file that exists, is linked in the slot. */
export function slotLinksHealthy(home: string, slotDir: string): boolean {
  const linked = (name: string): boolean => {
    const st = lstatOrNull(join(slotDir, name))
    return Boolean(st?.isSymbolicLink() && readlinkSync(join(slotDir, name)) === join(home, name))
  }
  return (
    SHARED_SUBDIRS.every(linked) &&
    SHARED_FILES.every((f) => !existsSync(join(home, f)) || linked(f))
  )
}
