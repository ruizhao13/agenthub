import React, { useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Quote,
  RefreshCw
} from 'lucide-react'
import type { GitDiffLine, GitFileDiff } from '@shared/types'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'

export const GitDiffViewer: React.FC<{ cwd: string }> = ({ cwd }) => {
  const gitSummary = useWorkbenchStore((s) => s.gitByCwd[cwd])
  const refreshGitForCwd = useWorkbenchStore((s) => s.refreshGitForCwd)
  const focusedPaneTabId = useWorkbenchStore((s) => s.focusedPaneTabId)
  const activeTabId = useWorkbenchStore((s) => s.activeTabId)
  const addQuoteToTab = useWorkbenchStore((s) => s.addQuoteToTab)

  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>(
    {}
  )
  const [loading, setLoading] = useState(false)

  const handleRefresh = async (): Promise<void> => {
    setLoading(true)
    try {
      await refreshGitForCwd(cwd)
    } finally {
      setLoading(false)
    }
  }

  const handleQuickLineQuote = (
    file: GitFileDiff,
    line: GitDiffLine
  ): void => {
    const lineNo = line.newLine ?? line.oldLine
    const lineRange = lineNo ? `L${lineNo}` : undefined
    const targetTab = focusedPaneTabId || activeTabId
    if (!targetTab) return
    addQuoteToTab(targetTab, {
      sourceType: 'git_diff',
      sourceLabel: lineRange
        ? `${file.filePath}:${lineRange}`
        : file.filePath,
      filePath: file.filePath,
      lineRange,
      text: line.content
    })
  }

  if (!gitSummary) {
    return (
      <div className="p-6 text-center text-xs text-claude-muted">
        正在读取 Git 状态…
      </div>
    )
  }

  if (!gitSummary.isGitRepo) {
    return (
      <div className="p-6 text-center text-xs text-claude-muted">
        这个目录还不是 Git 仓库
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      {/* Branch & Stats Header */}
      <div className="flex items-center justify-between border-b border-claude-border px-3.5 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-claude-muted" />
          <span className="truncate font-mono font-semibold text-claude-text">
            {gitSummary.branch}
          </span>
          {gitSummary.isWorktree && (
            <span className="rounded bg-claude-accent/15 px-1.5 py-0.5 text-2xs font-medium text-claude-accent">
              Worktree
            </span>
          )}
          <span className="font-mono text-2xs text-emerald-600 dark:text-emerald-400">
            +{gitSummary.totalAdditions}
          </span>
          <span className="font-mono text-2xs text-rose-600 dark:text-rose-400">
            -{gitSummary.totalDeletions}
          </span>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          title="刷新"
          aria-label="刷新改动"
          className="rounded-lg p-1 text-claude-muted hover:bg-claude-elevated hover:text-claude-text"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* File Diff Cards */}
      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {gitSummary.files.length === 0 ? (
          <div className="py-16 text-center text-xs text-claude-muted">
            没有未提交的改动
          </div>
        ) : (
          gitSummary.files.map((file) => {
            const isClosed = Boolean(collapsedFiles[file.filePath])
            return (
              <div
                key={file.filePath}
                className="overflow-hidden rounded-xl border border-claude-border bg-claude-surface"
              >
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedFiles((p) => ({
                      ...p,
                      [file.filePath]: !p[file.filePath]
                    }))
                  }
                  className="flex w-full items-center justify-between bg-claude-elevated/55 px-3 py-2 text-left text-xs hover:bg-claude-elevated"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isClosed ? (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-claude-faint" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-claude-faint" />
                    )}
                    <span className="rounded bg-claude-surface px-1.5 py-px font-mono text-2xs font-semibold text-claude-muted ring-1 ring-claude-border">
                      {file.status}
                    </span>
                    <span className="truncate font-mono text-xs font-medium text-claude-text">
                      {file.filePath}
                    </span>
                  </div>
                  <div className="ml-2 flex shrink-0 items-center gap-1.5 font-mono text-2xs">
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{file.additions}
                    </span>
                    <span className="text-rose-600 dark:text-rose-400">
                      -{file.deletions}
                    </span>
                  </div>
                </button>

                {!isClosed && (
                  <div
                    data-quotable="true"
                    data-quote-type="git_diff"
                    data-quote-source={file.filePath}
                    data-quote-file={file.filePath}
                    className="select-text overflow-x-auto font-mono text-xs leading-[1.55]"
                  >
                    {file.lines.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-claude-faint">
                        {file.linesOmitted
                          ? '改动太多，这里没显示内容'
                          : '（二进制文件，或没有可显示的行）'}
                      </div>
                    ) : (
                      file.lines.map((line, idx) => {
                        if (line.type === 'hunk') {
                          return (
                            <div
                              key={idx}
                              className="bg-sky-500/[0.08] px-3 py-1 text-2xs text-sky-700 dark:text-sky-300"
                            >
                              {line.content}
                            </div>
                          )
                        }

                        const rowBg =
                          line.type === 'add'
                            ? 'bg-emerald-500/[0.12] text-emerald-950 dark:text-emerald-200'
                            : line.type === 'del'
                              ? 'bg-rose-500/[0.12] text-rose-950 dark:text-rose-200'
                              : 'text-claude-text/85'

                        const lineNumber = line.newLine ?? line.oldLine

                        return (
                          <div
                            key={idx}
                            data-diff-line={lineNumber || undefined}
                            className={`group flex items-stretch ${rowBg}`}
                          >
                            <span className="w-9 shrink-0 select-none border-r border-claude-border/50 px-1.5 text-right text-2xs text-claude-faint">
                              {line.oldLine ?? ''}
                            </span>
                            <span className="w-9 shrink-0 select-none border-r border-claude-border/50 px-1.5 text-right text-2xs text-claude-faint">
                              {line.newLine ?? ''}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleQuickLineQuote(file, line)}
                              title="引用这一行"
                              aria-label="引用这一行"
                              className="flex w-5 shrink-0 select-none items-center justify-center opacity-0 transition hover:text-claude-accent group-hover:opacity-100"
                            >
                              <Quote className="h-2.5 w-2.5" />
                            </button>
                            <span className="w-4 shrink-0 select-none text-center text-claude-faint">
                              {line.type === 'add'
                                ? '+'
                                : line.type === 'del'
                                  ? '-'
                                  : ' '}
                            </span>
                            <pre className="flex-1 whitespace-pre pr-3">
                              {line.content || ' '}
                            </pre>
                          </div>
                        )
                      })
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
        {(gitSummary.omittedFileCount ?? 0) > 0 && (
          <div className="rounded-xl border border-dashed border-claude-border px-3 py-2.5 text-xs text-claude-muted">
            还有 {gitSummary.omittedFileCount} 个改动的文件没列出来（太多了）。生成的文件可以加进
            .gitignore
          </div>
        )}
      </div>

      <div className="border-t border-claude-border px-3.5 py-2 text-2xs text-claude-faint">
        选中几行代码就能引用到输入框，会带上行号
      </div>
    </div>
  )
}
