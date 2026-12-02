/**
 * AgentHub may be started from inside a Claude Code session (a Claude chat that ran it, or that
 * chat's terminal). It then inherits that session's variables: who is calling
 * (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`), the session's id and message channel, "this is a child
 * session", its effort, and so on. Every turn, terminal and tool AgentHub starts would pass them on,
 * so AgentHub's turns would be recorded and reported as part of that other session.
 *
 * Dropping them once at startup makes AgentHub behave the same however it was opened. A launch from
 * the Dock never has them, and a user's own variables (a launch from their own terminal) are kept.
 */
const SESSION_VARIABLE =
  /^(CLAUDECODE|CLAUDE_CODE_.+|CLAUDE_AGENT_SDK_.+|CLAUDE_EFFORT|CLAUDE_PID|CLAUDE_PREVIEW_.+|CLAUDE_CONFIG_DIR|MCP_CONNECTION_NONBLOCKING|MCP_SERVER_CONNECTION_BATCH_SIZE|ANTHROPIC_BASE_URL)$/

/** Removes a parent Claude Code session's variables from `env`; returns the names it removed. */
export function dropInheritedClaudeSession(env: NodeJS.ProcessEnv = process.env): string[] {
  // Only a Claude Code session sets these two; without them every variable is the user's own
  if (!env.CLAUDECODE && !env.CLAUDE_CODE_ENTRYPOINT) return []
  const dropped: string[] = []
  for (const key of Object.keys(env)) {
    if (SESSION_VARIABLE.test(key)) {
      delete env[key]
      dropped.push(key)
    }
  }
  return dropped
}
