import { useEffect, useMemo, useRef, useState } from 'react'
import type { SoftCall } from '@twake/softphone'
import { CallPanel } from './components/CallPanel.js'
import { CallWindowDockContext, type CallWindowDock } from './ds/CallWindow/CallWindow.js'
import { usePhone, type PhoneState } from './softphone.js'

/**
 * The page the top bar of another Twake app frames to have the person's calls there (`/embed/call`): it holds the SIP
 * registration and the audio, and draws the call window, which is all the frame shows. It tells the page around it the
 * calls, how high the window is and how far the person drags it. A call is answered by a click in the window, never by
 * a message. The frame keeps a box of the window's width while nothing shows (no height, never `display: none`):
 * without one the window has no height to say.
 */
export const BAR_PATH = '/embed/call'
export const VERSION = 1
export const READY = 'twake-phone:ready'
export const HELLO = 'twake-phone:hello'
export const STATE = 'twake-phone:state'
export const WINDOW = 'twake-phone:window'
export const MOVE = 'twake-phone:move'
export const COMMAND = 'twake-phone:command'
export const RESULT = 'twake-phone:result'

export type BarAction = 'reject' | 'hangup' | 'mute' | 'unmute'
const ACTIONS: readonly BarAction[] = ['reject', 'hangup', 'mute', 'unmute']

export interface BarCall {
  id: string
  direction: 'inbound' | 'outbound'
  state: 'new' | 'ringing' | 'connected' | 'held'
  remoteNumber: string
  remoteName?: string
  muted: boolean
  /** When the call was answered, ms since 1970, by this page's clock. */
  connectedAt?: number
}

export interface BarState {
  type: typeof STATE
  v: typeof VERSION
  /** `signed-out`: only the person can sign in again, at the top level. `off`: no extension, nothing more will come. */
  phone: PhoneState | 'signed-out'
  /** The browser plays no sound in this frame until the person clicks in the page around it or in the window. */
  soundBlocked: boolean
  calls: BarCall[]
}

export const isBarPage = (path: string = window.location.pathname) => path === BAR_PATH

/** One origin against the list of the deployment; `*` stands for one part of a host name. */
export const isBarOrigin = (origin: string, allowed: readonly string[]) =>
  allowed.some(pattern => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+')}$`, 'i').test(origin))

export const callsOf = (calls: readonly SoftCall[], connectedAt: ReadonlyMap<string, number>): BarCall[] =>
  calls.flatMap(c =>
    c.state === 'ended'
      ? []
      : [{ id: c.id, direction: c.direction, state: c.state, remoteNumber: c.remoteNumber, ...(c.remoteName && c.remoteName.toLowerCase() !== 'anonymous' ? { remoteName: c.remoteName } : {}), muted: c.muted, ...(connectedAt.has(c.id) ? { connectedAt: connectedAt.get(c.id)! } : {}) }]
  )

/** The order a message gives, or null: another sender, another origin, another shape. */
export const commandOf = (event: Pick<MessageEvent, 'source' | 'origin' | 'data'>, parent: unknown, origin: string): { id: string; callId: string; action: BarAction } | null => {
  if (event.source !== parent || event.origin !== origin) return null
  const data = event.data as { type?: unknown; v?: unknown; id?: unknown; callId?: unknown; action?: unknown } | null
  if (data?.type !== COMMAND || data.v !== VERSION || typeof data.id !== 'string' || data.id.length > 64 || typeof data.callId !== 'string' || !ACTIONS.includes(data.action as BarAction)) return null
  return { id: data.id, callId: data.callId, action: data.action as BarAction }
}

/**
 * The origin of the page around, once it greeted this frame and the deployment lists it. The frame says it listens to
 * whoever framed it, without a word more: only a page `frame-ancestors` allows can be that parent.
 */
export const useBarHost = (allowed: readonly string[]) => {
  const [origin, setOrigin] = useState<string>()
  useEffect(() => {
    if (window.parent === window) return undefined
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; v?: unknown } | null
      if (event.source !== window.parent || data?.type !== HELLO || data.v !== VERSION || !isBarOrigin(event.origin, allowed)) return
      setOrigin(event.origin)
    }
    window.addEventListener('message', onMessage)
    window.parent.postMessage({ type: READY, v: VERSION }, '*')
    return () => window.removeEventListener('message', onMessage)
  }, [allowed])
  return origin
}

