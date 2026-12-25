// Upstream candidate: Twake Space has a floating window of a fixed size, for a frame. This one takes the height of its
// content (a call shows more or fewer controls as it goes) and keeps the corner it was put in.
import { Expand, Narrow } from '@linagora/twake-icons'
import { IconButton, Paper, SIDEBAR_MOBILE_HEIGHT, styled, SvgIcon, Tooltip, Typography } from '@linagora/twake-mui'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { fit, parseCorner, START, type Corner, type Size } from './corner.js'

/**
 * The window in a frame of its own size, which the page around places: it fills the frame, says how high it is, and
 * how far the person drags it.
 */
export interface CallWindowDock {
  /** The height the window takes, in px; 0 once it shows nothing. */
  onSize(height: number): void
  /** A move to the right and down, in px of the screen. */
  onMove(dx: number, dy: number): void
}
export const CallWindowDockContext = createContext<CallWindowDock | null>(null)

const STORAGE_KEY = 'twakephone.callWindow'
const TOP_BAR = 48
const STEP = 24

const ARROWS: Record<string, [right: number, bottom: number]> = { ArrowLeft: [STEP, 0], ArrowRight: [-STEP, 0], ArrowUp: [0, STEP], ArrowDown: [0, -STEP] }

/** What the window takes and where it may go: under the top bar, above the navigation a narrow screen has at the bottom. */
const measure = (el: HTMLElement): { size: Size; area: Size } => {
  const { width, height } = el.getBoundingClientRect()
  const navigation = parseFloat(getComputedStyle(el).marginBottom) || 0
  return { size: { width, height }, area: { width: window.innerWidth, height: window.innerHeight - TOP_BAR - navigation } }
}

const kept = (): Corner => {
  try {
    return parseCorner(localStorage.getItem(STORAGE_KEY)) ?? START
  } catch {
    return START
  }
}

const keep = (corner: Corner) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(corner))
  } catch {
    // private mode: the place lasts for the page
  }
}

const Frame = styled(Paper, { shouldForwardProp: prop => prop !== 'expanded' && prop !== 'quiet' && prop !== 'docked' })<{ expanded: boolean; quiet: boolean; docked: boolean }>(({ theme, expanded, quiet, docked }) => ({
  position: docked ? 'static' : 'fixed',
  // Under the dialogs of the page, which ask something of the person.
  zIndex: theme.zIndex.modal - 1,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
  color: theme.vars.palette.text.primary,
  backgroundColor: theme.vars.palette.background.default,
  backgroundImage: 'none',
  ...(docked
    ? { width: '100%', borderRadius: 0 }
    : expanded
    ? { top: TOP_BAR, left: 0, right: 0, bottom: 0, borderRadius: 0 }
    : {
        width: 'min(360px, 100vw)',
        marginBottom: `var(${SIDEBAR_MOBILE_HEIGHT}, 0px)`,
        maxHeight: `calc(100dvh - ${TOP_BAR + START.bottom + 8}px - var(${SIDEBAR_MOBILE_HEIGHT}, 0px))`,
        borderRadius: 16,
        // The place kept is one of a large screen: on a small one, the window has the width of the page.
        [theme.breakpoints.down('sm')]: { width: 'calc(100vw - 16px)', right: '8px !important' }
      }),
  ...(quiet ? { pointerEvents: 'none' } : {})
}))

const Header = styled('div')({
  display: 'flex',
  alignItems: 'center',
  flex: '0 0 auto',
  height: 44,
  paddingLeft: 16,
  paddingRight: 4,
  userSelect: 'none'
})

const Handle = styled('div')(({ theme }) => ({
  flex: 1,
  minWidth: 0,
  height: '100%',
  display: 'flex',
  alignItems: 'center',
  cursor: 'move',
  touchAction: 'none',
  '&:focus-visible': { outline: `2px solid ${theme.vars.palette.primary.main}`, outlineOffset: -4, borderRadius: 8 }
}))

const Body = styled('div', { shouldForwardProp: prop => prop !== 'expanded' })<{ expanded: boolean }>(({ expanded }) => ({
  flex: '1 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  ...(expanded ? { width: '100%', maxWidth: 480, margin: '0 auto', display: 'flex', flexDirection: 'column', justifyContent: 'safe center' } : {})
}))

