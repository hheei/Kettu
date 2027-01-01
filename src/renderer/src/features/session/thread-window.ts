import {
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
} from 'react'
import {
  estimateVisibleIndexRange,
  restingWindowConfig,
  type IndexRange,
  type ThreadWindowConfig,
  type VisibleEstimateInput,
} from '@shared/thread-window'
import { isAtRest } from '@renderer/lib/covered'
import { scheduleAfterPaintIdle } from '@renderer/lib/idle-defer'

export {
  advanceGapForViewport,
  computeIdleWindow,
  computeInitialShownFrom,
  DESKTOP_GRID_WINDOW_CONFIG,
  DESKTOP_SPLIT_WINDOW_CONFIG,
  DESKTOP_WINDOW_CONFIG,
  estimateVisibleIndexRange,
  expandWindowForScroll,
  restingWindowConfig,
  WEB_WINDOW_CONFIG,
  windowConfigForPanes,
  type GapViewportDecision,
  type IndexRange,
  type ThreadWindowConfig,
  type VisibleEstimateInput,
} from '@shared/thread-window'

export interface FindVisibleOptions {
  allowHitTest?: boolean
  resting?: boolean
  heightAt?: VisibleEstimateInput['heightAt']
}

/**
 * Finds the visible item index range inside `viewport` without walking off-screen
 * `content-visibility: auto` children. When `allowHitTest` is enabled, probes the viewport's top
 * and bottom edges via `document.elementsFromPoint` (stopping on the first hit at each edge, so
 * the common case takes two O(1) point checks); falls back to height-anchored estimation when
 * hit-testing is disabled, unavailable (e.g. jsdom), or misses all probes.
 *
 * When `resting` is true (a hidden `<AtRest>` slot shifted to `left: -200vw` where
 * `elementsFromPoint` always misses), intentionally walks `content.firstElementChild` in order
 * under `content-visibility: hidden` and stops at the first child below `viewport.bottom`.
 */
export function findVisibleIndexRange(
  viewport: HTMLElement,
  content: HTMLElement,
  keyToIndex: ReadonlyMap<string, number>,
  shownFrom: number,
  totalItems: number,
  { allowHitTest = false, resting = false, heightAt }: FindVisibleOptions = {},
): IndexRange | null {
  const renderedCount = totalItems - shownFrom
  if (renderedCount <= 0) return null

  if (resting) {
    const box = viewport.getBoundingClientRect()
    if (box.height <= 0) return null
    let start = -1
    let end = -1
    let expected = shownFrom
    for (let el = content.firstElementChild; el; el = el.nextElementSibling) {
      const key = el instanceof HTMLElement ? el.dataset.messageId : undefined
      if (!key) continue
      if (keyToIndex.get(key) !== expected) return null
      const rect = el.getBoundingClientRect()
      if (rect.top >= box.bottom) break
      if (rect.bottom > box.top) {
        if (start < 0) start = expected
        end = expected
      }
      expected++
    }
    return start >= 0 ? { start, end } : null
  }

  if (
    allowHitTest &&
    typeof document !== 'undefined' &&
    typeof document.elementsFromPoint === 'function'
  ) {
    const box = viewport.getBoundingClientRect()
    if (box.width > 0 && box.height > 0) {
      const contentBox = content.getBoundingClientRect()
      const x =
        contentBox.width > 0
          ? Math.min(box.right - 1, Math.max(box.left + 1, contentBox.left + contentBox.width / 2))
          : box.left + box.width / 2

      const hitIndexAt = (y: number): number | undefined => {
        const clampedY = Math.min(box.bottom - 1, Math.max(box.top + 1, y))
        for (const hit of document.elementsFromPoint(x, clampedY)) {
          if (!(hit instanceof HTMLElement)) continue
          const item = hit.closest<HTMLElement>('[data-message-id]')
          if (!item || item.parentElement !== content) continue
          const key = item.dataset.messageId
          const idx = key ? keyToIndex.get(key) : undefined
          if (idx !== undefined) return idx
        }
        return undefined
      }

      // Probe from the top edge inward, stepping past top column padding (`pt-8`) or header rows
      // only when the close-to-edge probe misses.
      const topOffsets = [8, 40, box.height * 0.2, box.height * 0.5]
      let minIdx: number | undefined
      for (const dy of topOffsets) {
        if (dy >= box.height) continue
        minIdx = hitIndexAt(box.top + dy)
        if (minIdx !== undefined) break
      }

      // Probe from the bottom edge inward, stepping past bottom column padding (`pb-14`) or tail
      // banners only when the close-to-edge probe misses.
      const bottomOffsets = [8, 64, box.height * 0.2, box.height * 0.5]
      let maxIdx: number | undefined
      for (const dy of bottomOffsets) {
        if (dy >= box.height) continue
        maxIdx = hitIndexAt(box.bottom - dy)
        if (maxIdx !== undefined) break
      }

      if (minIdx !== undefined && maxIdx !== undefined) {
        return minIdx <= maxIdx ? { start: minIdx, end: maxIdx } : { start: maxIdx, end: minIdx }
      }
      if (minIdx !== undefined) return { start: minIdx, end: minIdx }
      if (maxIdx !== undefined) return { start: maxIdx, end: maxIdx }
    }
  }

  return estimateVisibleIndexRange({
    scrollTop: viewport.scrollTop,
    clientHeight: viewport.clientHeight,
    scrollHeight: viewport.scrollHeight,
    shownFrom,
    totalItems,
    heightAt,
  })
}

