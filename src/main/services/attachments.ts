import { app } from 'electron'
import { randomUUID } from 'crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { basename, extname, join } from 'path'
import type { FileAttachment, ImageAttachment, PickedAttachment } from '@shared/types'
import { MAX_INLINE_IMAGE_BYTES, MAX_SAVED_FILE_BYTES } from '@shared/attachments'

/** The pictures Claude takes inline, by file extension. */
const INLINE_IMAGE_BY_EXT: Record<string, ImageAttachment['mediaType']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomUUID().slice(0, 8)}`
}

/** A file or folder on this Mac as an attachment; null when it is not there (any more). */
function describePath(path: string): FileAttachment | null {
  try {
    const st = statSync(path)
    return {
      id: newId('file'),
      name: basename(path) || path,
      path,
      ...(st.isDirectory() ? { isDirectory: true } : {})
    }
  } catch {
    return null
  }
}

/** Dropped or pasted files that have a path, in the same order; missing ones are left out. */
export function describeAttachmentPaths(paths: unknown): FileAttachment[] {
  if (!Array.isArray(paths)) return []
  return paths.flatMap((p) => {
    const file = typeof p === 'string' && p ? describePath(p) : null
    return file ? [file] : []
  })
}

/**
 * What the attach dialog returned: pictures Claude can take inline are read for sending (as a
 * dragged picture is), everything else, folders included, goes by its path.
 */
export function pickedAttachments(paths: string[]): PickedAttachment[] {
  return paths.flatMap((path): PickedAttachment[] => {
    const file = describePath(path)
    if (!file) return []
    const mediaType = file.isDirectory ? undefined : INLINE_IMAGE_BY_EXT[extname(path).toLowerCase()]
    if (mediaType) {
      try {
        if (statSync(path).size <= MAX_INLINE_IMAGE_BYTES) {
          const dataBase64 = readFileSync(path).toString('base64')
          return [{ kind: 'image', image: { id: newId('img'), name: file.name, mediaType, dataBase64 } }]
        }
      } catch {
        // Unreadable here: attached by path, and Claude Code says what it finds
      }
    }
    return [{ kind: 'file', file }]
  })
}

/** A file name from a pasted item's type, when it has no name of its own. */
function fallbackName(mimeType: string): string {
  const sub = (mimeType.split('/')[1] || '').split(/[+;]/)[0].replace(/[^a-z0-9]/gi, '')
  return sub ? `pasted.${sub === 'plain' ? 'txt' : sub}` : 'pasted'
}

/**
 * Keeps data that has no file on this Mac (dragged from a web page, some pasted content) so
 * Claude Code can read it by path, as Claude.app does with its pending uploads. The copies stay
 * in AgentHub's folder; nothing deletes them on its own.
 */
export function savePastedFile(
  data: unknown,
  mimeType: unknown,
  name: unknown
): { file?: FileAttachment; error?: string } {
  if (!(data instanceof Uint8Array)) return { error: '没读到要附上的内容' }
  if (data.byteLength > MAX_SAVED_FILE_BYTES) {
    return { error: '这个内容超过 50 MB，没有附上' }
  }
  const safeName =
    basename(typeof name === 'string' ? name : '')
      .replace(/[\0/:\\]/g, '_')
      .trim() || fallbackName(typeof mimeType === 'string' ? mimeType : '')
  try {
    const dir = join(app.getPath('userData'), 'pasted-files')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${randomUUID()}-${safeName}`)
    writeFileSync(path, data)
    return { file: { id: newId('file'), name: safeName, path } }
  } catch (err: any) {
    return { error: `存不下这个附件：${err?.message || String(err)}` }
  }
}