/** Every call of the window. It takes the focus when the button that had it goes; the window would cut a ring around it. */
export const CallSections = styled('div')({ '&:focus-visible': { outlineOffset: -4, borderRadius: 16 } })

/** One call of the window. */
export const CallSection = styled('section')({ padding: '8px 20px 20px' })

/**
 * The calls, over the page, which stays usable: dragged by its header (or moved with the arrow keys), or as large as
 * the page. Its place is kept in this browser. Dark on a light page too, as the calls of Twake Chat.
 * `quiet`: a last word once the calls are over, which takes no click from the page.
 */
export const CallWindow = ({ title, labels, quiet = false, children }: { title: string; labels: { move: string; expand: string; reduce: string }; quiet?: boolean; children: ReactNode }) => {
  const frame = useRef<HTMLDivElement>(null)
  // Where the person put it. What it shows grows and the page shrinks: it is brought back on screen as it is drawn, and
  // returns to this place as soon as it can.
  const [chosen, setChosen] = useState(kept)
  const [bounds, setBounds] = useState<ReturnType<typeof measure> | null>(null)
  const [large, setExpanded] = useState(false)
  const dock = useContext(CallWindowDockContext)
  const expanded = large && !quiet && !dock
  const drag = useRef<{ x: number; y: number; from: Corner; to?: Corner } | null>(null)

  const place = (next: Corner) => (bounds ? fit(next, bounds.size, bounds.area) : next)
  const corner = place(chosen)

  useLayoutEffect(() => {
    const el = frame.current
    if (!el || !dock) return
    const tell = () => dock.onSize(Math.ceil(el.getBoundingClientRect().height))
    tell()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(tell)
    observer?.observe(el)
    return () => {
      observer?.disconnect()
      dock.onSize(0)
    }
  }, [dock])

  useLayoutEffect(() => {
    const el = frame.current
    if (!el || expanded || dock) return
    const update = () => setBounds(measure(el))
    update()
    window.addEventListener('resize', update)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(el)
    return () => {
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [expanded, dock])

  const start = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    // Docked, the frame moves under the pointer: only the screen says how far the pointer went.
    drag.current = dock ? { x: e.screenX, y: e.screenY, from: corner } : { x: e.clientX, y: e.clientY, from: corner }
  }
  const move = (e: PointerEvent<HTMLElement>) => {
    if (!drag.current) return
    const { x, y, from } = drag.current
    if (dock) {
      dock.onMove(e.screenX - x, e.screenY - y)
      drag.current = { x: e.screenX, y: e.screenY, from }
      return
    }
    drag.current.to = place({ right: from.right + x - e.clientX, bottom: from.bottom + y - e.clientY })
    setChosen(drag.current.to)
  }
  const end = () => {
    // A click on the header moves nothing: the place stays the one chosen before.
    if (drag.current?.to) keep(drag.current.to)
    drag.current = null
  }
  const step = (e: KeyboardEvent) => {
    const by = ARROWS[e.key]
    if (!by) return
    e.preventDefault()
    if (dock) return dock.onMove(-by[0], -by[1])
    const next = place({ right: corner.right + by[0], bottom: corner.bottom + by[1] })
    setChosen(next)
    keep(next)
  }

  // Escape reduces the call screen. Nothing hangs up on a key.
  useEffect(() => {
    if (!expanded) return
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && setExpanded(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded])

  const size = expanded ? labels.reduce : labels.expand
  const heading = (
    <Typography variant="subtitle2" component="span" color="textSecondary" noWrap>
      {title}
    </Typography>
  )
  return (
    <Frame ref={frame} data-theme="dark" elevation={8} expanded={expanded} quiet={quiet} docked={!!dock} role="region" aria-label={title} data-testid="call-window" {...(expanded || dock ? {} : { style: corner })}>
      {quiet ? null : (
        <Header>
          {expanded ? (
            <span className="u-flex-grow-1">{heading}</span>
          ) : (
            <Handle role="button" tabIndex={0} aria-label={labels.move} onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onKeyDown={step}>
              {heading}
            </Handle>
          )}
          {dock ? null : (
            <Tooltip title={size}>
              <IconButton size="small" aria-label={size} onClick={() => setExpanded(v => !v)}>
                <SvgIcon component={expanded ? Narrow : Expand} inheritViewBox fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
        </Header>
      )}
      <Body expanded={expanded}>{children}</Body>
    </Frame>
  )
}
