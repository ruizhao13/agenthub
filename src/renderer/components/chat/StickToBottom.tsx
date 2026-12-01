import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown } from 'lucide-react'

/** Scrolling back down to within this distance of the bottom starts following again. */
const REATTACH_PX = 48
/** The "back to bottom" button only shows once the bottom is this far out of view. */
const SHOW_BUTTON_PX = 160
/** Layout changes this soon after a click on a button inside the chat are the reader's own. */
const OWN_TOGGLE_MS = 300

export interface StickToBottom {
  /** The reader has left the bottom: show the "back to bottom" button. */
  isAway: boolean
  /** Something new arrived since the reader left the bottom. */
  hasNewContent: boolean
  /** Scroll to the bottom and follow new content again. */
  scrollToBottom: () => void
}

/** True if a wheel-up over `target` scrolls an inner box (a code block, tool output) instead of `root`. */
function innerBoxScrollsUp(target: EventTarget | null, root: HTMLElement): boolean {
  let node = target instanceof Element ? target : null
  while (node && node !== root) {
    if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight) {
      const { overflowY } = getComputedStyle(node)
      if (overflowY === 'auto' || overflowY === 'scroll') return true
    }
    node = node.parentElement
  }
  return false
}

/**
 * Chat auto-scroll that behaves like the official Claude desktop app:
 * - new content is followed only while the reader is at the bottom;
 * - scrolling up in any way (wheel, trackpad, keys, scrollbar) stops following, and nothing
 *   pulls the reader back until they scroll down to the bottom again or press the button;
 * - when `sentKey` changes (the user sent a message), or the pane is shown again (switching
 *   tabs), it jumps to the latest content and follows again;
 * - while text in the chat is selected it holds still, so the selection and its quote button
 *   stay put; opening or closing a card keeps the clicked card where it is.
 * Following is driven by a ResizeObserver, so anything that grows after render (streamed
 * text, thinking, tool cards, images) is followed too.
 */
