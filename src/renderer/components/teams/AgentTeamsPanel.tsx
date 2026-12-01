import React, { useState } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock,
  MessageSquare,
  Users
} from 'lucide-react'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'
import { MarkdownBlock } from '@renderer/components/chat/ChatWidgets'

export const AgentTeamsPanel: React.FC = () => {
  const teams = useWorkbenchStore((s) => s.agentTeams)
  const [selectedTeamName, setSelectedTeamName] = useState<string>('')
  const [subTab, setSubTab] = useState<'stream' | 'kanban'>('stream')

  if (teams.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <Users className="mb-3 h-6 w-6 text-claude-muted" />
        <div className="text-sm font-semibold text-claude-text">
          还没有 Agent Team
        </div>
        <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-claude-muted">
          在对话里让 Claude 组建一个团队，成员状态、成员之间的消息和任务进度会显示在这里。
        </p>
      </div>
    )
  }

  const activeTeam =
    teams.find((t) => t.teamName === selectedTeamName) || teams[0]

  return (
    <div className="flex h-full flex-col">
      {/* Team Selector & Roster Cards */}
      <div className="border-b border-claude-border p-3">
        {teams.length > 1 && (
          <select
            value={activeTeam.teamName}
            onChange={(e) => setSelectedTeamName(e.target.value)}
            className="mb-2.5 w-full rounded-xl border border-claude-border bg-claude-bg px-2.5 py-1.5 text-xs font-medium text-claude-text"
          >
            {teams.map((t) => (
              <option key={t.teamName} value={t.teamName}>
                团队：{t.teamName}（{t.members.length} 人）
              </option>
            ))}
          </select>
        )}

        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold text-claude-text">
            {activeTeam.teamName}
          </span>
          <div className="flex rounded-lg bg-claude-elevated p-0.5 text-2xs">
            <button
              type="button"
              onClick={() => setSubTab('stream')}
              className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                subTab === 'stream'
                  ? 'bg-claude-surface text-claude-text shadow-sm'
                  : 'text-claude-muted'
              }`}
            >
              消息 ({activeTeam.messages.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('kanban')}
              className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                subTab === 'kanban'
                  ? 'bg-claude-surface text-claude-text shadow-sm'
                  : 'text-claude-muted'
              }`}
            >
              任务 ({activeTeam.tasks.length})
            </button>
          </div>
        </div>

        {/* Teammate Roster Pills */}
        <div className="flex flex-wrap gap-1.5">
          {activeTeam.members.map((m) => (
            <div
              key={m.name}
              className="inline-flex items-center gap-1.5 rounded-xl border border-claude-border bg-claude-bg/70 px-2.5 py-1 text-2xs"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  m.status === 'active'
                    ? 'animate-pulse bg-emerald-500'
                    : 'bg-claude-faint'
                }`}
              />
              <span className="font-semibold text-claude-text">@{m.name}</span>
              <span className="text-claude-faint">{m.agentType}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-y-auto p-3">
        {subTab === 'stream' ? (
          activeTeam.messages.length === 0 ? (
            <div className="py-12 text-center text-xs text-claude-muted">
              成员之间还没有消息
            </div>
          ) : (
            <div className="space-y-3">
              {activeTeam.messages.map((m) => (
                <div
                  key={m.id}
                  data-quotable="true"
                  data-quote-type="teammate_message"
                  data-quote-source={`队友 @${m.from} → @${m.to}`}
                  className="select-text rounded-xl border border-claude-border bg-claude-bg/55 p-3 shadow-sm"
                >
                  <div className="mb-1.5 flex items-center justify-between text-2xs">
                    <div className="flex items-center gap-1 font-semibold text-claude-text">
                      <MessageSquare className="h-3 w-3 text-claude-muted" />
                      <span>@{m.from}</span>
                      <ArrowRight className="h-3 w-3 text-claude-faint" />
                      <span>@{m.to}</span>
                    </div>
                    <span className="text-2xs text-claude-faint">
                      {new Date(m.timestamp).toLocaleTimeString('zh-CN', {
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                    </span>
                  </div>

                  {m.summary && (
                    <div className="mb-1 inline-block rounded bg-claude-accent/10 px-1.5 py-0.5 text-2xs font-medium text-claude-accent">
                      {m.summary}
                    </div>
                  )}

                  <MarkdownBlock text={m.text} className="text-[13px]" />
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="space-y-2.5">
            {activeTeam.tasks.length === 0 ? (
              <div className="py-12 text-center text-xs text-claude-muted">
                还没有任务
              </div>
            ) : (
              activeTeam.tasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-xl border border-claude-border bg-claude-bg/55 p-3"
                >
                  <div className="flex items-start gap-2">
                    {task.status === 'completed' ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                    ) : task.status === 'in_progress' ? (
                      <Clock className="mt-0.5 h-4 w-4 shrink-0 animate-pulse text-claude-accent" />
                    ) : (
                      <Circle className="mt-0.5 h-4 w-4 shrink-0 text-claude-faint" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-claude-text">
                        #{task.id} {task.subject}
                      </div>
                      {task.description && (
                        <p className="mt-1 text-2xs leading-relaxed text-claude-muted">
                          {task.description}
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-2xs">
                        {task.owner && (
                          <span className="rounded bg-claude-elevated px-1.5 py-0.5 font-medium text-claude-text">
                            负责人 @{task.owner}
                          </span>
                        )}
                        {task.blockedBy && task.blockedBy.length > 0 && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-600 dark:text-amber-400">
                            等待 #{task.blockedBy.join('、#')}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
