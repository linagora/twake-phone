// @vitest-environment jsdom
import { act, useContext } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import type { usePhone } from './softphone.js'
import { BarCalls, BarSignedOut, callsOf, COMMAND, commandOf, HELLO, isBarOrigin, isBarPage, MOVE, READY, RESULT, STATE, WINDOW } from './barCalls.js'
import { CallWindowDockContext } from './ds/CallWindow/CallWindow.js'

type Phone = Pick<ReturnType<typeof usePhone>, 'state' | 'calls' | 'soundBlocked'>
let phone: Phone
vi.mock('./softphone.js', () => ({ usePhone: () => phone }))
// The panel is the app's own, tested with it: here, what it is given to say its size and its moves.
vi.mock('./components/CallPanel.js', () => ({
  CallPanel: () => {
    const dock = useContext(CallWindowDockContext)
    return (
      <button data-testid="panel" onClick={() => (dock?.onSize(212), dock?.onMove(5, -3))}>
        calls
      </button>
    )
  }
}))

const BAR = 'https://chat.example.org'
const ALLOWED = [BAR, 'https://*.workplace.example.org']

type Spy = ReturnType<typeof vi.fn>
type FakeCall = Omit<SoftCall, 'hangup' | 'reject' | 'setMuted'> & { hangup: Spy; reject: Spy; setMuted: Spy }
const call = (over: Partial<SoftCall> = {}): FakeCall =>
  ({ id: 'c1', direction: 'inbound', state: 'connected', remoteNumber: '103', muted: false, hangup: vi.fn(() => Promise.resolve()), reject: vi.fn(() => Promise.resolve()), setMuted: vi.fn(), ...over }) as unknown as FakeCall

describe('isBarPage', () => {
  it('is the one path', () => {
    expect(isBarPage('/embed/call')).toBe(true)
    expect(isBarPage('/embed/call/')).toBe(false)
    expect(isBarPage('/')).toBe(false)
  })
})

describe('isBarOrigin', () => {
  it('takes an origin of the list, a star standing for one part of a host name', () => {
    expect(isBarOrigin(BAR, ALLOWED)).toBe(true)
    expect(isBarOrigin('https://acme.workplace.example.org', ALLOWED)).toBe(true)
  })

  it('refuses every other one', () => {
    for (const origin of ['https://chat.example.org.evil.test', 'https://chatXexample.org', 'http://chat.example.org', 'https://a.b.workplace.example.org', 'https://workplace.example.org', 'https://evil.test/.workplace.example.org', 'null'])
      expect(isBarOrigin(origin, ALLOWED), origin).toBe(false)
    expect(isBarOrigin(BAR, [])).toBe(false)
  })
})

describe('callsOf', () => {
  it('says the calls that go on, without the name of a hidden caller', () => {
    const calls = [call({ remoteName: 'Anonymous' }), call({ id: 'c2', state: 'ended' }), call({ id: 'c3', state: 'ringing', remoteName: 'Bob' })]
    expect(callsOf(calls, new Map([['c1', 1_000]]))).toEqual([
      { id: 'c1', direction: 'inbound', state: 'connected', remoteNumber: '103', muted: false, connectedAt: 1_000 },
      { id: 'c3', direction: 'inbound', state: 'ringing', remoteNumber: '103', remoteName: 'Bob', muted: false }
    ])
  })
})

describe('commandOf', () => {
  const parent = {}
  const order = { type: COMMAND, v: 1, id: 'a', callId: 'c1', action: 'hangup' }
  const from = (data: unknown, source: unknown = parent, origin = BAR) => commandOf({ data, source: source as MessageEventSource, origin }, parent, BAR)

  it('reads an order of the page around', () => {
    expect(from(order)).toEqual({ id: 'a', callId: 'c1', action: 'hangup' })
  })

  it('reads none from another window, another origin or another shape', () => {
    expect(from(order, {})).toBeNull()
    expect(from(order, parent, 'https://evil.test')).toBeNull()
    for (const bad of [null, 'hangup', { ...order, v: 2 }, { ...order, id: 'x'.repeat(65) }, { ...order, id: 1 }, { ...order, callId: undefined }, { ...order, action: 'transfer' }, { ...order, type: STATE }]) expect(from(bad), JSON.stringify(bad)).toBeNull()
  })

  it('never answers a call: that takes a click in the window', () => {
    expect(from({ ...order, action: 'answer' })).toBeNull()
  })
})

