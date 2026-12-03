import type { FileAttachment, ImageAttachment } from './types'

/**
 * Files travel to Claude the way Claude.app sends them: `@"<absolute path>"` mentions in front of
 * the prompt, a space apart, then a newline and the message. Claude Code reads each one itself
 * before the turn (a text file's contents, a picture, a folder's listing, a PDF), so nothing is
 * uploaded. The transcript keeps the mentions, and reopening a chat from either app turns them
 * back into attachments.
 */

/** Pictures Claude takes inline, as in Claude.app; other images (SVG, HEIC, TIFF…) go by path. */
export const INLINE_IMAGE_TYPES: ReadonlyArray<ImageAttachment['mediaType']> = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
]

/**
 * Pictures up to this size go inline, as in Claude.app: Claude Code shrinks big ones itself (a
 * 7.7 MB PNG went out as a 0.5 MB JPEG), while a mention of one that big is left unread.
 */
export const MAX_INLINE_IMAGE_BYTES = 50 * 1024 * 1024

/** As in Claude.app: dropped or pasted data that has no file is saved up to this size. */
export const MAX_SAVED_FILE_BYTES = 50 * 1024 * 1024

/** A folder's mention ends in "/", as Claude.app writes it. */
function mention(f: FileAttachment): string {
  const path = f.isDirectory && !f.path.endsWith('/') ? `${f.path}/` : f.path
  return `@"${path}"`
}

/** The prompt text with the files' mentions in front. */
export function withFileMentions(text: string, files: FileAttachment[]): string {
  if (files.length === 0) return text
  // A path holding a double quote can't sit inside one: such a file is named on a line of its own
  const quoted = files.filter((f) => !f.path.includes('"')).map(mention)
  const named = files.filter((f) => f.path.includes('"')).map((f) => `附件：${f.path}`)
  const head = [quoted.join(' '), ...named].filter(Boolean).join('\n')
  return text ? `${head}\n${text}` : head
}

const LEADING_MENTION = /^@"([^"\n]+)"[^\S\n]*/

function nameOf(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path
}

/** Splits the `@"path"` mentions at the start of a recorded prompt off its text. */
export function splitFileMentions(raw: string): { files: FileAttachment[]; text: string } {
  const files: FileAttachment[] = []
  let rest = raw
  for (let m = LEADING_MENTION.exec(rest); m; m = LEADING_MENTION.exec(rest)) {
    const isDirectory = m[1].length > 1 && m[1].endsWith('/')
    const path = isDirectory ? m[1].replace(/\/+$/, '') : m[1]
    files.push({
      id: `restored_file_${files.length}`,
      name: nameOf(path),
      path,
      ...(isDirectory ? { isDirectory: true } : {})
    })
    rest = rest.slice(m[0].length)
  }
  return files.length > 0 ? { files, text: rest.replace(/^\s+/, '') } : { files, text: raw }
}

/**
 * For Gemini and Codex, whose CLIs take no file attachments: a note after the prompt with the
 * paths to open. Their agents read the files with their own tools.
 */
export function filePathsNote(files: FileAttachment[]): string {
  if (files.length === 0) return ''
  const folders = files.filter((f) => f.isDirectory).length
  const plain = files.length - folders
  const what = [plain ? `${plain} 个文件` : '', folders ? `${folders} 个文件夹` : '']
    .filter(Boolean)
    .join('、')
  const lines = files.map((f) => (f.isDirectory ? `${f.path}/` : f.path))
  return `（附带了 ${what}，请按路径打开查看：\n${lines.join('\n')}）`
}