const WIDTH_BUCKET_PX = 16
const RESTING_IDLE_MS = 600
const DISCLOSURE_TARGET = 'button, [role="button"], summary, details'
const MAX_TOUCHED_KEYS = 64
const MAX_REVEAL_RECOVERY_PASSES = 4

export function widthBucketOf(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0
  return Math.max(WIDTH_BUCKET_PX, Math.round(width / WIDTH_BUCKET_PX) * WIDTH_BUCKET_PX)
}

export function findRenderedItem(column: HTMLElement, itemKey: string): HTMLElement | null {
  if (
    typeof column.querySelector === 'function' &&
    typeof CSS !== 'undefined' &&
    typeof CSS.escape === 'function'
  ) {
    return column.querySelector<HTMLElement>(`:scope > [data-message-id="${CSS.escape(itemKey)}"]`)
  }
  for (const child of column.children) {
    if (child instanceof HTMLElement && child.dataset.messageId === itemKey) return child
  }
  return null
}

export interface ThreadWindowState {
  start: number
  end: number
  widthBucket: number
  heights: ReadonlyMap<string, number>
  restToken?: number
}

export type ThreadWindowAction =
  | ThreadWindowState
  | null
  | ((prev: ThreadWindowState | null) => ThreadWindowState | null)
  | { kind: 'cancelRest'; token: number; keep: ThreadWindowState | null }

/**
 * Reducer for thread virtualization state. Using `useReducer` instead of `useState` avoids React's
 * eager-state cache on dispatch so an urgent reveal-time `cancelRest` replays right after any
 * skipped transition-lane resting eviction during concurrent `baseQueue` rebase.
 */
export function threadWindowReducer(
  state: ThreadWindowState | null,
  action: ThreadWindowAction,
): ThreadWindowState | null {
  if (action && typeof action === 'object' && 'kind' in action) {
    return state?.restToken === action.token ? action.keep : state
  }
  return typeof action === 'function' ? action(state) : action
}

/**
 * Binary-searches direct `[data-message-id]` children (matching `scroll-steady.ts`) to locate the
 * exact vertical range intersecting `view`, returning it only when at least one virtualized
 * placeholder (`data-virtualized-placeholder`) intersects `view`.
 */
function findVisiblePlaceholderRange(
  view: HTMLElement,
  column: HTMLElement,
  keyToIndex: ReadonlyMap<string, number>,
): IndexRange | null {
  const box = view.getBoundingClientRect()
  if (box.height <= 0) return null
  const nodes: HTMLElement[] = []
  for (let el = column.firstElementChild; el; el = el.nextElementSibling) {
    if (el instanceof HTMLElement && el.dataset.messageId) nodes.push(el)
  }
  if (nodes.length === 0) return null
  let lo = 0
  let hi = nodes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (nodes[mid]!.getBoundingClientRect().bottom > box.top) hi = mid
    else lo = mid + 1
  }
  let start = -1
  let end = -1
  let hasPlaceholder = false
  for (let i = lo; i < nodes.length; i++) {
    const el = nodes[i]!
    const rect = el.getBoundingClientRect()
    if (rect.top >= box.bottom) break
    if (rect.bottom <= box.top) continue
    const idx = keyToIndex.get(el.dataset.messageId!)
    if (idx === undefined) continue
    if (start < 0) start = idx
    end = idx
    if (el.hasAttribute('data-virtualized-placeholder')) hasPlaceholder = true
  }
  return hasPlaceholder && start >= 0 ? { start, end } : null
}

