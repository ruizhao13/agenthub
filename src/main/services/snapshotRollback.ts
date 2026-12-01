import {
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync
} from 'fs'
import { dirname, join } from 'path'
import type { FileSnapshotPoint } from '@shared/types'
import type { AccountPoolManager } from './accountPool'
import type { SessionIndexService } from './sessionIndex'

export interface RollbackResult {
  ok: boolean
  restoredCount: number
  removedNewCount: number
  errors: string[]
}

export class SnapshotRollbackService {
  private readonly fileHistoryRoot: string
  private readonly safetyBackupRoot: string

  constructor(
    private readonly accountPool: AccountPoolManager,
    private readonly sessionIndex: SessionIndexService
  ) {
    this.fileHistoryRoot = join(accountPool.getClaudeHomeDir(), 'file-history')
    this.safetyBackupRoot = join(
      accountPool.getAppDataRoot(),
      'rollback-safety-backups'
    )
    mkdirSync(this.safetyBackupRoot, { recursive: true })
  }

  public async rollbackToSnapshot(
    sessionId: string,
    messageId: string
  ): Promise<RollbackResult> {
    const detail = await this.sessionIndex.getSessionDetail(sessionId)
    if (!detail) {
      return {
        ok: false,
        restoredCount: 0,
        removedNewCount: 0,
        errors: ['未找到该会话的历史记录文件']
      }
    }

    const targetSnapshot: FileSnapshotPoint | undefined =
      detail.snapshots.find((s) => s.messageId === messageId) ||
      detail.messages.find((m) => m.id === messageId || m.uuid === messageId)
        ?.snapshot ||
      undefined

    if (!targetSnapshot || targetSnapshot.files.length === 0) {
      return {
        ok: false,
        restoredCount: 0,
        removedNewCount: 0,
        errors: ['未找到该轮次关联的文件快照备份']
      }
    }

    return this.applySnapshotPoint(targetSnapshot)
  }

  public applySnapshotPoint(snapshot: FileSnapshotPoint): RollbackResult {
    const sessionHistoryDir = join(this.fileHistoryRoot, snapshot.sessionId)
    const stampDir = join(
      this.safetyBackupRoot,
      `${snapshot.sessionId}_${Date.now()}`
    )
    mkdirSync(stampDir, { recursive: true })

    let restoredCount = 0
    let removedNewCount = 0
    const errors: string[] = []

    for (const file of snapshot.files) {
      try {
        // Save pre-rollback safety copy if target currently exists
        if (existsSync(file.absPath)) {
          const safeName = file.relPath.replace(/[\\/]/g, '__')
          copyFileSync(file.absPath, join(stampDir, safeName))
        }

        if (file.backupFileName === null) {
          // Version 1 null backup means file did NOT exist prior to this turn -> remove newly created file
          if (existsSync(file.absPath)) {
            rmSync(file.absPath, { force: true })
            removedNewCount++
          }
        } else {
          const backupPath = join(sessionHistoryDir, file.backupFileName)
          if (!existsSync(backupPath)) {
            errors.push(`备份文件缺失: ${file.relPath} (${file.backupFileName})`)
            continue
          }
          mkdirSync(dirname(file.absPath), { recursive: true })
          copyFileSync(backupPath, file.absPath)
          restoredCount++
        }
      } catch (err: any) {
        errors.push(`${file.relPath}: ${err?.message || String(err)}`)
      }
    }

    return {
      ok: errors.length === 0,
      restoredCount,
      removedNewCount,
      errors
    }
  }
}
