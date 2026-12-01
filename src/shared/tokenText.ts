/** Shared by the main process (import) and the renderer (live preview of what will be imported). */

export type TokenMode = 'oauth' | 'api_key'

export function maskSecret(token: string): string {
  const clean = token.trim()
  if (clean.length <= 8) return '••••••••'
  return `${clean.slice(0, 5)}••••${clean.slice(-4)}`
}

/**
 * Extracts tokens from pasted text: raw `sk-ant-…` tokens, `.env` lines such as
 * `CLAUDE_CODE_OAUTH_TOKEN=…` / `export ANTHROPIC_API_KEY="…"`, one per line.
 */
export function parseTokenText(raw: string): Array<{ token: string; mode: TokenMode }> {
  const results: Array<{ token: string; mode: TokenMode }> = []
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    line = line.replace(/^export\s+/, '')

    let keyName = ''
    const eq = line.indexOf('=')
    if (eq > 0 && /^[A-Z_][A-Z0-9_]*$/.test(line.slice(0, eq).trim())) {
      keyName = line.slice(0, eq).trim()
      line = line.slice(eq + 1).trim()
    }
    line = line.replace(/^['"]|['"]$/g, '').trim()

    if (keyName && !['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'].includes(keyName)) {
      continue
    }
    if (!/^[A-Za-z0-9._\-]{20,}$/.test(line)) continue

    let mode: TokenMode = 'oauth'
    if (keyName === 'ANTHROPIC_API_KEY' || line.startsWith('sk-ant-api')) {
      mode = 'api_key'
    }
    results.push({ token: line, mode })
  }
  return results
}
