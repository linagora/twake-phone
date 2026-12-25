import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Softphone, type AudioDevices, type SoftCall } from '@twake/softphone'
import type { CallConference, CallGroup } from '@twake/telephony-client'
import type { ConferenceParticipant } from '@twake/telephony-types'
import { useAuth } from './auth/AuthProvider.js'
import { displayNameFor } from './auth/oidc.js'
import { conferenceConfirmed, conferenceMade, conferenceOver, type MadeConferences } from './conferences.js'
import { useGateway } from './gateway.js'

/** 'off': this platform gives the browser no SIP session (no extension, or no SIP server yet). */
export type PhoneState = 'off' | 'connecting' | 'unregistered' | 'registered' | 'failed'

export interface Phone {
  state: PhoneState
  /** Why the registration failed or dropped, as the SIP layer said it (a status code, a reason), for the UI. */
  detail: string | null
  /** Calls not over yet, oldest first. */
  calls: SoftCall[]
  /** A call was asked for and is not among `calls` yet: the browser asks for the microphone, for as long as it takes. */
  placing: boolean
  /** The last call that ended, kept a few seconds so the UI can say how it ended. */
  lastEnded: SoftCall | null
  /** Tones the far end sent by SIP INFO, per call id. */
  tones: Record<string, string>
  call(target: string): Promise<SoftCall>
  /** Unregisters and stops the softphone, before the page leaves (sign-out): the SIP server forgets this window. */
  shutdown(): Promise<void>
  /** The person's devices, kept in this browser; applied to the calls in progress at once. */
  devices: AudioDevices
  setDevices(devices: AudioDevices): void
  /** Bumped when the browser's devices change (a headset plugged in): lists are read again. */
  devicesVersion: number
  /** The browser blocks sound until the person clicks or types on the page. */
  soundBlocked: boolean
  unblockAudio(): Promise<boolean>
  /** Rings for a moment, so the person hears where the ringtone goes. */
  ringTest(): Promise<boolean>
  /** This platform's rooms can call (a call can become a conference, step 8b). */
  conferenceAvailable: boolean
  /**
   * « Ajouter un participant » (step 8b): the call becomes a conference in a room of its own, then the room calls
   * `number`. Resolves once that number answered; the conference stays whatever becomes of that call.
   */
  addParticipant(call: SoftCall, number: string): Promise<void>
  /** The room of a conference this window made calls `number` (the third participant, or one more). */
  inviteToConference(meetingId: string, number: string): Promise<void>
  /** The room of each conference this window made, by the call that became it. */
  rooms: Record<string, string>
  /** A conference made of a call with the operator waits for the person (step 8c): the number the room called again, by call. */
  awaiting: Record<string, string>
  /** « Passer en conférence » (step 8c): the person hears their correspondent in the room; the original call ends, the third participant is called. */
  confirmConference(callId: string): Promise<void>
  /** « Annuler » (step 8c): the room ends, the original call is the person's again. */
  cancelAwaiting(callId: string): Promise<void>
  /**
   * The participants each conference this window made began with, by the call that became it: the two parties
   * POST /calls/:id/conference answered. Whoever came in later is news to this window, and one of them gone, too.
   */
  parties: Record<string, ConferenceParticipant[]>
  /** The numbers each room is calling now, by room. */
  inviting: Record<string, string[]>
  /** The ring group a call came through, by its Call-ID (`sipCallId`): the Gateway tells it, the SIP call does not. */
  groups: Record<string, CallGroup>
}

const DEVICES_KEY = 'twakephone.audio'