/** Signed out, and only the person can sign in: said to the page around, which may send them to Twake Phone. */
export const BarSignedOut = ({ allowed }: { allowed: readonly string[] }) => {
  const origin = useBarHost(allowed)
  useEffect(() => {
    if (origin) window.parent.postMessage({ type: STATE, v: VERSION, phone: 'signed-out', soundBlocked: false, calls: [] } satisfies BarState, origin)
  }, [origin])
  return null
}

export const BarCalls = ({ allowed }: { allowed: readonly string[] }) => {
  const { state, calls, soundBlocked } = usePhone()
  const origin = useBarHost(allowed)
  const current = useRef(calls)
  const connectedAt = useRef(new Map<string, number>())
  useEffect(() => {
    current.current = calls
  }, [calls])

  // Said at each change, and again every 10 s during a call: a page that no longer hears it forgets the call.
  useEffect(() => {
    if (!origin) return undefined
    const live = new Set(calls.map(c => c.id))
    for (const id of connectedAt.current.keys()) if (!live.has(id)) connectedAt.current.delete(id)
    for (const c of calls) if (c.state === 'connected' && !connectedAt.current.has(c.id)) connectedAt.current.set(c.id, Date.now())
    const say = () => window.parent.postMessage({ type: STATE, v: VERSION, phone: state, soundBlocked, calls: callsOf(calls, connectedAt.current) } satisfies BarState, origin)
    say()
    const beat = calls.length ? setInterval(say, 10_000) : undefined
    return () => clearInterval(beat)
  }, [origin, state, soundBlocked, calls])

  // The page around loads another one: this frame goes with it, and nothing else would tell the far end.
  useEffect(() => {
    const leave = () => current.current.forEach(c => void (c.state === 'ringing' && c.direction === 'inbound' ? undefined : c.hangup().catch(() => undefined)))
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [])

  useEffect(() => {
    if (!origin) return undefined
    const acting = new Set<string>()
    const onMessage = (event: MessageEvent) => {
      const order = commandOf(event, window.parent, origin)
      if (!order) return
      const answer = (ok: boolean, error?: string) => window.parent.postMessage({ type: RESULT, v: VERSION, id: order.id, ok, ...(error ? { error } : {}) }, origin)
      const call = current.current.find(c => c.id === order.callId)
      const key = `${order.callId}/${order.action}`
      if (!call) return answer(false, 'no-such-call')
      // Decline acts on a call that still rings here: a late one never hangs up a call just answered.
      if (order.action === 'reject' && (call.state !== 'ringing' || call.direction !== 'inbound')) return answer(false, 'not-ringing')
      if (acting.has(key)) return answer(false, 'in-progress')
      if (order.action === 'mute' || order.action === 'unmute') {
        call.setMuted(order.action === 'mute')
        return answer(true)
      }
      acting.add(key)
      void call[order.action]().then(
        () => answer(true),
        (err: unknown) => answer(false, err instanceof Error ? err.name : 'failed')
      ).finally(() => acting.delete(key))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [origin])

  const dock = useMemo<CallWindowDock | null>(
    () =>
      origin
        ? {
            onSize: height => window.parent.postMessage({ type: WINDOW, v: VERSION, height }, origin),
            onMove: (dx, dy) => window.parent.postMessage({ type: MOVE, v: VERSION, dx, dy }, origin)
          }
        : null,
    [origin]
  )
  // Nothing is drawn for a page that did not greet: its frame has no size to give the window.
  if (!dock) return null
  return (
    <CallWindowDockContext.Provider value={dock}>
      <CallPanel />
    </CallWindowDockContext.Provider>
  )
}