export interface RestingElements {
  view: HTMLElement
  column: HTMLElement
  config: (
    base: ThreadWindowConfig,
    visible: IndexRange,
    keyToIndex: ReadonlyMap<string, number>,
  ) => ThreadWindowConfig
  tag: (next: ThreadWindowState) => ThreadWindowState
}

export type RevealRecovery = IndexRange | 'clear'

/** Runs `onRest` once in idle time after `<AtRest>` hides `viewport` and `content`. */
export function useRestingIdle(
  viewport: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  restingRef: RefObject<RestingElements | null>,
  revealVisibleRef: RefObject<RevealRecovery | null>,
  windowStateRef: RefObject<ThreadWindowState | null>,
  windowState: ThreadWindowState | null,
  keyToIndex: ReadonlyMap<string, number>,
  setWindowState: Dispatch<ThreadWindowAction>,
  onRest: () => void,
  onResize: () => void,
): void {
  const stateRef = useRef({
    onRest,
    onResize,
    getWindow: () => windowStateRef.current,
    cancel: null as (() => void) | null,
    touched: new Set<string>(),
    tokenSeq: 0,
    pendingToken: 0,
    recoveryPasses: 0,
    gen: 0,
  })
  useLayoutEffect(() => {
    stateRef.current.onRest = onRest
    stateRef.current.onResize = onResize
    stateRef.current.getWindow = () => windowStateRef.current
  })
  // Reveal lifecycle only (mount / `<Activity mode="visible">`), independent of item updates.
  useLayoutEffect(() => {
    const s = stateRef.current
    s.gen++
    s.recoveryPasses = 0
    const current = windowStateRef.current
    if (s.pendingToken !== 0) {
      const pending = s.pendingToken
      s.pendingToken = 0
      if (current?.restToken !== pending) {
        setWindowState({ kind: 'cancelRest', token: pending, keep: current })
      }
    }
  }, [viewport, content, windowStateRef, setWindowState])
  // Exact placeholder coverage guard on reveal, post-expansion reflow, and store reconnection.
  useLayoutEffect(() => {
    const s = stateRef.current
    if (windowState?.restToken === undefined) {
      s.recoveryPasses = 0
      return
    }
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    const visible = findVisiblePlaceholderRange(view, column, keyToIndex)
    if (!visible) {
      s.recoveryPasses = 0
      return
    }
    if (s.recoveryPasses >= MAX_REVEAL_RECOVERY_PASSES) {
      s.recoveryPasses = 0
      revealVisibleRef.current = 'clear'
    } else {
      s.recoveryPasses++
      revealVisibleRef.current = visible
    }
    try {
      s.onResize()
    } finally {
      revealVisibleRef.current = null
    }
  }, [viewport, content, revealVisibleRef, windowState, keyToIndex])
  // Only an insertion effect outlasts `<Activity mode="hidden">` and cleans up on true unmount.
  useInsertionEffect(() => {
    const s = stateRef.current
    return () => {
      s.cancel?.()
      s.cancel = null
      s.pendingToken = 0
      s.touched.clear()
    }
  }, [])
  useEffect(() => {
    const s = stateRef.current
    s.cancel?.()
    s.cancel = null
    const gen = s.gen
    const view = viewport.current
    const column = content.current
    const onClick = (e: MouseEvent): void => {
      const target = e.target instanceof Element ? e.target.closest(DISCLOSURE_TARGET) : null
      const key = target?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
      if (!key) return
      s.touched.delete(key)
      if (s.touched.size >= MAX_TOUCHED_KEYS) s.touched.delete(s.touched.values().next().value!)
      s.touched.add(key)
    }
    column?.addEventListener('click', onClick, true)
    return () => {
      column?.removeEventListener('click', onClick, true)
      if (!view?.isConnected || !column?.isConnected || !isAtRest(view)) return
      s.cancel = scheduleAfterPaintIdle(() => {
        s.cancel = null
        if (s.gen !== gen || !view.isConnected || !column.isConnected || !isAtRest(view)) return
        restingRef.current = {
          view,
          column,
          config: (base, visible, keyToIndex) =>
            restingWindowConfig(base, visible, keyToIndex, s.touched, s.getWindow()),
          tag: (next) => {
            const token = ++s.tokenSeq
            s.pendingToken = token
            return { ...next, restToken: token }
          },
        }
        try {
          s.onRest()
        } finally {
          restingRef.current = null
        }
      }, RESTING_IDLE_MS)
    }
  }, [viewport, content, restingRef])
}
