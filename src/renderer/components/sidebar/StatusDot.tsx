import React from 'react'
import type { SessionRunStatus } from '@shared/types'

/**
 * What a chat's dot says, in Claude.app's colors: orange while it waits for you, red when it
 * stopped on an error or the quota, grey and pulsing while it works, blue when it finished and
 * you have not looked yet. A chat with nothing to say has no dot.
 */
export function statusDotFor(
  status: SessionRunStatus,
  unread: boolean
): { label: string; className: string } | null {
  switch (status) {
    case 'waiting_permission':
      return { label: '等待你确认', className: 'bg-amber-500' }
    case 'waiting_question':
      return { label: '等待你回答', className: 'bg-amber-500' }
    case 'error':
      return { label: '上一轮出错', className: 'bg-rose-500' }
    case 'rate_limited':
      return { label: '额度用完，可换号继续', className: 'bg-rose-500' }
    case 'running':
      return { label: '运行中', className: 'bg-claude-muted motion-safe:animate-pulse' }
    default:
      return unread
        ? { label: '已完成，还没看', className: 'bg-blue-500 dark:bg-blue-400' }
        : null
  }
}

export const StatusDot: React.FC<{
  status: SessionRunStatus
  unread: boolean
  className?: string
}> = ({ status, unread, className = '' }) => {
  const dot = statusDotFor(status, unread)
  if (!dot) return null
  return (
    <span
      role="img"
      title={dot.label}
      aria-label={dot.label}
      className={`h-2 w-2 shrink-0 rounded-full ${dot.className} ${className}`}
    />
  )
}
