// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import type { ConferenceParticipant } from '@twake/telephony-types'
import type { useGateway } from './gateway.js'
import { SoftphoneProvider, usePhone, type Phone } from './softphone.js'

type Gateway = ReturnType<typeof useGateway>
// What the provider's softphone was given (its callbacks), and the call of the room it has for our call, if any.
interface Callbacks {
  onCallChange: (call: SoftCall) => void
  onRegistration: (state: 'registered' | 'failed', detail?: string) => void
}
let softphoneOptions: Callbacks | undefined
let roomCall: SoftCall | undefined
let activeCalls: SoftCall[] = []
let starts = 0
let stops = 0
vi.mock('@twake/softphone', () => ({
  Softphone: class {
    constructor(options: Callbacks) {
      softphoneOptions = options
    }
    start = async () => void starts++
    stop = async () => void stops++
    activeCalls = () => activeCalls
    expectConference = () => 'token'
    cancelConference = () => undefined
    conferenceCall = (callId: string) => (roomCall?.conferenceOf === callId ? roomCall : undefined)
  }
}))
let gateway: Pick<Gateway, 'client' | 'me' | 'onEvent'> & { inactive?: boolean }
let tell: Parameters<Gateway['onEvent']>[0] | undefined
vi.mock('./gateway.js', () => ({ useGateway: () => gateway }))
const setInCall = vi.fn()
vi.mock('./auth/AuthProvider.js', () => ({ useAuth: () => ({ state: { status: 'signed-out' }, setInCall }) }))
vi.mock('./auth/oidc.js', () => ({ displayNameFor: () => 'Alice' }))

const ROOM = 'twake-call-0123456789abcdef'
const parties: ConferenceParticipant[] = [
  { id: `${ROOM}:phone-a`, meetingId: ROOM, kind: 'phone', number: '101', muted: false },
  { id: `${ROOM}:phone-b`, meetingId: ROOM, kind: 'phone', number: '102', muted: false }
]
const first = { id: 'first-call', sipCallId: 'a1b2@192.0.2.30', state: 'connected' } as SoftCall
const theRoomsCall = { id: 'room-call', state: 'connected', room: 'conference', conferenceOf: 'first-call' } as SoftCall

