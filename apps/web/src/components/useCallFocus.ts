import { useCallback, useEffect, useRef } from 'react'

const isLost = (el: Element | null) => !el || el === document.body

/**
 * Keeps the keyboard in the call window while calls go on, and gives it back once they are over. The buttons of a call
 * come and go with its state: the browser then puts the focus at the top of the page. A pointer has no place to keep,
 * and giving the focus back to a field would open the keyboard of a touch screen.
 */
export const useCallFocus = (going: boolean) => {
  const region = useRef<HTMLDivElement>(null)
  const last = useRef<HTMLElement | null>(null)
  const before = useRef<HTMLElement | null>(null)

  useEffect(() => {
    let pointer = false
    const inWindow = (el: EventTarget | null) => el instanceof HTMLElement && !!region.current?.closest('[role="region"]')?.contains(el)
    const onFocus = (e: FocusEvent) => {
      if (!inWindow(e.target)) {
        last.current = null
        return
      }
      // From nowhere when a button of the call has gone: the person was in the window already.
      if (!last.current && !inWindow(e.relatedTarget)) before.current = e.relatedTarget as HTMLElement | null
      if (!pointer) last.current = e.target as HTMLElement
    }
    const onKey = () => {
      pointer = false
      if (inWindow(document.activeElement)) last.current = document.activeElement as HTMLElement
    }
    const onPointer = () => {
      pointer = true
      last.current = null
    }
    document.addEventListener('focusin', onFocus)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPointer, true)
    return () => {
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPointer, true)
    }
  }, [])

  const keepFocus = useCallback(() => {
    const el = last.current
    if (!el) return
    const active = document.activeElement
    if (!going) {
      if (!isLost(active) && !region.current?.contains(active)) return
      last.current = null
      const back = before.current?.isConnected ? before.current : document.getElementById('main')
      back?.focus()
    } else if (isLost(active)) {
      // Off while its action is under way: it has the focus again once it is back.
      if (!el.isConnected) region.current?.focus()
      else if (!el.matches(':disabled')) el.focus()
    }
  }, [going])
  useEffect(keepFocus)
  return { region, keepFocus }
}
