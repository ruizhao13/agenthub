import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import chokidar, { type FSWatcher } from 'chokidar'
import type {
  AgentTeammate,
  AgentTeamSnapshot,
  AgentTeamTask,
  TeammateMessage
} from '@shared/types'
import type { AccountPoolManager } from './accountPool'

export class AgentTeamsWatcher {
  private readonly teamsRoot: string
  private readonly tasksRoot: string
  private watcher: FSWatcher | null = null
  private debounceTimer: NodeJS.Timeout | null = null

  constructor(accountPool: AccountPoolManager) {
    const claudeHome = accountPool.getClaudeHomeDir()
    this.teamsRoot = join(claudeHome, 'teams')
    this.tasksRoot = join(claudeHome, 'tasks')
    mkdirSync(this.teamsRoot, { recursive: true })
    mkdirSync(this.tasksRoot, { recursive: true })
  }

  public startWatching(onUpdate: (teams: AgentTeamSnapshot[]) => void): void {
    if (this.watcher) return

    this.watcher = chokidar.watch([this.teamsRoot, this.tasksRoot], {
      ignoreInitial: true,
      depth: 4,
      awaitWriteFinish: {
        stabilityThreshold: 180,
        pollInterval: 80
      }
    })

    const trigger = (): void => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => {
        onUpdate(this.listTeams())
      }, 200)
    }

    this.watcher.on('add', trigger).on('change', trigger).on('unlink', trigger)
  }

  public stopWatching(): void {
    if (this.watcher) {
      this.watcher.close().catch(() => {})
      this.watcher = null
    }
  }

  public listTeams(): AgentTeamSnapshot[] {
    const teamNames = new Set<string>()

    if (existsSync(this.teamsRoot)) {
      try {
        for (const name of readdirSync(this.teamsRoot)) {
          if (!name.startsWith('.') && statSync(join(this.teamsRoot, name)).isDirectory()) {
            teamNames.add(name)
          }
        }
      } catch {
        // Ignore
      }
    }

    if (existsSync(this.tasksRoot)) {
      try {
        for (const name of readdirSync(this.tasksRoot)) {
          if (!name.startsWith('.') && statSync(join(this.tasksRoot, name)).isDirectory()) {
            teamNames.add(name)
          }
        }
      } catch {
        // Ignore
      }
    }

    const snapshots: AgentTeamSnapshot[] = []

    for (const teamName of teamNames) {
      const teamDir = join(this.teamsRoot, teamName)
      const taskDir = join(this.tasksRoot, teamName)
      let description: string | undefined
      let leadSessionId: string | undefined
      let updatedAt = 0

      const membersMap = new Map<string, AgentTeammate>()
      const messages: TeammateMessage[] = []
      const tasks: AgentTeamTask[] = []

      const configPath = join(teamDir, 'config.json')
      if (existsSync(configPath)) {
        try {
          const st = statSync(configPath)
          updatedAt = Math.max(updatedAt, st.mtimeMs)
          const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
          description = cfg.description
          leadSessionId = cfg.leadSessionId
          if (Array.isArray(cfg.members)) {
            for (const m of cfg.members) {
              if (!m?.name) continue
              membersMap.set(String(m.name), {
                name: String(m.name),
                agentId: String(m.agentId || m.name),
                agentType: String(m.agentType || 'teammate'),
                model: typeof m.model === 'string' ? m.model : undefined,
                color: typeof m.color === 'string' ? m.color : undefined,
                status: m.isActive === false ? 'idle' : 'active',
                cwd: typeof m.cwd === 'string' ? m.cwd : undefined
              })
            }
          }
        } catch {
          // Ignore malformed team config
        }
      }

      // Parse teammate P2P inbox messages: ~/.claude/teams/<teamName>/inboxes/<recipient>.json
      const inboxesDir = join(teamDir, 'inboxes')
      if (existsSync(inboxesDir)) {
        try {
          const inboxFiles = readdirSync(inboxesDir).filter((f) =>
            f.endsWith('.json')
          )
          for (const file of inboxFiles) {
            const recipient = file.replace(/\.json$/, '')
            const inboxPath = join(inboxesDir, file)
            const st = statSync(inboxPath)
            updatedAt = Math.max(updatedAt, st.mtimeMs)

            const raw = JSON.parse(readFileSync(inboxPath, 'utf8'))
            const list = Array.isArray(raw)
              ? raw
              : Array.isArray(raw?.messages)
                ? raw.messages
                : []

            list.forEach((item: any, idx: number) => {
              const from = String(item?.from || 'teammate')
              const rawText = String(item?.text ?? item?.content ?? '')
              const ts = item?.timestamp
                ? Date.parse(item.timestamp) || st.mtimeMs
                : st.mtimeMs

              // Ensure sender/recipient exist in member roster
              if (!membersMap.has(from)) {
                membersMap.set(from, {
                  name: from,
                  agentId: from,
                  agentType: 'teammate',
                  color: item?.color,
                  status: 'active'
                })
              }
              if (!membersMap.has(recipient)) {
                membersMap.set(recipient, {
                  name: recipient,
                  agentId: recipient,
                  agentType: 'teammate',
                  status: 'active'
                })
              }

              // Filter internal idle heartbeat notifications while updating member status
              if (rawText.trim().startsWith('{')) {
                try {
                  const ctrl = JSON.parse(rawText)
                  if (
                    ctrl?.type === 'idle_notification' ||
                    ctrl?.type === 'teammate_terminated' ||
                    ctrl?.type === 'shutdown_approved'
                  ) {
                    const member = membersMap.get(from)
                    if (member) member.status = 'idle'
                    return
                  }
                  if (ctrl?.type === 'shutdown_request') {
                    messages.push({
                      id: `${teamName}_${recipient}_${idx}`,
                      teamName,
                      from,
                      to: recipient,
                      text: ctrl.reason || '请求结束协作任务 (Shutdown Request)',
                      summary: '协作收尾通知',
                      timestamp: ts,
                      color: item?.color
                    })
                    return
                  }
                } catch {
                  // Normal text starting with {
                }
              }

              if (!rawText.trim()) return
              messages.push({
                id: `${teamName}_${recipient}_${idx}_${ts}`,
                teamName,
                from,
                to: recipient,
                text: rawText,
                summary:
                  typeof item?.summary === 'string' ? item.summary : undefined,
                timestamp: ts,
                color:
                  typeof item?.color === 'string'
                    ? item.color
                    : membersMap.get(from)?.color
              })
            })
          }
        } catch {
          // Ignore inbox read error
        }
      }

      // Parse tasks board: ~/.claude/tasks/<teamName>/*.json
      if (existsSync(taskDir)) {
        try {
          const taskFiles = readdirSync(taskDir).filter(
            (f) => f.endsWith('.json') && !f.startsWith('.')
          )
          for (const tf of taskFiles) {
            const tp = join(taskDir, tf)
            const st = statSync(tp)
            updatedAt = Math.max(updatedAt, st.mtimeMs)
            const parsed = JSON.parse(readFileSync(tp, 'utf8'))
            if (parsed?.status === 'deleted') continue
            tasks.push({
              id: String(parsed?.id || tf.replace(/\.json$/, '')),
              teamName,
              subject: String(parsed?.subject || parsed?.title || `Task ${tf}`),
              description:
                typeof parsed?.description === 'string'
                  ? parsed.description
                  : undefined,
              status:
                parsed?.status === 'completed'
                  ? 'completed'
                  : parsed?.status === 'in_progress'
                    ? 'in_progress'
                    : 'pending',
              owner:
                typeof parsed?.owner === 'string' ? parsed.owner : undefined,
              blockedBy: Array.isArray(parsed?.blockedBy)
                ? parsed.blockedBy.map(String)
                : [],
              activeForm:
                typeof parsed?.activeForm === 'string'
                  ? parsed.activeForm
                  : undefined,
              updatedAt: st.mtimeMs
            })
          }
        } catch {
          // Ignore
        }
      }

      messages.sort((a, b) => a.timestamp - b.timestamp)
      tasks.sort((a, b) => Number(a.id) - Number(b.id))

      if (membersMap.size > 0 || messages.length > 0 || tasks.length > 0) {
        snapshots.push({
          teamName,
          description,
          leadSessionId,
          updatedAt: updatedAt || Date.now(),
          members: [...membersMap.values()],
          messages,
          tasks
        })
      }
    }

    snapshots.sort((a, b) => b.updatedAt - a.updatedAt)
    return snapshots
  }
}
