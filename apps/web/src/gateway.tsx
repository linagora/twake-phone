import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { backoffDelay, MEMBER_INACTIVE, TelephonyClient } from '@twake/telephony-client'
import type { TelephonyEvent } from '@twake/telephony-types'
import { useAuth } from './auth/AuthProvider.js'
import type { AppConfig } from './config.js'
import { isOutage } from './reload.js'
import type { Theme } from './theme.js'

export interface Me {
  id: string
  displayName: string
  extension?: string
  /** The ones they chose on the platform, when it says them. */
  language?: string
  theme?: Theme
  /** What this platform offers; absent on an older Gateway. */
  features?: { admin?: boolean; supervision?: boolean; peopleSearch?: boolean }
  /** The organisation had the phone and has no seat left: nobody of it calls or is called until it has seats again. */
  phone?: 'suspended'
}

interface Gateway {
  client: TelephonyClient
  me: Me | null
  meError: string | null
  /** The platform deleted or disabled this member: the Gateway refuses them until a reload finds them active again. */
  inactive: boolean
  /** What the Gateway tells as it happens (calls, voicemail); one stream for the whole app. */
  onEvent: (listener: (event: TelephonyEvent) => void) => () => void
  /**
   * Each time that stream is established, and at once when it already is: what was told while it was closed is
   * lost, time to read the state (and the only time: a part of the app reads it then, not also when it appears).
   */
  onConnected: (listener: () => void) => () => void
}

const GatewayContext = createContext<Gateway | null>(null)

/** The Gateway client for the signed-in user, plus who the Gateway says they are (extension included). */
export const GatewayProvider = ({ config, children }: { config: AppConfig; children: ReactNode }) => {
  const { getToken, state } = useAuth()
  const [inactive, setInactive] = useState(false)
  const client = useMemo(() => new TelephonyClient({ baseUrl: config.gatewayUrl, getToken, onInactive: () => setInactive(true) }), [config.gatewayUrl, getToken])
  const [me, setMe] = useState<Me | null>(null)
  const [meError, setMeError] = useState<string | null>(null)
  const signedIn = state.status === 'signed-in'

  useEffect(() => {
    if (signedIn) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- never under Gate (App.tsx mounts this only signed in); mounted elsewhere, a sign-out forgets the user at once
    setMe(null)
    setMeError(null)
    setInactive(false)
  }, [signedIn])

  // The event stream stays open while signed in; each part of the app listens to what concerns it. Closed for a
  // member no longer active, whichever request said so first.
  const listeners = useRef(new Set<(event: TelephonyEvent) => void>())
  const connectedListeners = useRef(new Set<() => void>())
  const established = useRef(false)
  useEffect(() => {
    if (!signedIn || inactive) return
    let stopped = false
    let opened = false
    let known = false
    // The answer of the /me asked last is the one kept: an older one that comes after it says what no longer is.
    let meAsked = 0
    let failures = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    // Read as the app opens, then again when the Gateway says the organisation's phone changed, and when the stream
    // comes back: it may have been said meanwhile. During an outage it is tried again with a backoff; a read that
    // fails leaves what was known, and is an error only when nothing was.
    const readMe = () => {
      clearTimeout(retry)
      const asked = ++meAsked
      client.getMe().then(
        m => {
          if (stopped || asked !== meAsked) return
          known = true
          failures = 0
          setMe(m)
          setMeError(null)
        },
        (err: Error & { detail?: string; code?: string }) => {
          if (stopped) return
          if (err.code === MEMBER_INACTIVE) return setInactive(true)
          if (asked !== meAsked) return
          if (!known) setMeError(err.detail ? `${err.message}: ${err.detail}` : err.message)
          if (isOutage(err)) retry = setTimeout(readMe, backoffDelay(failures))
          failures++
        }
      )
    }
    readMe()
    const stop = client.connect(
      event => {
        if (event.type === 'phone.changed') readMe()
        for (const listener of listeners.current) listener(event)
      },
      {
        onOpen: () => {
          if (opened || failures) readMe()
          opened = true
          established.current = true
          for (const listener of connectedListeners.current) listener()
        },
        onClose: () => {
          established.current = false
        }
      }
    )
    return () => {
      stopped = true
      clearTimeout(retry)
      established.current = false
      stop()
    }
  }, [client, signedIn, inactive])
  const onEvent = useCallback((listener: (event: TelephonyEvent) => void) => {
    listeners.current.add(listener)
    return () => void listeners.current.delete(listener)
  }, [])
  const onConnected = useCallback((listener: () => void) => {
    connectedListeners.current.add(listener)
    if (established.current) listener()
    return () => void connectedListeners.current.delete(listener)
  }, [])

  const value = useMemo(() => ({ client, me, meError, inactive, onEvent, onConnected }), [client, me, meError, inactive, onEvent, onConnected])
  return <GatewayContext.Provider value={value}>{children}</GatewayContext.Provider>
}

export const useGateway = (): Gateway => {
  const ctx = useContext(GatewayContext)
  if (!ctx) throw new Error('useGateway outside GatewayProvider')
  return ctx
}