describe('the page a top bar frames', () => {
  let host: HTMLDivElement
  let root: Root
  let parent: { postMessage: ReturnType<typeof vi.fn> }
  const said = (type: string) => parent.postMessage.mock.calls.filter(([m]) => (m as { type: string }).type === type)
  const hear = (data: unknown, origin = BAR, source: unknown = parent) =>
    act(async () => {
      const event = new MessageEvent('message', { data, origin })
      Object.defineProperty(event, 'source', { value: source })
      window.dispatchEvent(event)
      await Promise.resolve()
    })
  const hello = (origin = BAR) => hear({ type: HELLO, v: 1 }, origin)
  const render = (node: React.ReactNode) => act(() => root.render(node))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    parent = { postMessage: vi.fn() }
    vi.stubGlobal('parent', parent)
    phone = { state: 'registered', calls: [], soundBlocked: false }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('says it is ready to whoever framed it, and nothing more until a listed page greets it', async () => {
    phone.calls = [call()]
    render(<BarCalls allowed={ALLOWED} />)
    expect(parent.postMessage.mock.calls).toEqual([[{ type: READY, v: 1 }, '*']])
    expect(host.querySelector('[data-testid="panel"]')).toBeNull()

    await hello('https://evil.test')
    await hear({ type: HELLO, v: 1 }, BAR, {})
    await hear({ type: HELLO, v: 2 })
    expect(parent.postMessage).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="panel"]')).toBeNull()
  })

  it('tells the page that greeted it the calls, and only at its origin', async () => {
    vi.useFakeTimers({ now: 5_000 })
    phone.calls = [call()]
    render(<BarCalls allowed={ALLOWED} />)
    await hello('https://acme.workplace.example.org')
    const state = { type: STATE, v: 1, phone: 'registered', soundBlocked: false, calls: [{ id: 'c1', direction: 'inbound', state: 'connected', remoteNumber: '103', muted: false, connectedAt: 5_000 }] }
    expect(said(STATE)).toEqual([[state, 'https://acme.workplace.example.org']])

    // Again during a call, so that a page that hears nothing more forgets it.
    act(() => void vi.advanceTimersByTime(10_000))
    expect(said(STATE)).toHaveLength(2)
  })

  it('draws the call window, and passes on its height and its moves', async () => {
    render(<BarCalls allowed={ALLOWED} />)
    await hello()
    act(() => host.querySelector<HTMLElement>('[data-testid="panel"]')!.click())
    expect(said(WINDOW)).toEqual([[{ type: WINDOW, v: 1, height: 212 }, BAR]])
    expect(said(MOVE)).toEqual([[{ type: MOVE, v: 1, dx: 5, dy: -3 }, BAR]])
  })

  it('carries out an order on a call and says how it went', async () => {
    const c = call()
    phone.calls = [c]
    render(<BarCalls allowed={ALLOWED} />)
    await hello()
    await hear({ type: COMMAND, v: 1, id: 'a', callId: 'c1', action: 'hangup' })
    expect(c.hangup).toHaveBeenCalledTimes(1)
    await hear({ type: COMMAND, v: 1, id: 'b', callId: 'c1', action: 'mute' })
    expect(c.setMuted).toHaveBeenCalledWith(true)
    await hear({ type: COMMAND, v: 1, id: 'c', callId: 'gone', action: 'hangup' })
    expect(said(RESULT).map(([m]) => m)).toEqual([
      { type: RESULT, v: 1, id: 'a', ok: true },
      { type: RESULT, v: 1, id: 'b', ok: true },
      { type: RESULT, v: 1, id: 'c', ok: false, error: 'no-such-call' }
    ])
  })

  it('declines only a call that still rings, and takes no order from another page', async () => {
    const c = call()
    phone.calls = [c]
    render(<BarCalls allowed={ALLOWED} />)
    await hello()
    await hear({ type: COMMAND, v: 1, id: 'a', callId: 'c1', action: 'reject' })
    expect(c.reject).not.toHaveBeenCalled()
    expect(said(RESULT).map(([m]) => m)).toEqual([{ type: RESULT, v: 1, id: 'a', ok: false, error: 'not-ringing' }])

    await hear({ type: COMMAND, v: 1, id: 'b', callId: 'c1', action: 'hangup' }, 'https://acme.workplace.example.org')
    await hear({ type: COMMAND, v: 1, id: 'c', callId: 'c1', action: 'hangup' }, BAR, {})
    await hear({ type: COMMAND, v: 1, id: 'd', callId: 'c1', action: 'answer' })
    expect(c.hangup).not.toHaveBeenCalled()
    expect(said(RESULT)).toHaveLength(1)
  })

  it('hangs up when the page around goes, but leaves a call that rings to the other devices', async () => {
    const talking = call()
    const ringing = call({ id: 'c2', state: 'ringing' })
    phone.calls = [talking, ringing]
    render(<BarCalls allowed={ALLOWED} />)
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(talking.hangup).toHaveBeenCalledTimes(1)
    expect(ringing.hangup).not.toHaveBeenCalled()
  })

  it('says it is signed out, since only the person can sign in', async () => {
    render(<BarSignedOut allowed={ALLOWED} />)
    await hello()
    expect(said(STATE)).toEqual([[{ type: STATE, v: 1, phone: 'signed-out', soundBlocked: false, calls: [] }, BAR]])
  })
})