export function useStickToBottom(
  scrollRef: React.RefObject<HTMLElement>,
  contentRef: React.RefObject<HTMLElement>,
  opts: { sentKey: string | null; contentDeps: React.DependencyList }
): StickToBottom {
  const [isAway, setIsAway] = useState(false)
  const [hasNewContent, setHasNewContent] = useState(false)
  // Scroll bookkeeping changes on every scroll event, so it lives in a ref, not in state.
  const st = useRef({
    stuck: true, // following the bottom
    selecting: false, // text inside the chat is selected
    lastTop: 0,
    lastHeight: 0,
    lastViewport: 0, // 0 while the pane is hidden behind another tab
    ownToggleAt: -Infinity,
    away: false,
    hasNew: false
  }).current

  const sync = useCallback((): void => {
    const el = scrollRef.current
    if (!el || el.clientHeight === 0) return
    const following = st.stuck && !st.selecting
    const away =
      !following && el.scrollHeight - el.scrollTop - el.clientHeight > SHOW_BUTTON_PX
    if (away !== st.away) {
      st.away = away
      setIsAway(away)
    }
    if (following && st.hasNew) {
      st.hasNew = false
      setHasNewContent(false)
    }
  }, [])

  /** Jump to the very bottom, without animation. */
  const pin = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    st.lastTop = el.scrollTop
    st.lastHeight = el.scrollHeight
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content) return

    const onScroll = (): void => {
      if (el.clientHeight === 0) return
      const top = el.scrollTop
      const height = el.scrollHeight
      const dist = height - top - el.clientHeight
      if (top < st.lastTop - 0.5) {
        // Moved up. Content shrinking under a reader at the bottom also lowers scrollTop
        // (the browser clamps it), but then the reader is still at the bottom.
        if (!(height < st.lastHeight && dist <= 1)) st.stuck = false
      } else if (top > st.lastTop + 0.5) {
        // Came back down to the bottom. The reply may have grown since the scroll itself was
        // laid out, so reaching the bottom as last seen counts too.
        const distToLastSeenBottom = st.lastHeight - top - el.clientHeight
        if (Math.min(dist, distToLastSeenBottom) <= REATTACH_PX) st.stuck = true
      }
      st.lastTop = top
      st.lastHeight = height
      sync()
    }

    // Wheel and trackpad: stop following as the gesture starts, before its first scroll
    // frame, so a streamed update arriving in between cannot snap the reader back.
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY >= 0 || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
      if (el.scrollTop <= 0 || innerBoxScrollsUp(e.target, el)) return
      st.stuck = false
      sync()
    }

    const onSelectionChange = (): void => {
      const sel = document.getSelection()
      const selecting = Boolean(
        sel && !sel.isCollapsed && (el.contains(sel.anchorNode) || el.contains(sel.focusNode))
      )
      if (selecting === st.selecting) return
      st.selecting = selecting
      if (!selecting && st.stuck) pin()
      sync()
    }

    const onClick = (e: MouseEvent): void => {
      if (e.target instanceof Element && e.target.closest('button, summary, [role="button"]')) {
        st.ownToggleAt = performance.now()
      }
    }

    const ro = new ResizeObserver(() => {
      const viewport = el.clientHeight
      if (viewport === 0) {
        st.lastViewport = 0 // hidden: another tab is showing
        return
      }
      // First layout, or shown again after switching tabs: land on the latest content,
      // whatever was clicked just before
      const shown = st.lastViewport === 0
      st.lastViewport = viewport
      if (shown || el.scrollHeight <= viewport + 1) st.stuck = true
      const ownToggle = !shown && performance.now() - st.ownToggleAt < OWN_TOGGLE_MS
      if (st.stuck && !st.selecting && !ownToggle) {
        pin()
      } else {
        // The reader opened or closed a card: leave it where it is, and stop following if
        // that pushed the bottom out of view.
        if (ownToggle && st.stuck) {
          st.stuck = el.scrollHeight - el.scrollTop - viewport <= REATTACH_PX
        }
        // Remember where layout left us (scroll anchoring may have moved it), so the next
        // scroll event is not mistaken for the reader moving.
        st.lastTop = el.scrollTop
        st.lastHeight = el.scrollHeight
      }
      sync()
    })
    ro.observe(el)
    ro.observe(content)

    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    content.addEventListener('click', onClick, true)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      ro.disconnect()
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      content.removeEventListener('click', onClick, true)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [])

  // The user sent a message: show it and follow the reply.
  useLayoutEffect(() => {
    if (opts.sentKey == null) return
    st.stuck = true
    pin()
    sync()
  }, [opts.sentKey])

  // New content while the reader is away: the button says "有新内容".
  useEffect(() => {
    if ((st.stuck && !st.selecting) || st.hasNew) return
    st.hasNew = true
    setHasNewContent(true)
  }, opts.contentDeps)

  const scrollToBottom = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    if (st.selecting) {
      document.getSelection()?.removeAllRanges()
      st.selecting = false
    }
    st.stuck = true
    sync()
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollTo({ top: el.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' })
  }, [])

  return { isAway, hasNewContent, scrollToBottom }
}

/** Floating "back to bottom" pill. Render it right after the chat's scroll area. */
export const JumpToBottomButton: React.FC<{
  visible: boolean
  hasNewContent: boolean
  onClick: () => void
}> = ({ visible, hasNewContent, onClick }) => (
  <div className="relative h-0 shrink-0">
    <button
      type="button"
      onClick={(e) => {
        e.currentTarget.blur() // it hides itself next; don't leave focus on a hidden button
        onClick()
      }}
      tabIndex={visible ? 0 : -1}
      aria-hidden={!visible}
      title="回到底部"
      aria-label={hasNewContent ? '有新内容，回到底部' : '回到底部'}
      className={`absolute bottom-3 left-1/2 z-10 inline-flex h-8 -translate-x-1/2 items-center justify-center gap-1.5 rounded-full border border-claude-border bg-claude-surface text-xs text-claude-text shadow-md transition duration-150 hover:bg-claude-elevated ${
        hasNewContent ? 'px-3' : 'w-8'
      } ${visible ? 'opacity-100' : 'pointer-events-none translate-y-1 opacity-0'}`}
    >
      <ArrowDown className="h-3.5 w-3.5 shrink-0" />
      {hasNewContent && <span>有新内容</span>}
    </button>
  </div>
)
