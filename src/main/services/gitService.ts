import { existsSync, mkdirSync, readFileSync, statSync } from 'fs'
import { execFile } from 'child_process'
import { basename, dirname, join, resolve } from 'path'
import { promisify } from 'util'
import type {
  GitDiffLine,
  GitFileDiff,
  GitStatusSummary,
  WorktreeCreateInput,
  WorktreeInfo
} from '@shared/types'
import { buildEnhancedPath } from './claudeBinary'

const execFileAsync = promisify(execFile)

/**
 * Limits for one diff refresh, which goes to the window as a single IPC message. A project
 * with ~50k untracked files once produced ~1 GB here and crashed the main process.
 */
const MAX_LISTED_FILES = 500
const MAX_TOTAL_DIFF_LINES = 20000
const MAX_UNTRACKED_PREVIEW_BYTES = 128 * 1024

interface LineCounts {
  additions: number
  deletions: number
}

function isOutputTooLarge(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
}

/** Per-file line counts (one short row per file), for when the full diff is too big to read. */
async function readNumstat(cwd: string): Promise<Map<string, LineCounts>> {
  const counts = new Map<string, LineCounts>()
  let out = ''
  try {
    out = await runGit(cwd, ['diff', 'HEAD', '--numstat'])
  } catch {
    try {
      out = await runGit(cwd, ['diff', '--numstat'])
    } catch {
      return counts
    }
  }
  for (const row of out.split('\n')) {
    const [added, deleted, ...pathParts] = row.split('\t')
    if (pathParts.length === 0) continue
    let filePath = pathParts.join('\t')
    // Same quote handling as the status rows, so the paths match
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1)
    // Binary files show "-" for both counts
    counts.set(filePath, {
      additions: parseInt(added, 10) || 0,
      deletions: parseInt(deleted, 10) || 0
    })
  }
  return counts
}

/** An untracked text file as an all-green diff, or [] for binary, large or unreadable files. */
function readNewFilePreview(absPath: string): GitDiffLine[] {
  try {
    const st = statSync(absPath)
    if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) return []
    const content = readFileSync(absPath, 'utf8')
    if (content.includes('\u0000')) return []
    const rawLines = content.split('\n')
    return [
      { type: 'hunk', content: `@@ -0,0 +1,${rawLines.length} @@ (新文件)` },
      ...rawLines.map((lineText, idx) => ({
        type: 'add' as const,
        newLine: idx + 1,
        content: lineText
      }))
    ]
  } catch {
    // Unreadable, or a directory
    return []
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 12 * 1024 * 1024,
    timeout: 10000,
    env: {
      ...process.env,
      PATH: buildEnhancedPath()
    }
  })
  return stdout
}

function parseUnifiedDiff(diffText: string): Map<string, GitDiffLine[]> {
  const byFile = new Map<string, GitDiffLine[]>()
  const lines = diffText.split('\n')

  let currentFile = ''
  let currentLines: GitDiffLine[] = []
  let oldLine = 0
  let newLine = 0

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      if (currentFile) {
        byFile.set(currentFile, currentLines)
      }
      const match = raw.match(/^diff --git a\/(.+?) b\/(.+)$/)
      currentFile = match ? match[2] : ''
      currentLines = []
      continue
    }

    if (!currentFile) continue
    if (
      raw.startsWith('index ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('+++ ') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('deleted file mode') ||
      raw.startsWith('similarity index') ||
      raw.startsWith('rename from') ||
      raw.startsWith('rename to') ||
      raw.startsWith('Binary files')
    ) {
      continue
    }

    const hunkMatch = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (hunkMatch) {
      oldLine = parseInt(hunkMatch[1], 10)
      newLine = parseInt(hunkMatch[2], 10)
      currentLines.push({
        type: 'hunk',
        content: raw
      })
      continue
    }

    if (raw.startsWith('+')) {
      currentLines.push({
        type: 'add',
        newLine: newLine++,
        content: raw.slice(1)
      })
    } else if (raw.startsWith('-')) {
      currentLines.push({
        type: 'del',
        oldLine: oldLine++,
        content: raw.slice(1)
      })
    } else if (raw.startsWith(' ')) {
      currentLines.push({
        type: 'context',
        oldLine: oldLine++,
        newLine: newLine++,
        content: raw.slice(1)
      })
    }
  }

  if (currentFile) {
    byFile.set(currentFile, currentLines)
  }

  return byFile
}