const readDevices = (): AudioDevices => {
  try {
    const raw = localStorage.getItem(DEVICES_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object') return {}
    const d = parsed as Record<string, unknown>
    const pick = (k: string) => (typeof d[k] === 'string' && d[k] ? { [k]: d[k] } : {})
    return { ...pick('microphoneId'), ...pick('outputId'), ...pick('ringerId') }
  } catch {
    return {}
  }
}

const storeDevices = (devices: AudioDevices) => {
  try {
    localStorage.setItem(DEVICES_KEY, JSON.stringify(devices))
  } catch {
    // private mode: the choice lasts for the page
  }
}

const PhoneContext = createContext<Phone | null>(null)

const LAST_ENDED_MS = 6_000

/**
 * The page's softphone: registered on the SIP server as soon as the Gateway hands a media session, for as long as
 * the page lives. Mounted once, above the router, so navigating never drops a call.
 */
export const SoftphoneProvider = ({ children }: { children: ReactNode }) => {
  const { client, me, inactive, onEvent } = useGateway()
  const { state: auth, setInCall } = useAuth()
  const user = auth.status === 'signed-in' ? auth.user : null
  const displayName = displayNameFor(me, user)
  const audioHost = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<PhoneState>('off')
  const [detail, setDetail] = useState<string | null>(null)
  const [calls, setCalls] = useState<SoftCall[]>([])
  const [placing, setPlacing] = useState(false)
  const [lastEnded, setLastEnded] = useState<SoftCall | null>(null)
  const [tones, setTones] = useState<Record<string, string>>({})
  const [devices, setDevicesState] = useState<AudioDevices>(readDevices)
  const [devicesVersion, setDevicesVersion] = useState(0)
  const [soundBlocked, setSoundBlocked] = useState(false)
  const [conferenceAvailable, setConferenceAvailable] = useState(false)
  // The conferences this window made, by the call that became each one: `rooms` and `parties` are read from them.
  const [made, setMade] = useState<MadeConferences>({})
  const rooms = useMemo(() => Object.fromEntries(Object.entries(made).map(([callId, c]) => [callId, c.meetingId])), [made])
  const awaiting = useMemo(() => Object.fromEntries(Object.entries(made).flatMap(([callId, c]) => (c.awaiting ? [[callId, c.awaiting.number]] : []))), [made])
  const parties = useMemo(() => Object.fromEntries(Object.entries(made).map(([callId, c]) => [callId, c.parties])), [made])
  const [inviting, setInviting] = useState<Record<string, string[]>>({})
  const [groups, setGroups] = useState<Record<string, CallGroup>>({})
  useEffect(
    () =>
      onEvent(event => {
        if (event.type !== 'call.ringing' || !event.payload.call.group) return
        const { id, group } = event.payload.call
        setGroups(g => ({ ...g, [id]: group }))
      }),
    [onEvent]
  )
  const phone = useRef<Softphone | null>(null)
  const devicesRef = useRef(devices)
  // eslint-disable-next-line react-hooks/refs -- the latest value, read by an effect without restarting it
  devicesRef.current = devices
  const extension = me?.extension
  // The name goes in the From header at registration; a change (a member event) applies at the next
  // start, never by restarting the softphone in the middle of a call.
  const nameRef = useRef(displayName)
  // eslint-disable-next-line react-hooks/refs -- the latest value, read by an effect without restarting it
  nameRef.current = displayName

  const inCall = calls.length > 0
  useEffect(() => setInCall(inCall), [setInCall, inCall])
  // Leaving the page cuts the call, and the top bar has links that do: the browser asks first.
  useEffect(() => {
    if (!inCall) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [inCall])

  // Apart from the softphone, which can stop with the call: what is said about its end goes away all the same.
  useEffect(() => {
    if (!lastEnded) return
    const timer = setTimeout(() => setLastEnded(null), LAST_ENDED_MS)
    return () => clearTimeout(timer)
  }, [lastEnded])

  // A member the platform deleted or disabled: the softphone stops for good, once no call is under way. Stopping
  // it sooner would hang the call up. The same while the phone of the organisation is suspended: it starts again when
  // /me no longer says so.
  const gone = (!!inactive || me?.phone === 'suspended') && !inCall
  useEffect(() => {
    if (!extension || gone || !audioHost.current) {
      setState('off')
      return
    }
    let cancelled = false
    // Whether a call can become a conference: the rooms of this platform call (step 8b). Asked again at a registration
    // when it was refused: the organisation did not have the phone when the page opened.
    let capabilities: Promise<void> | undefined
    const readCapabilities = () => {
      capabilities ??= client.getCapabilities().then(
        caps => {
          if (!cancelled) setConferenceAvailable(caps.conference?.dialOut === true)
        },
        () => {
          capabilities = undefined
        }
      )
    }
    const softphone = new Softphone({
      getSession: async signal => {
        const session = await client.getMediaSession(signal)
        if (session.type !== 'sip-webrtc') throw new Error('no browser audio on this platform')
        return session
      },
      audioContainer: audioHost.current,
      displayName: nameRef.current,
      devices: devicesRef.current,
      onAudioBlocked: blocked => !cancelled && setSoundBlocked(blocked),
      onDevicesChange: () => !cancelled && setDevicesVersion(v => v + 1),
      onRegistration: (s, why) => {
        if (cancelled) return
        setState(s)
        setDetail(why ?? null)
        if (s === 'registered') readCapabilities()
      },
      onCallChange: call => {
        if (cancelled) return
        setCalls(softphone.activeCalls())
        // The conference this window made is over for it: its room and who it began with are no longer this window's.
        if (call.state === 'ended' && call.conferenceOf) setMade(m => conferenceOver(m, call.conferenceOf!))
        if (call.state === 'ended') {
          // A completed transfer ends two calls at once: what the person is told is that the transfer happened.
          setLastEnded(prev => (prev?.endReason === 'transferred' && call.endReason === 'hangup' && prev.endedAt && Date.now() - prev.endedAt.getTime() < LAST_ENDED_MS ? prev : call))
          setTones(t => {
            const { [call.id]: _, ...rest } = t
            return rest
          })
        }
      },
      onDtmf: (call, tone) => !cancelled && setTones(t => ({ ...t, [call.id]: (t[call.id] ?? '') + tone }))
    })
    phone.current = softphone
    setState('connecting')
    setDetail(null)
    readCapabilities()
    softphone.start().catch((err: unknown) => {
      if (cancelled) return
      // No session for this user (404: no extension mapped, or no SIP server): calling is simply off.
      setState(err instanceof Error && /Gateway 404 /.test(err.message) ? 'off' : 'failed')
      setDetail(err instanceof Error ? err.message : String(err))
    })
    return () => {
      cancelled = true
      phone.current = null
      void softphone.stop()
      setCalls([])
      setState('off')
      setSoundBlocked(false)
      setMade({})
      setInviting({})
      setConferenceAvailable(false)
    }
  }, [client, extension, gone])

  const inviteToConference = useCallback(
    async (meetingId: string, number: string) => {
      setInviting(i => ({ ...i, [meetingId]: [...(i[meetingId] ?? []), number] }))
      try {
        await client.inviteByPhone(meetingId, number)
      } finally {
        setInviting(i => {
          const left = (i[meetingId] ?? []).filter(n => n !== number)
          const { [meetingId]: _, ...rest } = i
          return left.length ? { ...rest, [meetingId]: left } : rest
        })
      }
    },
    [client]
  )

  const addParticipant = useCallback(
    async (call: SoftCall, number: string) => {
      const softphone = phone.current
      if (!softphone) throw new Error('Softphone not started')
      // The token of the room's call to this window, then the Gateway makes the conference (both of us in it): the
      // call as the SIP server names it (its Call-ID), not as this window tells its calls apart.
      const join = softphone.expectConference(call.id)
      let answer: CallConference
      try {
        if (!call.sipCallId) throw new Error('No Call-ID for this call')
        answer = await client.makeConference(call.sipCallId, join)
      } catch (err) {
        // Not waited for any more, and its room's call hung up if it was answered (the Gateway stopped between the two
        // calls of the room, third review 8b, n°5): our call is back as it was.
        softphone.cancelConference(join)
        // Ended meanwhile (the room's call refused 481, second review 8b, n°9): the error does not say it goes on.
        if (err && typeof err === 'object' && call.state === 'ended') Object.assign(err, { callOver: true })
        throw err
      }
      const { meetingId } = answer
      // The person left the room meanwhile (hung up while it began): nobody else is called at their name (review 8b, n°8),
      // and its conference is not kept: the end of its call, already told, would never forget it (third review of the
      // notice, n°3).
      if (!softphone.conferenceCall(call.id)) return
      setMade(m => conferenceMade(m, call.id, answer, number))
      // A call with the public network is not replaced by the room's call (step 8c): the number was called again and the
      // call stays, quiet, until the person confirms (confirmConference); the third participant is called then.
      if (answer.awaiting) return
      // The conference is there: what fails now is the call to the third participant only (review 8b, n°4).
      try {
        await inviteToConference(meetingId, number)
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { conferenceMade: true })
      }
    },
    [client, inviteToConference]
  )

  const confirmConference = useCallback(
    async (callId: string) => {
      const c = made[callId]
      if (!c?.awaiting) return
      await client.confirmConference(c.meetingId)
      setMade(m => conferenceConfirmed(m, callId))
      try {
        await inviteToConference(c.meetingId, c.awaiting.third)
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { conferenceMade: true })
      }
    },
    [client, made, inviteToConference]
  )

  const cancelAwaiting = useCallback(
    async (callId: string) => {
      const c = made[callId]
      if (c?.awaiting) await client.cancelConference(c.meetingId)
    },
    [client, made]
  )

  const call = useCallback(async (target: string) => {
    if (!phone.current) throw new Error('Softphone not started')
    setPlacing(true)
    try {
      const c = await phone.current.call(target)
      setCalls(phone.current.activeCalls())
      setLastEnded(null)
      return c
    } finally {
      setPlacing(false)
    }
  }, [])

  const shutdown = useCallback(async () => {
    const softphone = phone.current
    phone.current = null
    if (!softphone) return
    await softphone.stop().catch(() => undefined)
    setCalls([])
    setState('off')
  }, [])

  const setDevices = useCallback((d: AudioDevices) => {
    setDevicesState(d)
    storeDevices(d)
    void phone.current?.setDevices(d)
  }, [])
  const unblockAudio = useCallback(async () => (phone.current ? phone.current.unblockAudio() : true), [])
  const ringTest = useCallback(async () => (phone.current ? phone.current.ringTest() : false), [])

  const value = useMemo<Phone>(
    () => ({ state, detail, calls, placing, lastEnded, tones, call,shutdown, devices, setDevices, devicesVersion, soundBlocked, unblockAudio, ringTest, conferenceAvailable, addParticipant, inviteToConference, rooms, awaiting, confirmConference, cancelAwaiting, parties, inviting, groups }),
    [state, detail, calls, placing, lastEnded, tones, call, shutdown, devices, setDevices, devicesVersion, soundBlocked, unblockAudio, ringTest, conferenceAvailable, addParticipant, inviteToConference, rooms, awaiting, confirmConference, cancelAwaiting, parties, inviting, groups]
  )
  // What a test can read from outside: never actions, only counters (packets, calls, tones).
  useEffect(() => {
    window.twakephone = {
      state,
      calls: calls.map(c => ({ id: c.id, sipCallId: c.sipCallId, direction: c.direction, state: c.state, remoteNumber: c.remoteNumber, remoteHold: c.remoteHold, muted: c.muted, renegotiating: c.renegotiating, transferring: c.transferring, conferencing: c.conferencing, ...(c.replacedCallId ? { replacedCallId: c.replacedCallId } : {}), ...(c.consultationOf ? { consultationOf: c.consultationOf } : {}), ...(c.room ? { room: c.room } : {}), ...(c.conferenceOf ? { conferenceOf: c.conferenceOf } : {}), ...(c.conferenceRoom ? { conferenceRoom: c.conferenceRoom } : {}) })),
      lastEnded: lastEnded ? { id: lastEnded.id, remoteNumber: lastEnded.remoteNumber, endReason: lastEnded.endReason, endStatus: lastEnded.endStatus, ...(lastEnded.endMessage ? { endMessage: lastEnded.endMessage } : {}), ...(lastEnded.endRefusal ? { endRefusal: lastEnded.endRefusal } : {}) } : null,
      tones,
      devices,
      soundBlocked,
      stats: () => Promise.all(calls.map(c => c.stats()))
    }
  }, [state, calls, lastEnded, tones, devices, soundBlocked])

  return (
    <PhoneContext.Provider value={value}>
      {/* The far ends' voices, one audio element per call. Hidden: the call panel is the control. */}
      <div ref={audioHost} hidden data-testid="remote-audio-host" />
      {children}
    </PhoneContext.Provider>
  )
}

export const usePhone = (): Phone => {
  const ctx = useContext(PhoneContext)
  if (!ctx) throw new Error('usePhone outside SoftphoneProvider')
  return ctx
}
