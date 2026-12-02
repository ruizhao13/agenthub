import React, { useEffect, useState } from 'react'
import { Quote } from 'lucide-react'
import type { QuoteSourceType } from '@shared/types'
import { useWorkbenchStore } from '@renderer/store/useWorkbenchStore'

interface FloatingSelection {
  top: number
  left: number
  text: string
  sourceType: QuoteSourceType
  sourceLabel: string
  filePath?: string
  lineRange?: string
}

function findClosestQuotable(node: Node | null): HTMLElement | null {
  if (!node) return null
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement)
      : node.parentElement
  return el ? (el.closest('[data-quotable="true"]') as HTMLElement | null) : null
}

function detectDiffLineRange(range: Range, container: HTMLElement): string | undefined {
  const lineEls = Array.from(
    container.querySelectorAll<HTMLElement>('[data-diff-line]')
  )
  if (lineEls.length === 0) return undefined

  const touched: number[] = []
  for (const el of lineEls) {
    if (range.intersectsNode(el)) {
      const n = parseInt(el.dataset.diffLine || '', 10)
      if (!Number.isNaN(n) && n > 0) touched.push(n)
    }
  }
  if (touched.length === 0) return undefined
  const min = Math.min(...touched)
  const max = Math.max(...touched)
  return min === max ? `L${min}` : `L${min}-L${max}`
}

export const SelectionQuotePopover: React.FC = () => {
  const [floating, setFloating] = useState<FloatingSelection | null>(null)
  const focusedPaneTabId = useWorkbenchStore((s) => s.focusedPaneTabId)
  const activeTabId = useWorkbenchStore((s) => s.activeTabId)
  const addQuoteToTab = useWorkbenchStore((s) => s.addQuoteToTab)

  useEffect(() => {
    const evaluateSelection = (): void => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setFloating(null)
        return
      }

      const text = sel.toString().trim()
      if (!text || text.length < 2) {
        setFloating(null)
        return
      }

      const range = sel.getRangeAt(0)
      const quotable =
        findClosestQuotable(range.startContainer) ||
        findClosestQuotable(range.endContainer)

      if (!quotable) {
        setFloating(null)
        return
      }

      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setFloating(null)
        return
      }

      const sourceType =
        (quotable.dataset.quoteType as QuoteSourceType) || 'assistant_message'
      const sourceLabel = quotable.dataset.quoteSource || '引用片段'
      const filePath = quotable.dataset.quoteFile || undefined
      const lineRange =
        quotable.dataset.quoteLines ||
        (sourceType === 'git_diff'
          ? detectDiffLineRange(range, quotable)
          : undefined)

      const clampedLeft = Math.min(
        window.innerWidth - 110,
        Math.max(40, rect.left + rect.width / 2)
      )
      const clampedTop = Math.max(12, rect.top - 38)

      setFloating({
        top: clampedTop,
        left: clampedLeft,
        text: text.slice(0, 6000),
        sourceType,
        sourceLabel:
          filePath && lineRange ? `${filePath}:${lineRange}` : sourceLabel,
        filePath,
        lineRange
      })
    }

    const handleMouseUp = (): void => {
      requestAnimationFrame(evaluateSelection)
    }

    const handleScrollOrKey = (e: Event): void => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      setFloating(null)
    }

    document.addEventListener('mouseup', handleMouseUp)
    document.addEventListener('scroll', handleScrollOrKey, true)
    document.addEventListener('keydown', handleScrollOrKey)

    return () => {
      document.removeEventListener('mouseup', handleMouseUp)
      document.removeEventListener('scroll', handleScrollOrKey, true)
      document.removeEventListener('keydown', handleScrollOrKey)
    }
  }, [])

  if (!floating) return null

  const handleInsertQuote = (e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    const targetTabId = focusedPaneTabId || activeTabId
    const quoteId = targetTabId
      ? addQuoteToTab(targetTabId, {
          sourceType: floating.sourceType,
          sourceLabel: floating.sourceLabel,
          filePath: floating.filePath,
          lineRange: floating.lineRange,
          text: floating.text
        })
      : null
    window.getSelection()?.removeAllRanges()
    setFloating(null)

    // Straight into the new quote's comment box (it renders on the next frame), like Claude.app
    requestAnimationFrame(() => {
      const comment =
        quoteId &&
        document.querySelector<HTMLTextAreaElement>(`textarea[data-quote-comment="${quoteId}"]`)
      const target =
        comment ||
        document.querySelector<HTMLTextAreaElement>(`textarea[data-composer-tab="${targetTabId}"]`)
      target?.focus()
    })
  }

  return (
    <div
      style={{
        position: 'fixed',
        top: floating.top,
        left: floating.left,
        transform: 'translateX(-50%)',
        zIndex: 9999
      }}
    >
      <button
        type="button"
        onMouseDown={handleInsertQuote}
        className="flex items-center gap-1.5 rounded-full bg-claude-text px-3 py-1.5 text-xs font-medium text-claude-bg shadow-lg ring-1 ring-black/10 transition hover:bg-claude-accent hover:text-white active:scale-95"
      >
        <Quote className="h-3.5 w-3.5" />
        <span>引用</span>
      </button>
    </div>
  )
}
