import type { QuoteItem } from './types'

/**
 * How quotes travel in a prompt, for Claude and for Gemini/Codex alike: each quoted passage in a
 * `<quoted_context>` block, the user's comment on it (if any) right after it in a
 * `<quote_comment>` block, then the message itself. The transcript keeps this text, so it is
 * parsed back into quotes and comments when a chat is reopened.
 */
export function buildQuotedPrompt(text: string, quotes: QuoteItem[]): string {
  const blocks = quotes.map((q) => {
    const attrs = [`source="${q.sourceLabel.replace(/"/g, "'")}"`, `type="${q.sourceType}"`]
    if (q.filePath) attrs.push(`file="${q.filePath.replace(/"/g, "'")}"`)
    if (q.lineRange) attrs.push(`lines="${q.lineRange.replace(/"/g, "'")}"`)
    const quote = `<quoted_context ${attrs.join(' ')}>\n${q.text}\n</quoted_context>`
    const comment = q.comment?.trim()
    return comment ? `${quote}\n<quote_comment>\n${comment}\n</quote_comment>` : quote
  })
  if (blocks.length === 0) return text.trim()
  return `${blocks.join('\n\n')}\n\n${text.trim()}`.trim()
}

const QUOTE_BLOCK =
  /<quoted_context\s+source="([^"]*)"(?:\s+type="([^"]*)")?(?:\s+file="([^"]*)")?(?:\s+lines="([^"]*)")?\s*>\n?([\s\S]*?)\n?<\/quoted_context>\s*(?:<quote_comment>\n?([\s\S]*?)\n?<\/quote_comment>\s*)?/g

/** Splits the quote blocks (with their comments) off a recorded prompt. */
export function parseQuotedPrompt(rawText: string): { cleanText: string; quotes: QuoteItem[] } {
  const quotes: QuoteItem[] = []
  let idx = 0
  const cleanText = rawText
    .replace(QUOTE_BLOCK, (_m, sourceLabel, sourceType, filePath, lineRange, body, comment) => {
      quotes.push({
        id: `restored_quote_${idx++}`,
        sourceLabel: sourceLabel || 'Quote',
        sourceType: (sourceType as QuoteItem['sourceType']) || 'assistant_message',
        filePath: filePath || undefined,
        lineRange: lineRange || undefined,
        text: String(body || '').trim(),
        ...(comment && String(comment).trim() ? { comment: String(comment).trim() } : {})
      })
      return ''
    })
    .trim()
  return { cleanText, quotes }
}