describe('SoftphoneProvider, the conferences this window made (third review of the conference notice, n°3 and n°4)', () => {
  let root: Root
  let host: HTMLDivElement
  let actEnvironment: unknown
  let phone: Phone
  let inviteByPhone: ReturnType<typeof vi.fn>
  let makeConferenceMock: ReturnType<typeof vi.fn>
  const Probe = () => {
    phone = usePhone()
    return null
  }

  beforeEach(async () => {
    actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    softphoneOptions = undefined
    roomCall = undefined
    inviteByPhone = vi.fn(async () => undefined)
    const client: Partial<Gateway['client']> = {
      getCapabilities: vi.fn(async () => ({}) as Awaited<ReturnType<Gateway['client']['getCapabilities']>>),
      makeConference: makeConferenceMock = vi.fn(async () => ({ meetingId: ROOM, participants: parties })),
      inviteByPhone
    }
    gateway = { client: client as Gateway['client'], me: { id: 'u1', displayName: 'Alice', extension: '101' }, onEvent: listener => ((tell = listener), () => (tell = undefined)) }
    host = document.createElement('div')
    root = createRoot(host)
    await act(async () => {
      root.render(
        <SoftphoneProvider>
          <Probe />
        </SoftphoneProvider>
      )
    })
    expect(softphoneOptions).toBeDefined()
  })
  afterEach(() => {
    act(() => root.unmount())
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = actEnvironment
  })

  it('tells the session when a call begins and when it ends', () => {
    activeCalls = [first]
    act(() => softphoneOptions!.onCallChange(first))
    expect(setInCall).toHaveBeenLastCalledWith(true)
    activeCalls = []
    act(() => softphoneOptions!.onCallChange({ ...first, state: 'ended' }))
    expect(setInCall).toHaveBeenLastCalledWith(false)
  })

  it('keeps the group each ringing call came through, by its Call-ID, as the Gateway tells it', () => {
    const ringing = (id: string, group?: { number: string; name?: string }) => act(() => tell!({ type: 'call.ringing', timestamp: 'T', payload: { call: { id, direction: 'inbound', state: 'ringing', remoteNumber: '101', ...(group ? { group } : {}) } } }))
    ringing('g1@pbx', { number: '200', name: 'Accueil' })
    ringing('d1@pbx')
    ringing('g2@pbx', { number: '201' })
    expect(phone.groups).toEqual({ 'g1@pbx': { number: '200', name: 'Accueil' }, 'g2@pbx': { number: '201' } })
  })

  it('knows what the platform offers once registered, when it was refused at the start (the organisation had lost the phone)', async () => {
    const getCapabilities = vi.fn().mockRejectedValueOnce(new Error('Gateway 404')).mockResolvedValue({ conference: { dialOut: true } })
    gateway = { ...gateway, client: { ...gateway.client, getCapabilities } as unknown as Gateway['client'] }
    await act(async () =>
      root.render(
        <SoftphoneProvider>
          <Probe />
        </SoftphoneProvider>
      )
    )
    expect(phone.conferenceAvailable).toBe(false)
    await act(async () => softphoneOptions!.onRegistration('registered'))
    expect([phone.state, phone.conferenceAvailable]).toEqual(['registered', true])
    await act(async () => softphoneOptions!.onRegistration('registered'))
    expect(getCapabilities).toHaveBeenCalledTimes(2)
  })

  it('has the browser ask before the page is left during a call, and only then', () => {
    const leaves = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    expect(leaves()).toBe(true)
    activeCalls = [first]
    act(() => softphoneOptions!.onCallChange(first))
    expect(leaves()).toBe(false)
    activeCalls = []
    act(() => softphoneOptions!.onCallChange({ ...first, state: 'ended' }))
    expect(leaves()).toBe(true)
  })

  it("keeps the room of the conference it made and who it began with, until the room's call ends", async () => {
    roomCall = theRoomsCall
    await act(() => phone.addParticipant(first, '103'))
    expect(phone.rooms).toEqual({ 'first-call': ROOM })
    expect(phone.parties).toEqual({ 'first-call': parties })
    expect(inviteByPhone).toHaveBeenCalledWith(ROOM, '103')
    // Another call ending changes nothing.
    act(() => softphoneOptions!.onCallChange({ id: 'other-call', state: 'ended' } as SoftCall))
    expect(phone.rooms).toEqual({ 'first-call': ROOM })
    // The room's call ends: the conference is no longer this window's.
    roomCall = undefined
    act(() => softphoneOptions!.onCallChange({ ...theRoomsCall, state: 'ended' }))
    expect(phone.rooms).toEqual({})
    expect(phone.parties).toEqual({})
  })

  it('keeps a call with the operator until the person confirms (step 8c): the third participant is not called before, and once confirmed the Gateway ends the call and the room calls them', async () => {
    roomCall = theRoomsCall
    const confirmConference = vi.fn(async () => undefined)
    Object.assign(gateway.client, { confirmConference })
    makeConferenceMock.mockResolvedValueOnce({ meetingId: ROOM, participants: parties, awaiting: '+33612345678' })
    await act(() => phone.addParticipant(first, '103'))
    expect(phone.awaiting).toEqual({ 'first-call': '+33612345678' })
    expect(inviteByPhone).not.toHaveBeenCalled()
    expect(confirmConference).not.toHaveBeenCalled()
    await act(() => phone.confirmConference('first-call'))
    expect(confirmConference).toHaveBeenCalledWith(ROOM)
    expect(phone.awaiting).toEqual({})
    expect(inviteByPhone).toHaveBeenCalledWith(ROOM, '103')
    // Nothing waits any more: a second confirmation asks nothing.
    await act(() => phone.confirmConference('first-call'))
    expect(confirmConference).toHaveBeenCalledTimes(1)
  })

  it("keeps nothing of a conference whose room's call ended while it began (its end already told)", async () => {
    // The person hung up during POST /calls/:id/conference: the room's call to this window is over already.
    await act(() => phone.addParticipant(first, '103'))
    expect(phone.rooms).toEqual({})
    expect(phone.parties).toEqual({})
    expect(inviteByPhone).not.toHaveBeenCalled()
  })

  const show = () =>
    act(async () =>
      root.render(
        <SoftphoneProvider>
          <Probe />
        </SoftphoneProvider>
      )
    )

  it('stops for good once the member is no longer active, and never starts again', async () => {
    const [started, stopped] = [starts, stops]
    gateway = { ...gateway, inactive: true }
    await show()
    expect(stops).toBe(stopped + 1)
    expect(phone.state).toBe('off')
    await show()
    expect(starts).toBe(started)
  })

  it('keeps a call under way of a member no longer active, and stops when it ends', async () => {
    const stopped = stops
    activeCalls = [first]
    act(() => softphoneOptions!.onCallChange(first))
    gateway = { ...gateway, inactive: true }
    await show()
    expect(stops).toBe(stopped)
    expect(phone.calls).toEqual([first])
    activeCalls = []
    await act(async () => softphoneOptions!.onCallChange({ ...first, state: 'ended' }))
    expect(stops).toBe(stopped + 1)
    expect(phone.state).toBe('off')
  })

  it('stops while the phone of the organisation is suspended, and starts again by itself when it is back', async () => {
    const [started, stopped] = [starts, stops]
    const me = gateway.me!
    gateway = { ...gateway, me: { ...me, phone: 'suspended' } }
    await show()
    expect(stops).toBe(stopped + 1)
    expect(phone.state).toBe('off')
    expect(starts).toBe(started)
    gateway = { ...gateway, me }
    await show()
    expect(starts).toBe(started + 1)
  })

  it('keeps a call under way when the phone is suspended, and stops when it ends', async () => {
    const stopped = stops
    activeCalls = [first]
    act(() => softphoneOptions!.onCallChange(first))
    gateway = { ...gateway, me: { ...gateway.me!, phone: 'suspended' } }
    await show()
    expect(stops).toBe(stopped)
    activeCalls = []
    vi.useFakeTimers()
    try {
      await act(async () => softphoneOptions!.onCallChange({ ...first, state: 'ended' }))
      expect(stops).toBe(stopped + 1)
      expect(phone.lastEnded?.id).toBe('first-call')
      act(() => void vi.advanceTimersByTime(6_000))
      expect(phone.lastEnded).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