export class GitService {
  public async getStatusAndDiff(cwd: string): Promise<GitStatusSummary> {
    if (!cwd || !existsSync(cwd)) {
      return {
        isGitRepo: false,
        branch: '',
        isWorktree: false,
        cwd,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      }
    }

    try {
      const inside = (
        await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])
      ).trim()
      if (inside !== 'true') throw new Error('not a git repo')
    } catch {
      return {
        isGitRepo: false,
        branch: '',
        isWorktree: false,
        cwd,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0
      }
    }

    let branch = 'HEAD'
    try {
      branch =
        (await runGit(cwd, ['branch', '--show-current'])).trim() ||
        (await runGit(cwd, ['rev-parse', '--short', 'HEAD'])).trim()
    } catch {
      // Unborn branch
    }

    let isWorktree = false
    try {
      const gitDir = resolve(
        cwd,
        (await runGit(cwd, ['rev-parse', '--git-dir'])).trim()
      )
      const commonDir = resolve(
        cwd,
        (await runGit(cwd, ['rev-parse', '--git-common-dir'])).trim()
      )
      isWorktree = gitDir !== commonDir
    } catch {
      isWorktree = false
    }

    let porcelain = ''
    try {
      porcelain = await runGit(cwd, ['status', '--porcelain=v1', '-uall'])
    } catch {
      porcelain = ''
    }

    let diffRaw = ''
    // Set when the full diff is bigger than runGit's output limit; files then get counts only
    let diffTooLarge = false
    try {
      diffRaw = await runGit(cwd, ['diff', 'HEAD', '--unified=3'])
    } catch (err) {
      if (isOutputTooLarge(err)) {
        diffTooLarge = true
      } else {
        // Unborn HEAD fallback
        try {
          diffRaw = await runGit(cwd, ['diff', '--unified=3'])
        } catch (fallbackErr) {
          diffTooLarge = isOutputTooLarge(fallbackErr)
          diffRaw = ''
        }
      }
    }

    const diffByFile = parseUnifiedDiff(diffRaw)
    const countsByFile = diffTooLarge
      ? await readNumstat(cwd)
      : new Map<string, LineCounts>()
    const files: GitFileDiff[] = []
    let totalAdditions = 0
    let totalDeletions = 0
    let omittedFileCount = 0
    let linesBudget = MAX_TOTAL_DIFF_LINES
    // Set once an untracked preview doesn't fit, so later untracked files are not read in vain
    let previewsStopped = false

    // Tracked changes first: when the list is cut short, they matter more than untracked files
    const statusRows = porcelain
      .split('\n')
      .filter(Boolean)
      .sort((a, b) => Number(a.startsWith('??')) - Number(b.startsWith('??')))
    for (const row of statusRows) {
      if (files.length >= MAX_LISTED_FILES) {
        omittedFileCount++
        continue
      }
      const code = row.slice(0, 2)
      let filePath = row.slice(3).trim()
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop()!.trim()
      }
      // Strip quotes if git quoted non-ascii paths
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1)
      }

      let status: GitFileDiff['status'] = 'M'
      if (code === '??') status = 'U'
      else if (code.includes('A')) status = 'A'
      else if (code.includes('D')) status = 'D'
      else if (code.includes('R')) status = 'R'

      let lines = diffByFile.get(filePath) || []
      let linesOmitted = false

      // Untracked text files are shown as all-green diffs so they can be reviewed and quoted
      const isNewFile = lines.length === 0 && (status === 'U' || status === 'A')
      if (isNewFile && previewsStopped) {
        linesOmitted = true
      } else if (isNewFile) {
        lines = readNewFilePreview(join(cwd, filePath))
      }

      // The full diff was too big to read: the file still gets its counts from --numstat
      const counted = lines.length === 0 ? countsByFile.get(filePath) : undefined
      if (counted && (counted.additions > 0 || counted.deletions > 0)) linesOmitted = true
      const additions = counted?.additions ?? lines.filter((l) => l.type === 'add').length
      const deletions = counted?.deletions ?? lines.filter((l) => l.type === 'del').length
      totalAdditions += additions
      totalDeletions += deletions

      // Too long for what is left of the budget: keep the counts, drop the lines
      if (lines.length > linesBudget) {
        lines = []
        linesOmitted = true
        if (isNewFile) previewsStopped = true
      } else {
        linesBudget -= lines.length
      }

      files.push({
        filePath,
        status,
        additions,
        deletions,
        lines,
        ...(linesOmitted && { linesOmitted: true })
      })
    }

    return {
      isGitRepo: true,
      branch,
      isWorktree,
      cwd,
      files,
      totalAdditions,
      totalDeletions,
      omittedFileCount
    }
  }

  public async listWorktrees(repoCwd: string): Promise<WorktreeInfo[]> {
    try {
      const out = await runGit(repoCwd, ['worktree', 'list', '--porcelain'])
      const blocks = out.trim().split('\n\n').filter(Boolean)
      return blocks.map((block, idx) => {
        let path = ''
        let head = ''
        let branch = 'detached'
        for (const line of block.split('\n')) {
          if (line.startsWith('worktree ')) path = line.slice(9).trim()
          else if (line.startsWith('HEAD ')) head = line.slice(5, 12).trim()
          else if (line.startsWith('branch refs/heads/')) {
            branch = line.slice('branch refs/heads/'.length).trim()
          }
        }
        return {
          path,
          branch,
          head,
          isMain: idx === 0
        }
      })
    } catch {
      return []
    }
  }

  public async createWorktree(
    input: WorktreeCreateInput
  ): Promise<{ ok: boolean; worktreePath?: string; branch?: string; error?: string }> {
    const cleanBranch = input.branchName
      .trim()
      .replace(/[^a-zA-Z0-9._/-]+/g, '-')
      .replace(/^-+|-+$/g, '')

    if (!cleanBranch) {
      return { ok: false, error: '请输入合法的 Worktree 分支名' }
    }

    try {
      const repoRoot = (
        await runGit(input.repoCwd, ['rev-parse', '--show-toplevel'])
      ).trim()
      const repoName = basename(repoRoot)
      const worktreesBase = join(dirname(repoRoot), `.${repoName}-worktrees`)
      mkdirSync(worktreesBase, { recursive: true })

      const slug = cleanBranch.replace(/\//g, '-')
      const targetPath = join(worktreesBase, slug)

      if (existsSync(targetPath)) {
        return { ok: true, worktreePath: targetPath, branch: cleanBranch }
      }

      try {
        const args = ['worktree', 'add', '-b', cleanBranch, targetPath]
        if (input.baseRef?.trim()) args.push(input.baseRef.trim())
        await runGit(repoRoot, args)
      } catch {
        // Branch may already exist; attach existing branch
        await runGit(repoRoot, ['worktree', 'add', targetPath, cleanBranch])
      }

      return {
        ok: true,
        worktreePath: targetPath,
        branch: cleanBranch
      }
    } catch (err: any) {
      return {
        ok: false,
        error: err?.stderr || err?.message || String(err)
      }
    }
  }
}
